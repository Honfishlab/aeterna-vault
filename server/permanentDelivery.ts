import { addAbortSignal, Readable } from 'node:stream';
import { authenticatedUser } from './auth';
import { query } from './db';
import { managedRecoveryAvailable, openProtectedArchiveKey, type ProtectedFileKey } from './managedArchiveRecovery';
import { r2Bucket, r2Configured, r2Modules } from './r2';
import { rateLimit } from './security';
import { isVaultOrigin, securityJson, vaultOrigin } from './vaultSecurityHttp';

const prefix = '/api/archivist/saved-collections/';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maximumEntries = 25_000;

type Receipt = {
  jobId: string;
  title: string;
  transactionId: string;
  confirmedAt: string | null;
  payloadHash: string;
  sizeBytes: number;
  exportable: boolean;
};
type ExportFile = Receipt & {
  name: string;
  album: string;
  caption: string;
  date: string | null;
  mimeType: string;
  sourceHash: string;
  iv: string;
  envelope: ProtectedFileKey;
};

// This binds the saved file to the full original digest recorded before signing.
// The worker verifies the ciphertext on both gateways before marking it confirmed.
const confirmedJobs = `
  FROM archivist_saved_collection_items i
  JOIN archivist_saved_collections c ON c.id=i.collection_id
  JOIN arweave_storage_jobs a ON a.user_id=c.user_id AND a.source_sha256=lower(i.source_hash)
    AND a.encrypted_size_bytes=i.size+16
  WHERE c.id=$1 AND c.user_id=$2 AND c.state='complete' AND i.copied
    AND a.status='confirmed' AND a.transaction_id ~ '^[A-Za-z0-9_-]{43}$'
    AND a.payload_sha256 ~ '^[a-f0-9]{64}$' AND a.confirmed_at IS NOT NULL
    AND a.encrypted_size_bytes BETWEEN 17 AND 104857600`;
const exportable = `a.encryption_metadata->>'keyManagement'='managed-v1'
  AND a.encryption_metadata->>'schema'='3'
  AND a.encryption_metadata->>'iv' ~ '^[A-Za-z0-9+/]{16}$'
  AND a.managed_recovery_key IS NOT NULL`;
const receiptFields = `a.id AS "jobId",i.title,a.transaction_id AS "transactionId",
  a.confirmed_at AS "confirmedAt",a.payload_sha256 AS "payloadHash",
  a.encrypted_size_bytes::float8 AS "sizeBytes",(${exportable}) IS TRUE AS exportable`;

function decimal(input: string | null, fallback: number, min: number, max: number) {
  return input && /^\d{1,6}$/.test(input) ? Math.min(max, Math.max(min, Number(input))) : fallback;
}

const unavailable = () => securityJson({ error: 'This permanent delivery is unavailable.' }, 404);

async function showDelivery(owner: string, id: string, url: URL) {
  const [collection] = await query<{ total: number }>(`
    SELECT item_count AS total FROM archivist_saved_collections
    WHERE id=$1 AND user_id=$2 AND state='complete'`, [id, owner]);
  if (!collection) return unavailable();

  const offset = decimal(url.searchParams.get('offset'), 0, 0, maximumEntries);
  const limit = decimal(url.searchParams.get('limit'), 24, 1, 60);
  const [pages, [counts]] = await Promise.all([
    query<Receipt>(`SELECT ${receiptFields} ${confirmedJobs} ORDER BY i.id LIMIT $3 OFFSET $4`, [id, owner, limit, offset]),
    query<{ confirmed: number; exportable: number }>(`SELECT count(*)::int AS confirmed,
      count(*) FILTER (WHERE ${exportable})::int AS exportable ${confirmedJobs}`, [id, owner]),
  ]);
  const canExport = managedRecoveryAvailable();
  return securityJson({
    total: collection.total, confirmed: counts.confirmed, exportable: canExport ? counts.exportable : 0, offset, limit,
    receipts: pages.map(receipt => ({ ...receipt, exportable: canExport && receipt.exportable })),
  });
}

async function createKitIndex(owner: string, id: string) {
  if (!managedRecoveryAvailable()) return securityJson({ error: 'Recovery kit export is temporarily unavailable.' }, 503);

  const rows = await query<ExportFile>(`SELECT ${receiptFields},i.path AS name,i.album,COALESCE(i.caption,'') AS caption,i.date,
    i.mime_type AS "mimeType",
    lower(i.source_hash) AS "sourceHash",a.encryption_metadata->>'iv' AS iv,a.managed_recovery_key AS envelope
    ${confirmedJobs} AND (${exportable}) ORDER BY i.id LIMIT $3`, [id, owner, maximumEntries + 1]);
  if (!rows.length) return unavailable();
  if (rows.length > maximumEntries) return securityJson({ error: 'This collection is too large for a single recovery kit.' }, 413);

  const files = rows.map(({ envelope, ...file }) => ({
    ...file, fileKey: openProtectedArchiveKey(envelope, { userId: owner, jobId: file.jobId, payloadHash: file.payloadHash }),
  }));
  await query(`INSERT INTO audit_events(user_id,event_type,entity_type,entity_id)
    VALUES($1,'archive.recovery_kit_requested','saved_collection',$2)`, [owner, id]);
  const response = securityJson({ files });
  response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return response;
}

async function readCachedKitFile(request: Request, owner: string, id: string, jobId: string) {
  if (!r2Configured()) return unavailable();
  const keyPrefix = "'archives/' || a.user_id || '/' || a.id";
  const [archive] = await query<{ key: string; bytes: number }>(`SELECT a.r2_object_key AS key, a.encrypted_size_bytes::float8 AS bytes
    ${confirmedJobs} AND a.id=$3 AND (${exportable})
    AND (a.r2_object_key=(${keyPrefix} || '.bin')
      OR (left(a.r2_object_key,length(${keyPrefix}))=(${keyPrefix})
        AND substring(a.r2_object_key from length(${keyPrefix})+1) ~ '^-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}[.]bin$'))
    LIMIT 1`, [id, owner, jobId]);
  if (!archive) return unavailable();

  const { client, GetObjectCommand } = await r2Modules();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(180_000)]);
  const result = await client.send(new GetObjectCommand({ Bucket: r2Bucket(), Key: archive.key }), { abortSignal: signal });
  const { Body: body } = result;
  if (!(body instanceof Readable) || result.ContentRange || result.ContentLength !== archive.bytes) {
    if (body instanceof Readable) body.destroy();
    return unavailable();
  }
  const source = addAbortSignal(signal, body);
  const stream = Readable.toWeb(source, {
    strategy: { highWaterMark: source.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
  });
  return new Response(stream as ReadableStream<Uint8Array>, { headers: {
    'Cache-Control': 'private, no-store', 'Content-Length': String(archive.bytes),
    'Content-Type': 'application/octet-stream', 'Content-Security-Policy': "default-src 'none'",
    'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
  } });
}

export async function permanentDelivery(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix)) return null;
  const [id, feature, action, jobId, ...extra] = url.pathname.slice(prefix.length).replace(/\/$/, '').split('/');
  if (feature !== 'permanent-delivery') return null;
  if (!uuid.test(id) || extra.length) return unavailable();

  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({ error: 'Sign in to open your permanent delivery.' }, 401);
    if (user.role !== 'Vault Owner') return unavailable();
    if (request.method === 'GET' && !action) return await showDelivery(user.id, id, url);
    if (request.method === 'POST' && action === 'kit' && !jobId && isVaultOrigin(request)) {
      if (!await rateLimit(request, 'permanent-kit:' + user.id, 5, 1)) {
        return securityJson({ error: 'Too many recovery kit requests. Wait a minute and try again.' }, 429);
      }
      return await createKitIndex(user.id, id);
    }
    const origin = isVaultOrigin(request) || Boolean(vaultOrigin(request) && !request.headers.has('origin') &&
      request.headers.get('sec-fetch-site') === 'same-origin');
    if (request.method === 'GET' && action === 'ciphertext' && jobId && uuid.test(jobId) && origin) {
      return await readCachedKitFile(request, user.id, id, jobId);
    }
    return unavailable();
  } catch {
    return securityJson({ error: 'Your permanent delivery could not be opened. Try again.' }, 503);
  }
}

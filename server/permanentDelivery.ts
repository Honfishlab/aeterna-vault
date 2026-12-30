import { addAbortSignal, Readable } from 'node:stream';
import { verifyArweavePayload } from './arweaveStorage';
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
  multipart?: { parts: number; sourceBytes: number };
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

const verifiedComponent = (alias: 'component' | 'manifest') => `
  ${alias}.state='confirmed' AND ${alias}.transaction_id ~ '^[A-Za-z0-9_-]{43}$'
  AND ${alias}.payload_sha256 ~ '^[a-f0-9]{64}$' AND ${alias}.confirmed_at IS NOT NULL`;
const confirmedMultipart = `
  FROM archivist_saved_collection_items i
  JOIN archivist_saved_collections c ON c.id=i.collection_id
  JOIN archivist_collection_archive_items p ON p.user_id=c.user_id AND p.source_sha256=lower(i.source_hash)
    AND p.original_size=i.size AND p.archive_kind='multipart' AND p.state='confirmed'
  JOIN archivist_multipart_parts manifest ON manifest.parent_job_id=p.job_id AND manifest.kind='manifest'
  WHERE c.id=$1 AND c.user_id=$2 AND c.state='complete' AND i.copied
    AND ${verifiedComponent('manifest')} AND manifest.part_index>0
    AND (SELECT count(*) FROM archivist_multipart_parts component
      WHERE component.parent_job_id=p.job_id AND component.kind='part' AND ${verifiedComponent('component')})=manifest.part_index`;
const multipartExportable = `manifest.wrapped_key IS NOT NULL AND manifest.iv ~ '^[A-Za-z0-9+/]{16}$'
  AND NOT EXISTS (SELECT 1 FROM archivist_multipart_parts component
    WHERE component.parent_job_id=p.job_id AND component.kind='part'
      AND (component.wrapped_key IS NULL OR component.iv IS NULL OR component.iv !~ '^[A-Za-z0-9+/]{16}$'
        OR component.plain_sha256 IS NULL OR component.plain_sha256 !~ '^[a-f0-9]{64}$'))`;
const multipartReceiptFields = `p.job_id AS "jobId",i.title,manifest.transaction_id AS "transactionId",
  manifest.confirmed_at AS "confirmedAt",manifest.payload_sha256 AS "payloadHash",
  manifest.encrypted_bytes::float8 AS "sizeBytes",(${multipartExportable}) IS TRUE AS exportable,
  jsonb_build_object('parts',manifest.part_index,'sourceBytes',p.original_size) AS multipart`;
const receiptUnion = `
  SELECT i.id AS item_id,${receiptFields},NULL::jsonb AS multipart ${confirmedJobs}
  UNION ALL
  SELECT i.id AS item_id,${multipartReceiptFields} ${confirmedMultipart}`;
const indexFields = `i.path AS name,i.album,COALESCE(i.caption,'') AS caption,i.date,
    i.mime_type AS "mimeType",lower(i.source_hash) AS "sourceHash"`;

type ExportPart = {
  jobId: string;
  index: number;
  offset: number;
  plainBytes: number;
  sizeBytes: number;
  payloadHash: string;
  sourceHash: string;
  iv: string;
  transactionId: string;
  envelope: ProtectedFileKey;
};
type MultipartExport = Omit<ExportFile, 'multipart'> & { originalBytes: number; orderedParts: ExportPart[] };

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
    query<Receipt>(`WITH receipts AS (${receiptUnion}) SELECT "jobId",title,"transactionId","confirmedAt","payloadHash",
      "sizeBytes",exportable,multipart FROM receipts ORDER BY item_id LIMIT $3 OFFSET $4`, [id, owner, limit, offset]),
    query<{ confirmed: number; exportable: number }>(`WITH receipts AS (${receiptUnion})
      SELECT count(*)::int AS confirmed,count(*) FILTER (WHERE exportable)::int AS exportable FROM receipts`, [id, owner]),
  ]);
  const canExport = managedRecoveryAvailable();
  return securityJson({
    total: collection.total, confirmed: counts.confirmed, exportable: canExport ? counts.exportable : 0, offset, limit,
    receipts: pages.map(receipt => ({ ...receipt, exportable: canExport && receipt.exportable })),
  });
}

async function createKitIndex(owner: string, id: string) {
  if (!managedRecoveryAvailable()) return securityJson({ error: 'Recovery kit export is temporarily unavailable.' }, 503);

  const [rows, multipart] = await Promise.all([
    query<ExportFile>(`SELECT ${receiptFields},${indexFields},
      a.encryption_metadata->>'iv' AS iv,a.managed_recovery_key AS envelope
      ${confirmedJobs} AND (${exportable}) ORDER BY i.id LIMIT $3`, [id, owner, maximumEntries + 1]),
    query<MultipartExport>(`SELECT manifest.id AS "jobId",i.title,manifest.transaction_id AS "transactionId",
      manifest.confirmed_at AS "confirmedAt",manifest.payload_sha256 AS "payloadHash",
      manifest.encrypted_bytes::float8 AS "sizeBytes",true AS exportable,manifest.iv,manifest.wrapped_key AS envelope,
      p.original_size::float8 AS "originalBytes",${indexFields},
      (SELECT jsonb_agg(jsonb_build_object(
        'jobId',component.id,'index',component.part_index,'offset',component.byte_offset,'plainBytes',component.plain_bytes,
        'sizeBytes',component.encrypted_bytes,'payloadHash',component.payload_sha256,'sourceHash',component.plain_sha256,
        'iv',component.iv,'transactionId',component.transaction_id,'envelope',component.wrapped_key
      ) ORDER BY component.part_index) FROM archivist_multipart_parts component
        WHERE component.parent_job_id=p.job_id AND component.kind='part' AND ${verifiedComponent('component')}) AS "orderedParts"
      ${confirmedMultipart} AND (${multipartExportable}) ORDER BY i.id LIMIT $3`, [id, owner, maximumEntries + 1]),
  ]);
  if (!rows.length && !multipart.length) return unavailable();
  if (rows.length + multipart.length > maximumEntries) return securityJson({ error: 'This collection is too large for a single recovery kit.' }, 413);

  const unwrap = <T extends { jobId: string; payloadHash: string }>({ envelope, ...file }: T & { envelope: ProtectedFileKey }) => ({
    ...file, fileKey: openProtectedArchiveKey(envelope, { userId: owner, jobId: file.jobId, payloadHash: file.payloadHash }),
  });
  const files = [
    ...rows.map(file => unwrap(file)),
    ...multipart.map(({ originalBytes, orderedParts, ...manifest }) => ({
      ...unwrap(manifest), multipart: { originalBytes, parts: orderedParts.map(part => unwrap(part)) },
    })),
  ];
  await query(`INSERT INTO audit_events(user_id,event_type,entity_type,entity_id)
    VALUES($1,'archive.recovery_kit_requested','saved_collection',$2)`, [owner, id]);
  const response = securityJson({ files });
  response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return response;
}

async function readCachedKitFile(request: Request, owner: string, id: string, jobId: string) {
  if (!r2Configured()) return unavailable();
  const [archive] = await query<{ key: string; bytes: number }>(`
    WITH candidates AS (
      SELECT a.r2_object_key AS key, a.encrypted_size_bytes::float8 AS bytes
        ${confirmedJobs} AND a.id=$3 AND (${exportable})
      UNION ALL
      SELECT r.r2_object_key AS key, r.encrypted_bytes::float8 AS bytes FROM archivist_multipart_parts r
      WHERE r.id=$3 AND r.state='confirmed' AND EXISTS (
        SELECT 1 ${confirmedMultipart} AND p.job_id=r.parent_job_id AND (${multipartExportable})
      )
    ) SELECT key,bytes FROM candidates WHERE
      key=('archives/' || $2 || '/' || $3 || '.bin') OR (
        left(key,length('archives/' || $2 || '/' || $3))=('archives/' || $2 || '/' || $3)
        AND substring(key from length('archives/' || $2 || '/' || $3)+1) ~ '^-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}[.]bin$'
      ) LIMIT 1`, [id, owner, jobId]);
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

async function multipartProof(owner: string, id: string, jobId: string, verify: boolean) {
  const [receipt] = await query<{
    transactionId: string; payloadHash: string; originalBytes: number; originalHash: string;
  }>(`SELECT manifest.transaction_id AS "transactionId",manifest.payload_sha256 AS "payloadHash",
    p.original_size::float8 AS "originalBytes",p.source_sha256 AS "originalHash"
    ${confirmedMultipart} AND p.job_id=$3 LIMIT 1`, [id, owner, jobId]);
  if (!receipt) return unavailable();
  if (verify) return securityJson(await verifyArweavePayload(receipt.transactionId, receipt.payloadHash));
  const components = await query(`SELECT id AS "componentId",part_index AS index,kind,byte_offset AS "offset",plain_bytes AS "plainBytes",
    encrypted_bytes AS "sizeBytes",transaction_id AS "transactionId",payload_sha256 AS "payloadHash",
    reward_winston AS "rewardWinston",confirmed_at AS "confirmedAt",attempts AS "submissionAttempts",
    EXISTS (SELECT 1 FROM audit_events a WHERE a.user_id=$2 AND a.entity_id=p.id
      AND a.entity_type='archive_component' AND a.event_type='archive.multipart_staging_ack_lost') AS "stagingInterruptionObserved",
    (SELECT a.metadata->>'transactionId' FROM audit_events a WHERE a.user_id=$2 AND a.entity_id=p.id
      AND a.entity_type='archive_component' AND a.event_type='archive.multipart_production_ack_lost'
      ORDER BY a.id LIMIT 1) AS "productionInterruptedTransactionId"
    FROM archivist_multipart_parts p WHERE parent_job_id=$1 ORDER BY part_index`, [jobId, owner]);
  const response = securityJson({ ...receipt, format: 'aeterna-multipart-v1', components });
  response.headers.set('Content-Disposition', 'attachment; filename="aeterna-' + jobId + '-receipt.json"');
  return response;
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
    if (request.method === 'GET' && (action === 'receipt' || action === 'verify') && jobId && uuid.test(jobId)) {
      if (action === 'verify' && !await rateLimit(request, 'multipart-proof:' + user.id, 10, 1)) {
        return securityJson({ error: 'Too many verification checks. Wait a minute and try again.' }, 429);
      }
      return await multipartProof(user.id, id, jobId, action === 'verify');
    }
    return unavailable();
  } catch {
    return securityJson({ error: 'Your permanent delivery could not be opened. Try again.' }, 503);
  }
}

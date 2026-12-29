import { timingSafeEqual } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { authenticatesArchiveCiphertext } from './archiveCiphertextValidation';
import { authenticatedUser } from './auth';
import { query, withTransaction } from './db';
import { bulkLegacyCandidateCriteria, legacyCiphertextCriteria, legacyDirectCriteria, legacyEnvelopeCriteria,
  legacyManagedRecoveryCriteria, supportedLegacyMediaCriteria } from './legacyArchiveCriteria';
import { managedRecoveryAvailable, openProtectedArchiveKey, protectArchiveKey, type ProtectedFileKey } from './managedArchiveRecovery';
import { r2Bucket, r2Configured, r2Modules } from './r2';
import { isVaultOrigin, securityJson, vaultOrigin } from './vaultSecurityHttp';

const JOB_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_REQUEST_BYTES = 512;
const CANDIDATE_PAGE_SIZE = 50;

export const cachedLegacyArchiveCriteria = `${legacyCiphertextCriteria('a')} AND ${legacyEnvelopeCriteria('a')}`;
export const cachedEnrolledLegacyArchiveCriteria = `${legacyCiphertextCriteria('a')}
  AND ${supportedLegacyMediaCriteria} AND ${legacyManagedRecoveryCriteria}`;

function isBulkLegacyOwner(seed: string, owner: string) {
  return `EXISTS (SELECT 1 FROM arweave_storage_jobs seed JOIN users u ON u.id=seed.user_id
    WHERE seed.id=${seed} AND seed.user_id=${owner} AND u.status='active' AND u.role='Vault Owner'
      AND seed.legacy_managed_recovery_key IS NOT NULL
      AND ${legacyCiphertextCriteria('seed')} AND ${legacyEnvelopeCriteria('seed')})`;
}

const legacyEnrollmentCriteria = (seed: string) => `((${seed}::text IS NULL AND ${legacyEnvelopeCriteria('a')})
  OR (${bulkLegacyCandidateCriteria} AND ${isBulkLegacyOwner(seed, 'a.user_id')}))`;

export function cachedLegacyArchiveJobId() {
  const id = process.env.AETERNA_ARCHIVE_CIPHERTEXT_CACHE_JOB_ID?.trim();
  return id && JOB_ID.test(id) && r2Configured() ? id : null;
}

export function legacyArchiveEnrollmentJobId() {
  const id = cachedLegacyArchiveJobId();
  return id && id === process.env.AETERNA_LEGACY_RECOVERY_JOB_ID?.trim() && managedRecoveryAvailable() ? id : null;
}

function bulkLegacyRecoverySeedId() {
  const id = process.env.AETERNA_LEGACY_RECOVERY_OWNER_SEED_JOB_ID?.trim();
  return id && JOB_ID.test(id) && r2Configured() && managedRecoveryAvailable() ? id : null;
}

type Archive = {
  id: string;
  transaction_id: string;
  payload_sha256: string;
  encrypted_size_bytes: string;
  iv: string;
  encryption_metadata: unknown;
  r2_object_key: string;
  legacy_managed_recovery_key: ProtectedFileKey | null;
};

function notFound() {
  return securityJson({ error: 'This archive is unavailable.' }, 404);
}

async function findArchive(q: typeof query, jobId: string, userId: string, bulkSeed: string | null) {
  const [archive] = await q<Archive>(`SELECT a.id,a.transaction_id,a.payload_sha256,a.encrypted_size_bytes,
    a.encryption_metadata->>'iv' AS iv,a.encryption_metadata,a.r2_object_key,a.legacy_managed_recovery_key
    FROM arweave_storage_jobs a WHERE a.id=$1 AND a.user_id=$2 AND ${legacyCiphertextCriteria('a')}
      AND ${legacyEnrollmentCriteria('$3')}`,
  [jobId, userId, bulkSeed]);
  return archive;
}

async function hasBulkLegacyRecoveryAccess(seed: string, userId: string) {
  const [owner] = await query<{ allowed: boolean }>(`SELECT ${isBulkLegacyOwner('$1', '$2')} AS allowed`, [seed, userId]);
  return owner?.allowed === true;
}

export async function listLegacyRecoveryCandidates(request: Request) {
  const seed = bulkLegacyRecoverySeedId();
  if (!seed || !sameOriginArchiveRead(request)) return notFound();
  try {
    const user = await authenticatedUser(request);
    if (!user || user.role !== 'Vault Owner' || !await hasBulkLegacyRecoveryAccess(seed, user.id)) return notFound();
    const cursor = new URL(request.url).searchParams.get('after');
    if (cursor !== null && !JOB_ID.test(cursor)) return securityJson({ error: 'The archive cursor is invalid.' }, 400);
    const candidates = await query<{ id: string }>(`SELECT a.id,a.original_name AS name,a.payload_sha256 AS "payloadHash",
      a.encryption_metadata AS "encryptionMetadata",a.transaction_id AS "transactionId",a.encrypted_size_bytes AS "sizeBytes",
      a.original_content_type AS "contentType",(${legacyDirectCriteria('a')}) AS "hasCachedArchiveCiphertext"
      FROM arweave_storage_jobs a
      WHERE a.user_id=$1 AND ($2::text IS NULL OR a.id>$2) AND a.id ~ '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$'
        AND a.legacy_managed_recovery_key IS NULL AND ${legacyCiphertextCriteria('a')} AND ${bulkLegacyCandidateCriteria}
        AND ${isBulkLegacyOwner('$4', 'a.user_id')}
      ORDER BY a.id LIMIT $3`, [user.id, cursor, CANDIDATE_PAGE_SIZE + 1, seed]);
    const hasMore = candidates.length > CANDIDATE_PAGE_SIZE;
    const page = candidates.slice(0, CANDIDATE_PAGE_SIZE);
    const response = securityJson({ candidates: page, nextCursor: hasMore ? page.at(-1)!.id : null });
    response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    return response;
  } catch {
    return securityJson({ error: 'Older archives could not be checked. Try again shortly.' }, 503);
  }
}

function sameOriginArchiveRead(request: Request) {
  // Same-origin browser GETs send Fetch Metadata without an Origin header.
  return isVaultOrigin(request) || Boolean(vaultOrigin(request) && !request.headers.has('origin') &&
    request.headers.get('sec-fetch-site') === 'same-origin');
}

async function openCachedCiphertext(archive: Pick<Archive, 'r2_object_key' | 'encrypted_size_bytes'>, signal: AbortSignal) {
  const { client, GetObjectCommand } = await r2Modules();
  const result = await client.send(new GetObjectCommand({ Bucket: r2Bucket(), Key: archive.r2_object_key }), { abortSignal: signal });
  const body = result.Body;
  if (!(body instanceof Readable) || result.ContentRange || result.ContentLength !== Number(archive.encrypted_size_bytes)) {
    if (body instanceof Readable) body.destroy();
    throw new Error('ARCHIVE_CIPHERTEXT_UNAVAILABLE');
  }
  return addAbortSignal(signal, body);
}

export async function readLegacyArchiveCiphertext(request: Request, jobId: string) {
  if (!JOB_ID.test(jobId) || !r2Configured()) return notFound();
  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({ error: 'Sign in to open this archive.' }, 401);
    const bulkSeed = sameOriginArchiveRead(request) ? bulkLegacyRecoverySeedId() : null;
    const [archive] = await query<Pick<Archive, 'r2_object_key' | 'encrypted_size_bytes'>>(`SELECT a.r2_object_key,a.encrypted_size_bytes
      FROM arweave_storage_jobs a WHERE a.id=$1 AND a.user_id=$2
        AND ((a.id=$3 AND ${cachedLegacyArchiveCriteria}) OR ($4::boolean AND
          ((${cachedEnrolledLegacyArchiveCriteria}) OR (${legacyCiphertextCriteria('a')}
            AND ${supportedLegacyMediaCriteria} AND ${legacyDirectCriteria('a')}
            AND ${isBulkLegacyOwner('$5', 'a.user_id')}))))`,
    [jobId, user.id, cachedLegacyArchiveJobId(), user.role === 'Vault Owner', bulkSeed]);
    if (!archive) return notFound();

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(180_000)]);
    const body = await openCachedCiphertext(archive, signal);
    const stream = Readable.toWeb(body, {
      strategy: { highWaterMark: body.readableHighWaterMark, size: (chunk: Uint8Array) => chunk.byteLength },
    });
    return new Response(stream as ReadableStream<Uint8Array>, { headers: {
      'Cache-Control': 'private, no-store',
      'Content-Length': String(archive.encrypted_size_bytes),
      'Content-Type': 'application/octet-stream',
      'Content-Security-Policy': "default-src 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    } });
  } catch {
    return securityJson({ error: 'The private encrypted copy is temporarily unavailable.' }, 503);
  }
}

async function enrollmentInput(request: Request) {
  if (!request.headers.get('content-type')?.match(/^application\/json(?:\s*;|$)/i)
    || Number(request.headers.get('content-length')) > MAX_REQUEST_BYTES || !request.body) return null;
  const reader = request.body.getReader();
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
  const cancelRead = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancelRead, { once: true });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REQUEST_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    const encoded = Buffer.concat(chunks, bytes);
    let body;
    try { body = JSON.parse(encoded.toString('utf8')); }
    finally { encoded.fill(0); }
    if (typeof body?.jobId !== 'string' || !JOB_ID.test(body.jobId)
      || typeof body.fileKey !== 'string' || !KEY.test(body.fileKey)
      || typeof body.payloadHash !== 'string' || !HASH.test(body.payloadHash)) return null;
    return { jobId: body.jobId, fileKey: body.fileKey, payloadHash: body.payloadHash } as const;
  } catch {
    return null;
  } finally {
    signal.removeEventListener('abort', cancelRead);
    for (const chunk of chunks) chunk.fill(0);
    reader.releaseLock();
  }
}

function matchesExistingEnvelope(archive: Archive, userId: string, candidate: Buffer) {
  if (!archive.legacy_managed_recovery_key) return false;
  const stored = Buffer.from(openProtectedArchiveKey(archive.legacy_managed_recovery_key, {
    userId, jobId: archive.id, payloadHash: archive.payload_sha256,
  }), 'base64url');
  try { return timingSafeEqual(stored, candidate); }
  finally { stored.fill(0); }
}

export async function enableLegacySignInRecovery(request: Request) {
  if (!isVaultOrigin(request)) return securityJson({ error: 'Use the Aeterna Vault website to continue.' }, 403);
  const gatedId = legacyArchiveEnrollmentJobId();
  const seed = bulkLegacyRecoverySeedId();
  if (!gatedId && !seed) return notFound();

  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({ error: 'Sign in to enable recovery.' }, 401);
    if (user.role !== 'Vault Owner') return notFound();
    const input = await enrollmentInput(request);
    if (!input) return securityJson({ error: 'The archive recovery request is invalid.' }, 400);
    const bulkSeed = input.jobId === gatedId ? null : seed;
    if (input.jobId !== gatedId && (!bulkSeed || !await hasBulkLegacyRecoveryAccess(bulkSeed, user.id))) return notFound();
    const candidate = Buffer.from(input.fileKey, 'base64url');
    try {
      if (candidate.length !== 32 || candidate.toString('base64url') !== input.fileKey) {
        return securityJson({ error: 'The archive recovery request is invalid.' }, 400);
      }
      const success = () => securityJson({ success: true, hasManagedRecovery: true });
      const invalidKey = () => securityJson({ error: 'This key could not open the verified archive.' }, 422);
      return await withTransaction(async q => {
        request.signal.throwIfAborted();
        // Hold at most one ciphertext verification stream per owner across instances.
        const [lock] = await q<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',
          ['aeterna:legacy-recovery:' + user.id]);
        if (!lock?.locked) return securityJson({ error: 'An archive check is already running. Try again shortly.' }, 429);
        const archive = await findArchive(q, input.jobId, user.id, bulkSeed);
        if (!archive || archive.payload_sha256 !== input.payloadHash) return notFound();
        if (archive.legacy_managed_recovery_key) return matchesExistingEnvelope(archive, user.id, candidate) ? success() : invalidKey();

        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(90_000)]);
        const body = await openCachedCiphertext(archive, signal);
        try {
          if (!await authenticatesArchiveCiphertext(body, candidate, { length: Number(archive.encrypted_size_bytes),
            hash: archive.payload_sha256, iv: Buffer.from(archive.iv, 'base64') }, signal)) return invalidKey();
        } finally { body.destroy(); }
        signal.throwIfAborted();
        const protectedKey = protectArchiveKey(input.fileKey, { userId: user.id, jobId: archive.id, payloadHash: archive.payload_sha256 });
        if (!protectedKey) return invalidKey();

        const [saved] = await q(`WITH enrolled AS (
          UPDATE arweave_storage_jobs a SET legacy_managed_recovery_key=$8::jsonb
          WHERE a.id=$1 AND a.user_id=$2 AND a.transaction_id=$3 AND a.payload_sha256=$4
            AND a.encryption_metadata=$5::jsonb AND a.encrypted_size_bytes=$6 AND a.r2_object_key=$7
            AND a.legacy_managed_recovery_key IS NULL AND ${legacyCiphertextCriteria('a')}
            AND EXISTS (SELECT 1 FROM users u WHERE u.id=a.user_id AND u.status='active' AND u.role='Vault Owner')
            AND ${legacyEnrollmentCriteria('$9')}
          RETURNING a.id,a.user_id
        ), recorded AS (
          INSERT INTO audit_events(user_id,event_type,entity_type,entity_id)
          SELECT user_id,'archive.legacy_sign_in_recovery_enabled','archive',id FROM enrolled
          RETURNING entity_id
        ) SELECT entity_id FROM recorded`, [archive.id, user.id, archive.transaction_id, archive.payload_sha256,
          JSON.stringify(archive.encryption_metadata), archive.encrypted_size_bytes, archive.r2_object_key, JSON.stringify(protectedKey), bulkSeed]);
        if (saved) return success();

        const current = await findArchive(q, input.jobId, user.id, bulkSeed);
        if (current?.transaction_id === archive.transaction_id && current.payload_sha256 === archive.payload_sha256
          && current.iv === archive.iv && matchesExistingEnvelope(current, user.id, candidate)) return success();
        return securityJson({ error: 'The archive changed. Reopen it before enabling sign-in recovery.' }, 409);
      });
    } finally {
      candidate.fill(0);
    }
  } catch {
    return securityJson({ error: 'Sign-in recovery could not be enabled. The existing archive is still available.' }, 503);
  }
}

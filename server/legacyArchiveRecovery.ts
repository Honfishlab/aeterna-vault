import { timingSafeEqual } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { authenticatesArchiveCiphertext } from './archiveCiphertextValidation';
import { authenticatedUser } from './auth';
import { query } from './db';
import { managedRecoveryAvailable, openProtectedArchiveKey, protectArchiveKey, type ProtectedFileKey } from './managedArchiveRecovery';
import { r2Bucket, r2Configured, r2Modules } from './r2';
import { isVaultOrigin, securityJson } from './vaultSecurityHttp';

const JOB_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_REQUEST_BYTES = 512;

// Shared by the owner library, private ciphertext read and enrollment update.
export const cachedLegacyArchiveCriteria = `a.status='confirmed'
  AND a.transaction_id ~ '^[A-Za-z0-9_-]{43}$' AND a.payload_sha256 ~ '^[a-f0-9]{64}$'
  AND a.encryption_algorithm='AES-256-GCM' AND a.encryption_metadata->>'keyManagement'='envelope-v1'
  AND a.encryption_metadata->>'schema'='2' AND a.encryption_metadata->>'iv' ~ '^[A-Za-z0-9+/]{16}$'
  AND a.encrypted_size_bytes BETWEEN 17 AND 104857600
  AND a.r2_object_key='archives/' || a.user_id || '/' || a.id || '.bin'`;

export function cachedLegacyArchiveJobId() {
  const id = process.env.AETERNA_ARCHIVE_CIPHERTEXT_CACHE_JOB_ID?.trim();
  return id && JOB_ID.test(id) && r2Configured() ? id : null;
}

export function legacyArchiveEnrollmentJobId() {
  const id = cachedLegacyArchiveJobId();
  return id && id === process.env.AETERNA_LEGACY_RECOVERY_JOB_ID?.trim() && managedRecoveryAvailable() ? id : null;
}

type Archive = {
  id: string;
  transaction_id: string;
  payload_sha256: string;
  encrypted_size_bytes: string;
  iv: string;
  r2_object_key: string;
  legacy_managed_recovery_key: ProtectedFileKey | null;
};

function notFound() {
  return securityJson({ error: 'This archive is unavailable.' }, 404);
}

async function findArchive(jobId: string, userId: string) {
  const [archive] = await query<Archive>(`SELECT a.id,a.transaction_id,a.payload_sha256,a.encrypted_size_bytes,
    a.encryption_metadata->>'iv' AS iv,a.r2_object_key,a.legacy_managed_recovery_key
    FROM arweave_storage_jobs a WHERE a.id=$1 AND a.user_id=$2 AND ${cachedLegacyArchiveCriteria}`, [jobId, userId]);
  return archive;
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
  if (jobId !== cachedLegacyArchiveJobId()) return notFound();
  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({ error: 'Sign in to open this archive.' }, 401);
    const [archive] = await query<Pick<Archive, 'r2_object_key' | 'encrypted_size_bytes'>>(`SELECT a.r2_object_key,a.encrypted_size_bytes
      FROM arweave_storage_jobs a WHERE a.id=$1 AND a.user_id=$2 AND ${cachedLegacyArchiveCriteria}`, [jobId, user.id]);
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
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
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
  if (!gatedId) return notFound();

  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({ error: 'Sign in to enable recovery.' }, 401);
    if (user.role !== 'Vault Owner') return notFound();
    const input = await enrollmentInput(request);
    if (!input) return securityJson({ error: 'The archive recovery request is invalid.' }, 400);
    if (input.jobId !== gatedId) return notFound();
    const archive = await findArchive(gatedId, user.id);
    if (!archive || archive.payload_sha256 !== input.payloadHash) return notFound();
    const candidate = Buffer.from(input.fileKey, 'base64url');
    try {
      if (candidate.length !== 32 || candidate.toString('base64url') !== input.fileKey) {
        return securityJson({ error: 'The archive recovery request is invalid.' }, 400);
      }
      const success = () => securityJson({ success: true, hasManagedRecovery: true });
      const invalidKey = () => securityJson({ error: 'This key could not open the verified archive.' }, 422);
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

      const [saved] = await query(`WITH enrolled AS (
        UPDATE arweave_storage_jobs a SET legacy_managed_recovery_key=$8::jsonb
        WHERE a.id=$1 AND a.user_id=$2 AND a.transaction_id=$3 AND a.payload_sha256=$4
          AND a.encryption_metadata->>'iv'=$5 AND a.encrypted_size_bytes=$6 AND a.r2_object_key=$7
          AND a.legacy_managed_recovery_key IS NULL AND ${cachedLegacyArchiveCriteria}
          AND EXISTS (SELECT 1 FROM users u WHERE u.id=a.user_id AND u.status='active' AND u.role='Vault Owner')
        RETURNING a.id,a.user_id
      ), recorded AS (
        INSERT INTO audit_events(user_id,event_type,entity_type,entity_id)
        SELECT user_id,'archive.legacy_sign_in_recovery_enabled','archive',id FROM enrolled
        RETURNING entity_id
      ) SELECT entity_id FROM recorded`, [archive.id, user.id, archive.transaction_id, archive.payload_sha256, archive.iv,
        archive.encrypted_size_bytes, archive.r2_object_key, JSON.stringify(protectedKey)]);
      if (saved) return success();

      const current = await findArchive(gatedId, user.id);
      if (current?.transaction_id === archive.transaction_id && current.payload_sha256 === archive.payload_sha256
        && current.iv === archive.iv && matchesExistingEnvelope(current, user.id, candidate)) return success();
      return securityJson({ error: 'The archive changed. Reopen it before enabling sign-in recovery.' }, 409);
    } finally {
      candidate.fill(0);
    }
  } catch {
    return securityJson({ error: 'Sign-in recovery could not be enabled. The existing archive is still available.' }, 503);
  }
}

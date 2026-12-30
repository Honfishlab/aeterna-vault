import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { addAbortSignal, Readable } from 'node:stream';
import { APPROVED_FEE_EXCEEDED, assertApprovedBatchBudget, assertApprovedReward } from './approvedArchivePolicy';
import { archiveGatewayLinks, arweaveTransactionStatus, arweaveWalletInfo, sha256Hex,
  signEncryptedArchive, submitSignedArchive, type SignedArchive } from './arweaveStorage';
import { classifyCollectionQuoteReceipt, loadCollectionQuoteReceiptIndex } from './collectionQuoteReceipts';
import { query, withTransaction } from './db';
import { managedRecoveryAvailable, openProtectedArchiveKey, protectArchiveKey, type ProtectedFileKey } from './managedArchiveRecovery';
import { ARCHIVE_AUTH_TAG_BYTES, configuredMultipartFeeCap, multipartLayout, multipartVideo, multipartWorkerScope,
  MULTIPART_MANIFEST_PLAIN_BYTES, type MultipartWorkerScope } from './multipartPlan';
import { r2Bucket, r2Configured, r2Modules } from './r2';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ID = /^[A-Za-z0-9_-]{43}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const WINSTON = /^[1-9][0-9]{0,30}$/;
const STAGING = 'https://aeterna-archivist-staging.onrender.com';
const TEST_ACK_LOST = 'ARWEAVE_MULTIPART_STAGING_ACK_LOST';
const PRODUCTION_DRILL_ACK_LOST = 'ARWEAVE_MULTIPART_PRODUCTION_ACK_LOST';
const BODY_TAG = ARCHIVE_AUTH_TAG_BYTES;
const ENCRYPTION_CHUNK = 1024 * 1024;

class ArchiveHeld extends Error {}
class LeaseLost extends Error {}
class ProductionRetryDrill extends Error {}

type Parent = {
  job_id: string; batch_id: string; user_id: string; saved_item_id: string; media_id: string;
  source_sha256: string; original_size: string; fee_winston: string; lease_id: string | null; attempts: number;
};
type Component = {
  id: string; parent_job_id: string; part_index: number; kind: 'part' | 'manifest';
  byte_offset: string; plain_bytes: string; encrypted_bytes: string; fee_winston: string;
  state: 'reserved' | 'ready' | 'uploading' | 'submitted' | 'confirmed' | 'held';
  r2_object_key: string | null; payload_sha256: string | null; plain_sha256: string | null; iv: string | null;
  wrapped_key: ProtectedFileKey | null; signed_transaction: SignedArchive | null; transaction_id: string | null;
  reward_winston: string | null; worker_lease_id: string | null; attempts: number;
};
type Original = { key: string; path: string; mime: string };
type Staged = { key: string; payloadHash: string; sourceHash: string; iv: string; wrapped: ProtectedFileKey };

function availableScope(expectedParent?: string) {
  const scope = multipartWorkerScope();
  if (!scope || process.env.ARWEAVE_COLLECTION_APPROVAL_ENABLED !== 'true'
      || !configuredMultipartFeeCap() || !managedRecoveryAvailable() || !r2Configured()) return null;
  if (expectedParent && (scope.kind !== 'staging' || expectedParent !== scope.parentId)) return null;
  return scope;
}

function scopeAllows(scope: MultipartWorkerScope | null, parent: Parent) {
  return scope?.kind === 'staging' ? scope.parentId === parent.job_id : scope?.ownerId === parent.user_id;
}

function partsFor(q: typeof query, parentId: string) {
  return q<Component>('SELECT * FROM archivist_multipart_parts WHERE parent_job_id=$1 ORDER BY part_index', [parentId]);
}

export function validateMultipartPlan(parent: Pick<Parent, 'original_size' | 'fee_winston' | 'source_sha256'>,
  parts: Pick<Component, 'part_index' | 'kind' | 'byte_offset' | 'plain_bytes' | 'encrypted_bytes' | 'fee_winston'>[]) {
  const layout = multipartLayout(Number(parent.original_size));
  if (!layout || layout.length !== parts.length || !WINSTON.test(parent.fee_winston) || !SHA256.test(parent.source_sha256)) {
    throw new ArchiveHeld('ARWEAVE_MULTIPART_INVALID_PLAN');
  }
  let total = 0n;
  for (let index = 0; index < layout.length; index++) {
    const part = parts[index];
    const expected = layout[index];
    if (part.part_index !== expected.partIndex || part.kind !== expected.kind || Number(part.byte_offset) !== expected.byteOffset
      || Number(part.plain_bytes) !== expected.plainBytes || Number(part.encrypted_bytes) !== expected.encryptedBytes
      || !WINSTON.test(part.fee_winston)) throw new ArchiveHeld('ARWEAVE_MULTIPART_INVALID_PLAN');
    total += BigInt(part.fee_winston);
  }
  if (total !== BigInt(parent.fee_winston)) throw new ArchiveHeld('ARWEAVE_MULTIPART_INVALID_PLAN');
  return total;
}

async function approvalScope(q: typeof query, parent: Parent, component?: Component) {
  const scope = availableScope();
  if (!scopeAllows(scope, parent)) throw new LeaseLost();
  const [owner] = await q(`SELECT id FROM users WHERE id=$1 AND status='active'
    AND (NOT $2::boolean OR role='Vault Owner') FOR UPDATE`, [parent.user_id, scope?.kind === 'production']);
  if (!owner) throw new ArchiveHeld('ARWEAVE_MULTIPART_OWNER_UNAVAILABLE');
  const [record] = await q<Original & { collection_id: string; total: string; reserved: string; parent_state: string; lease_id: string | null }>(`
    SELECT m.object_key AS key,s.path,s.mime_type AS mime,b.total_winston::text AS total,
      b.collection_id,p.state AS parent_state,p.lease_id,
      (SELECT sum(i.fee_winston)::text FROM archivist_collection_archive_items i WHERE i.batch_id=b.id) AS reserved
    FROM archivist_collection_archive_approvals b
    JOIN archivist_collection_archive_items p ON p.batch_id=b.id AND p.user_id=b.user_id
    JOIN archivist_saved_collections c ON c.id=b.collection_id AND c.user_id=b.user_id AND c.state='complete'
    JOIN archivist_saved_collection_items s ON s.collection_id=c.id AND s.id=p.saved_item_id AND s.media_id=p.media_id
    JOIN media_objects m ON m.id=p.media_id AND m.user_id=p.user_id
    WHERE b.id=$1 AND b.user_id=$2 AND b.state='approved' AND b.approved_at<b.expires_at
      AND p.job_id=$3 AND p.archive_kind='multipart' AND p.source_sha256=$4 AND p.fee_winston::text=$5
      AND p.saved_item_id=$6 AND p.media_id=$7 AND p.original_size=$8 AND s.copied
      AND lower(s.source_hash)=$4 AND s.size=p.original_size AND m.size_bytes=p.original_size
      AND m.status='ready' AND m.deleted_at IS NULL
  `, [parent.batch_id, parent.user_id, parent.job_id, parent.source_sha256, parent.fee_winston,
    parent.saved_item_id, parent.media_id, parent.original_size]);
  if (!record || !multipartVideo(record.mime)) throw new ArchiveHeld('ARWEAVE_MULTIPART_ORIGINAL_UNAVAILABLE');
  if (record.parent_state !== (component ? 'queued' : 'preparing') || (!component && record.lease_id !== parent.lease_id)) {
    throw new LeaseLost();
  }
  if (component) {
    const [lease] = await q(`SELECT id FROM archivist_multipart_parts WHERE id=$1 AND parent_job_id=$2
      AND worker_lease_id=$3 AND next_attempt_at>now()`, [component.id, parent.job_id, component.worker_lease_id]);
    if (!lease) throw new LeaseLost();
  }
  const parts = await partsFor(q, parent.job_id);
  const total = validateMultipartPlan(parent, parts);
  const limit = configuredMultipartFeeCap();
  if (limit === undefined || total > limit) throw new ArchiveHeld('ARWEAVE_MULTIPART_APPROVED_CAP_EXCEEDED');
  assertApprovedBatchBudget(record.total, record.reserved, parent.fee_winston);
  const receipts = await loadCollectionQuoteReceiptIndex(parent.user_id, { query: q, excludeJobId: parent.job_id });
  if (classifyCollectionQuoteReceipt(receipts, { mediaId: parent.media_id, sourceHash: parent.source_sha256,
    size: Number(parent.original_size), path: record.path })) throw new ArchiveHeld('ARWEAVE_MULTIPART_PRIOR_RECEIPT');
  return { record, parts };
}

function ciphertextPath(owner: string, component: string, lease: string) {
  return 'archives/' + owner + '/' + component + '-' + lease + '.bin';
}

async function stage(parent: Parent, component: Component, lease: string, plaintext: Buffer, signal: AbortSignal): Promise<Staged> {
  if (!UUID.test(lease) || !UUID.test(component.id) || plaintext.byteLength !== Number(component.plain_bytes)) {
    throw new ArchiveHeld('ARWEAVE_MULTIPART_INVALID_COMPONENT');
  }
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const data = Buffer.allocUnsafe(Number(component.encrypted_bytes));
  const path = ciphertextPath(parent.user_id, component.id, lease);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    let written = 0;
    for (let offset = 0; offset < plaintext.length; offset += ENCRYPTION_CHUNK) {
      const encrypted = cipher.update(plaintext.subarray(offset, offset + ENCRYPTION_CHUNK));
      data.set(encrypted, written);
      written += encrypted.length;
    }
    const final = cipher.final();
    data.set(final, written);
    written += final.length;
    data.set(cipher.getAuthTag(), written);
    if (written + BODY_TAG !== data.byteLength) throw new ArchiveHeld('ARWEAVE_MULTIPART_INVALID_COMPONENT');
    const payloadHash = sha256Hex(data);
    const wrapped = protectArchiveKey(key.toString('base64url'), { userId: parent.user_id, jobId: component.id, payloadHash });
    if (!wrapped) throw new ArchiveHeld('ARWEAVE_MULTIPART_KEY_UNAVAILABLE');
    const { client, PutObjectCommand, HeadObjectCommand } = await r2Modules();
    const bucket = r2Bucket();
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: path, Body: data,
      ContentLength: data.byteLength, ContentType: 'application/octet-stream', IfNoneMatch: '*' }), { abortSignal: signal });
    const result = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: path }), { abortSignal: signal });
    if (result.ContentLength !== data.byteLength) throw new ArchiveHeld('ARWEAVE_MULTIPART_STAGED_LENGTH');
    return { key: path, payloadHash, sourceHash: sha256Hex(plaintext), iv: nonce.toString('base64'), wrapped };
  } finally { key.fill(0); data.fill(0); }
}

async function discardUnrecorded(component: Component, key: string) {
  try {
    const [referenced] = await query('SELECT id FROM archivist_multipart_parts WHERE id=$1 AND r2_object_key=$2', [component.id, key]);
    if (referenced) return;
    const { client, DeleteObjectCommand } = await r2Modules();
    await client.send(new DeleteObjectCommand({ Bucket: r2Bucket(), Key: key }), { abortSignal: AbortSignal.timeout(10_000) });
  } catch { /* a private staged orphan can be reconciled separately */ }
}

function stagedPathMatches(parent: Parent, component: Component) {
  const prefix = 'archives/' + parent.user_id + '/' + component.id + '-';
  const key = component.r2_object_key;
  return Boolean(key?.startsWith(prefix) && key.endsWith('.bin') && UUID.test(key.slice(prefix.length, -4)));
}

export async function partitionOriginal(source: AsyncIterable<Uint8Array>, lengths: number[], expectedHash: string,
  consume: (part: Buffer, index: number) => Promise<void>, signal: AbortSignal) {
  const hash = createHash('sha256');
  let index = 0;
  let position = 0;
  let part = Buffer.allocUnsafe(lengths[0]);
  try {
    for await (const chunk of source) {
      signal.throwIfAborted();
      hash.update(chunk);
      for (let offset = 0; offset < chunk.byteLength;) {
        if (index >= lengths.length) throw new ArchiveHeld('ARWEAVE_MULTIPART_ORIGINAL_CHANGED');
        const bytes = Math.min(part.length - position, chunk.byteLength - offset);
        part.set(chunk.subarray(offset, offset + bytes), position);
        position += bytes;
        offset += bytes;
        if (position === part.length) {
          await consume(part, index);
          part.fill(0);
          index++;
          part = Buffer.allocUnsafe(lengths[index] ?? 0);
          position = 0;
        }
      }
    }
    if (index !== lengths.length || hash.digest('hex') !== expectedHash) throw new ArchiveHeld('ARWEAVE_MULTIPART_ORIGINAL_CHANGED');
  } finally { part.fill(0); }
}

export async function tickMultipartPreparation(expectedParent?: string) {
  const scope = availableScope(expectedParent);
  if (!scope) return false;
  const lease = randomUUID();
  const [parent] = await query<Parent>(`
    WITH candidate AS (
      SELECT p.job_id FROM archivist_collection_archive_items p
      JOIN archivist_collection_archive_approvals b ON b.id=p.batch_id AND b.user_id=p.user_id
      JOIN users u ON u.id=p.user_id AND u.status='active'
      WHERE p.archive_kind='multipart' AND p.state IN ('reserved','preparing') AND p.next_attempt_at<=now()
        AND b.state='approved' AND b.approved_at<b.expires_at
        AND ($1::text IS NULL OR p.job_id=$1)
        AND ($2::text IS NULL OR (p.user_id=$2 AND u.role='Vault Owner'))
      ORDER BY p.next_attempt_at,p.job_id LIMIT 1 FOR UPDATE OF p SKIP LOCKED
    )
    UPDATE archivist_collection_archive_items p
    SET state='preparing',lease_id=$3,attempts=attempts+1,next_attempt_at=now()+interval '10 minutes',updated_at=now()
    FROM candidate WHERE p.job_id=candidate.job_id RETURNING p.*`,
  [scope.kind === 'staging' ? scope.parentId : null, scope.kind === 'production' ? scope.ownerId : null, lease]);
  if (!parent) return false;
  try {
    const { record, parts } = await withTransaction(q => approvalScope(q, parent));
    const media = parts.filter(part => part.kind === 'part');
    if (media.some(part => !['reserved','ready'].includes(part.state))) throw new ArchiveHeld('ARWEAVE_MULTIPART_INVALID_COMPONENT');
    const signal = AbortSignal.timeout(8 * 60_000);
    const { client, GetObjectCommand, HeadObjectCommand } = await r2Modules();
    const bucket = r2Bucket();
    const original = await client.send(new GetObjectCommand({ Bucket: bucket, Key: record.key }), { abortSignal: signal });
    const body = original.Body;
    if (!(body instanceof Readable) || original.ContentRange || original.ContentLength !== Number(parent.original_size)) {
      if (body instanceof Readable) body.destroy();
      throw new ArchiveHeld('ARWEAVE_MULTIPART_ORIGINAL_CHANGED');
    }
    try {
      await partitionOriginal(addAbortSignal(signal, body), media.map(part => Number(part.plain_bytes)), parent.source_sha256, async (bytes, index) => {
        const part = media[index];
        if (part.state === 'ready') {
          if (sha256Hex(bytes) !== part.plain_sha256) throw new ArchiveHeld('ARWEAVE_MULTIPART_ORIGINAL_CHANGED');
          if (!stagedPathMatches(parent, part)) throw new ArchiveHeld('ARWEAVE_MULTIPART_STAGED_INVALID');
          const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: part.r2_object_key! }), { abortSignal: signal });
          if (head.ContentLength !== Number(part.encrypted_bytes)) throw new ArchiveHeld('ARWEAVE_MULTIPART_STAGED_INVALID');
          return;
        }
        const destination = ciphertextPath(parent.user_id, part.id, lease);
        let recorded = false;
        try {
          const staged = await stage(parent, part, lease, bytes, signal);
          const [saved] = await query(`UPDATE archivist_multipart_parts c SET state='ready',r2_object_key=$1,
            payload_sha256=$2,plain_sha256=$3,iv=$4,wrapped_key=$5::jsonb
            WHERE c.id=$6 AND c.parent_job_id=$7 AND c.state='reserved'
              AND EXISTS (SELECT 1 FROM archivist_collection_archive_items p WHERE p.job_id=$7 AND p.state='preparing'
                AND p.lease_id=$8 AND p.next_attempt_at>now()) RETURNING c.id`,
          [staged.key, staged.payloadHash, staged.sourceHash, staged.iv, JSON.stringify(staged.wrapped), part.id, parent.job_id, lease]);
          recorded = Boolean(saved);
          if (!recorded) throw new LeaseLost();
        } finally { if (!recorded) await discardUnrecorded(part, destination); }
      }, signal);
    } finally { body.destroy(); }
    await withTransaction(async q => {
      await approvalScope(q, parent);
      const [queued] = await q(`UPDATE archivist_collection_archive_items p SET state='queued',lease_id=NULL,
        updated_at=now(),next_attempt_at=now() WHERE p.job_id=$1 AND p.state='preparing' AND p.lease_id=$2
        AND NOT EXISTS (SELECT 1 FROM archivist_multipart_parts c WHERE c.parent_job_id=p.job_id AND c.kind='part' AND c.state<>'ready')
        RETURNING p.job_id`, [parent.job_id, lease]);
      if (!queued) throw new LeaseLost();
    });
  } catch (error) {
    const hold = error instanceof ArchiveHeld || parent.attempts >= 3;
    if (!(error instanceof LeaseLost)) {
      await query(`UPDATE archivist_collection_archive_items SET state=$1,lease_id=NULL,
        updated_at=now(),next_attempt_at=now()+interval '30 seconds' WHERE job_id=$2 AND lease_id=$3 AND state='preparing'`,
      [hold ? 'held' : 'reserved', parent.job_id, lease]);
      console.warn('Multipart archive preparation needs attention', safeError(error));
    }
  }
  return true;
}

function safeError(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  return /^ARWEAVE_[A-Z0-9_]{1,80}$/.test(code) ? code : 'ARWEAVE_MULTIPART_TRANSPORT_FAILED';
}

async function claimComponent(scope: MultipartWorkerScope) {
  return withTransaction(async q => {
    let selected = scope.kind === 'staging' ? scope.parentId : null;
    if (scope.kind === 'production') {
      // Use the same owner lock as approval to serialize claims for the funded wallet.
      const [owner] = await q(`SELECT id FROM users WHERE id=$1 AND status='active' AND role='Vault Owner' FOR UPDATE`, [scope.ownerId]);
      if (!owner) return null;
      const [inProgress] = await q<{job_id: string}>(`
        SELECT p.job_id FROM archivist_collection_archive_items p WHERE p.user_id=$1
          AND p.archive_kind='multipart' AND p.state='queued'
          AND EXISTS (SELECT 1 FROM archivist_multipart_parts c WHERE c.parent_job_id=p.job_id
            AND (c.signed_transaction IS NOT NULL OR (c.worker_lease_id IS NOT NULL AND c.next_attempt_at>now())))
        ORDER BY p.updated_at,p.job_id LIMIT 1`, [scope.ownerId]);
      selected = inProgress?.job_id ?? null;
    }
    const [parent] = await q<Parent & {part_id: string}>(`
      SELECT p.*, eligible.id AS part_id FROM archivist_collection_archive_items p
      JOIN archivist_collection_archive_approvals b ON b.id=p.batch_id AND b.user_id=p.user_id
      CROSS JOIN LATERAL (
        SELECT c.id,c.next_attempt_at FROM archivist_multipart_parts c
        WHERE c.parent_job_id=p.job_id AND c.next_attempt_at<=now()
          AND (c.state IN ('ready','uploading','submitted') OR (c.kind='manifest' AND c.state='reserved'))
          AND NOT EXISTS (SELECT 1 FROM archivist_multipart_parts active WHERE active.parent_job_id=p.job_id
            AND active.worker_lease_id IS NOT NULL AND active.next_attempt_at>now())
          AND NOT EXISTS (SELECT 1 FROM archivist_multipart_parts preceding
            WHERE preceding.parent_job_id=p.job_id AND preceding.part_index<c.part_index AND preceding.state<>'confirmed')
        ORDER BY c.next_attempt_at,c.part_index LIMIT 1
      ) eligible
      WHERE p.archive_kind='multipart' AND p.state='queued' AND b.state='approved' AND b.approved_at<b.expires_at
        AND ($1::text IS NULL OR p.job_id=$1) AND ($2::text IS NULL OR p.user_id=$2)
      ORDER BY eligible.next_attempt_at,p.job_id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,
    [selected, scope.kind === 'production' ? scope.ownerId : null]);
    if (!parent) return null;
    const [component] = await q<Component>(`UPDATE archivist_multipart_parts c
      SET worker_lease_id=$2,next_attempt_at=now()+interval '10 minutes',
      attempts=c.attempts+CASE WHEN c.state='submitted' THEN 0 ELSE 1 END,
      state=CASE WHEN c.state='ready' THEN 'uploading' ELSE c.state END
      WHERE c.id=$1 AND c.next_attempt_at<=now() RETURNING c.*`, [parent.part_id, randomUUID()]);
    return component ? { parent, component } : null;
  });
}

export function multipartManifest(parent: Pick<Parent, 'original_size' | 'source_sha256'>,
  parts: Array<{ index: number; offset: number; plainBytes: number; sizeBytes: number; sourceHash: string;
    payloadHash: string; iv: string; fileKey: string; transactionId: string }>) {
  const manifest = Buffer.from(JSON.stringify({ version: 'aeterna-multipart-v1', originalBytes: Number(parent.original_size),
    originalHash: parent.source_sha256, parts }));
  try {
    if (manifest.byteLength > MULTIPART_MANIFEST_PLAIN_BYTES) throw new ArchiveHeld('ARWEAVE_MULTIPART_MANIFEST_TOO_LARGE');
    const padded = Buffer.alloc(MULTIPART_MANIFEST_PLAIN_BYTES, 0x20);
    manifest.copy(padded);
    return padded;
  } finally { manifest.fill(0); }
}

async function prepareManifest(parent: Parent, component: Component, parts: Component[], signal: AbortSignal) {
  if (!component.worker_lease_id) throw new LeaseLost();
  const confirmed = parts.filter(part => part.kind === 'part').map(part => {
    if (part.state !== 'confirmed' || !part.transaction_id || !ID.test(part.transaction_id) || !part.payload_sha256
      || !SHA256.test(part.payload_sha256) || !part.plain_sha256 || !SHA256.test(part.plain_sha256) || !part.iv
      || !part.wrapped_key) throw new ArchiveHeld('ARWEAVE_MULTIPART_MANIFEST_RECEIPTS_MISSING');
    const fileKey = openProtectedArchiveKey(part.wrapped_key, { userId: parent.user_id, jobId: part.id, payloadHash: part.payload_sha256 });
    return { index: part.part_index, offset: Number(part.byte_offset), plainBytes: Number(part.plain_bytes),
      sizeBytes: Number(part.encrypted_bytes), payloadHash: part.payload_sha256, sourceHash: part.plain_sha256,
      iv: part.iv, fileKey, transactionId: part.transaction_id };
  });
  const plaintext = multipartManifest(parent, confirmed);
  const destination = ciphertextPath(parent.user_id, component.id, component.worker_lease_id);
  let recorded = false;
  try {
    const staged = await stage(parent, component, component.worker_lease_id, plaintext, signal);
    const [saved] = await query<Component>(`UPDATE archivist_multipart_parts c SET state='uploading',r2_object_key=$1,
      payload_sha256=$2,plain_sha256=$3,iv=$4,wrapped_key=$5::jsonb
      WHERE c.id=$6 AND c.parent_job_id=$7 AND c.worker_lease_id=$8 AND c.next_attempt_at>now() AND c.state='reserved'
        AND NOT EXISTS (SELECT 1 FROM archivist_multipart_parts p WHERE p.parent_job_id=$7 AND p.kind='part' AND p.state<>'confirmed')
      RETURNING c.*`, [staged.key, staged.payloadHash, staged.sourceHash, staged.iv,
      JSON.stringify(staged.wrapped), component.id, parent.job_id, component.worker_lease_id]);
    recorded = Boolean(saved);
    if (!saved) throw new LeaseLost();
    return saved;
  } finally {
    plaintext.fill(0);
    if (!recorded) await discardUnrecorded(component, destination);
  }
}

async function readStaged(parent: Parent, component: Component, signal: AbortSignal) {
  if (!component.payload_sha256 || !SHA256.test(component.payload_sha256) || !stagedPathMatches(parent, component)) {
    throw new ArchiveHeld('ARWEAVE_MULTIPART_STAGED_INVALID');
  }
  const { client, GetObjectCommand } = await r2Modules();
  const stored = await client.send(new GetObjectCommand({ Bucket: r2Bucket(), Key: component.r2_object_key! }), { abortSignal: signal });
  const bytes = Number(component.encrypted_bytes);
  const source = stored.Body;
  if (!(source instanceof Readable) || stored.ContentLength !== bytes || stored.ContentRange) {
    if (source instanceof Readable) source.destroy();
    throw new ArchiveHeld('ARWEAVE_MULTIPART_STAGED_INVALID');
  }
  const data = Buffer.allocUnsafe(bytes);
  let offset = 0;
  try {
    for await (const chunk of addAbortSignal(signal, source) as AsyncIterable<Uint8Array>) {
      if (offset + chunk.byteLength > bytes) throw new ArchiveHeld('ARWEAVE_MULTIPART_STAGED_INVALID');
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (offset !== bytes || sha256Hex(data) !== component.payload_sha256) throw new ArchiveHeld('ARWEAVE_MULTIPART_STAGED_INVALID');
    return data;
  } catch (error) {
    data.fill(0);
    throw error;
  } finally { source.destroy(); }
}

export function multipartWalletWinston(balance: string) {
  const [whole, fraction = ''] = balance.split('.');
  if (!/^\d+$/.test(whole) || !/^\d{0,12}$/.test(fraction) || balance.split('.').length > 2) return null;
  return BigInt(whole) * 1_000_000_000_000n + BigInt(fraction.padEnd(12, '0'));
}

async function requireBalance(parts: Component[]) {
  const wallet = await arweaveWalletInfo();
  const balance = wallet.balanceAr === null ? null : multipartWalletWinston(wallet.balanceAr);
  const remaining = parts.filter(part => part.state !== 'confirmed').reduce((total, part) => total + BigInt(part.fee_winston), 0n);
  if (balance === null || balance < remaining) throw new ArchiveHeld('ARWEAVE_MULTIPART_INSUFFICIENT_BALANCE');
}

export async function verifyMultipartReceipt(component: Pick<Component, 'encrypted_bytes' | 'payload_sha256'>,
  gateways: string[], fetchObject: typeof fetch = fetch) {
  if (gateways.length !== 2 || !component.payload_sha256 || !SHA256.test(component.payload_sha256)) return false;
  try {
    const [first, second] = gateways.map(url => new URL(url));
    if (first.protocol !== 'https:' || second.protocol !== 'https:' || first.origin === second.origin) return false;
  } catch { return false; }
  const expected = Number(component.encrypted_bytes);
  const results = await Promise.all(gateways.map(async url => {
    try {
      const response = await fetchObject(url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok || !response.body || response.headers.has('content-range')) {
        await response.body?.cancel();
        return false;
      }
      const hash = createHash('sha256');
      const body = response.body.getReader();
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await body.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > expected) return false;
          hash.update(value);
        }
        return bytes === expected && hash.digest('hex') === component.payload_sha256;
      } finally { await body.cancel().catch(() => {}); body.releaseLock(); }
    } catch { return false; }
  }));
  return results.every(Boolean);
}

async function releaseConfirmation(component: Component, error: string | null) {
  await query(`UPDATE archivist_multipart_parts SET worker_lease_id=NULL,error_message=$1,
    next_attempt_at=now()+interval '1 minute' WHERE id=$2 AND worker_lease_id=$3 AND state='submitted'`,
  [error, component.id, component.worker_lease_id]);
}

async function confirmComponent(parent: Parent, component: Component) {
  const signed = component.signed_transaction;
  if (!component.transaction_id || !ID.test(component.transaction_id) || signed?.id !== component.transaction_id
    || signed.reward !== component.reward_winston || Number(signed.data_size) !== Number(component.encrypted_bytes)) {
    throw new ArchiveHeld('ARWEAVE_MULTIPART_CHECKPOINT_INVALID');
  }
  assertApprovedReward(component.fee_winston, signed.reward);
  const status = await arweaveTransactionStatus(component.transaction_id);
  if (!status.confirmed) return releaseConfirmation(component, null);
  const gateways = archiveGatewayLinks(component.transaction_id);
  if (!await verifyMultipartReceipt(component, [gateways.gatewayUrl, gateways.fallbackGatewayUrl])) {
    return releaseConfirmation(component, 'ARWEAVE_MULTIPART_GATEWAYS_NOT_VERIFIED');
  }
  await withTransaction(async q => {
    const [confirmed] = await q(`UPDATE archivist_multipart_parts SET state='confirmed',confirmed_at=now(),worker_lease_id=NULL,
      error_message=NULL WHERE id=$1 AND transaction_id=$2 AND worker_lease_id=$3 AND state='submitted' RETURNING id`,
    [component.id, component.transaction_id, component.worker_lease_id]);
    if (!confirmed) throw new LeaseLost();
    await q(`UPDATE archivist_collection_archive_items p SET state='confirmed',updated_at=now()
      WHERE p.job_id=$1 AND p.state='queued' AND p.archive_kind='multipart'
        AND NOT EXISTS (SELECT 1 FROM archivist_multipart_parts c WHERE c.parent_job_id=p.job_id AND c.state<>'confirmed')`, [parent.job_id]);
  });
}

export function simulateMultipartLostAck(parentId: string, partIndex: number, attempts: number, configuredParent: string | null,
  origin: string | undefined, flag: string | undefined) {
  return configuredParent === parentId && origin?.trim().replace(/\/$/, '') === STAGING && flag === 'true' && partIndex === 0 && attempts === 1;
}

async function submitComponent(parent: Parent, initial: Component) {
  const planned = await withTransaction(q => approvalScope(q, parent, initial));
  const signal = AbortSignal.timeout(5 * 60_000);
  const component = initial.state === 'reserved' ? await prepareManifest(parent, initial, planned.parts, signal) : initial;
  let signed = component.signed_transaction;
  if (signed) {
    if (!ID.test(signed.id) || Number(signed.data_size) !== Number(component.encrypted_bytes)) {
      throw new ArchiveHeld('ARWEAVE_MULTIPART_CHECKPOINT_INVALID');
    }
    assertApprovedReward(component.fee_winston, signed.reward);
  }
  const accepted = signed ? await arweaveTransactionStatus(signed.id) : null;
  if (!accepted || (accepted.status !== 200 && accepted.status !== 202)) await requireBalance(planned.parts);

  if (!accepted?.confirmed) {
    const data = await readStaged(parent, component, signal);
    try {
      if (!signed) {
        signed = await signEncryptedArchive({ data, jobId: component.id, payloadHash: component.payload_sha256!,
          contentType: 'application/octet-stream', approvedFeeWinston: component.fee_winston });
        assertApprovedReward(component.fee_winston, signed.reward);
        const checkpoint = signed;
        await withTransaction(async q => {
          await approvalScope(q, parent, component);
          const [saved] = await q(`UPDATE archivist_multipart_parts SET signed_transaction=$1::jsonb
            WHERE id=$2 AND worker_lease_id=$3 AND state='uploading' AND signed_transaction IS NULL RETURNING id`,
          [JSON.stringify(checkpoint), component.id, component.worker_lease_id]);
          if (!saved) throw new LeaseLost();
        });
      }
      await withTransaction(q => approvalScope(q, parent, component));
      await submitSignedArchive(signed, data, () => {
        signal.throwIfAborted();
        if (!scopeAllows(availableScope(), parent)) throw new LeaseLost();
      });
      const scope = availableScope();
      if (!accepted && simulateMultipartLostAck(parent.job_id, component.part_index, component.attempts,
        scope?.kind === 'staging' ? scope.parentId : null, process.env.APP_BASE_URL, process.env.ARWEAVE_MULTIPART_TEST_LOST_ACK)) {
        throw new Error(TEST_ACK_LOST);
      }
      if (!accepted && scope?.kind === 'production' && scope.ownerId === parent.user_id && component.kind === 'part'
        && component.part_index === 0 && component.attempts === 1
        && process.env.ARWEAVE_MULTIPART_PRODUCTION_RETRY_DRILL?.trim() === `${planned.record.collection_id}:${parent.source_sha256}`) {
        // Leave the signed checkpoint intact and exercise the same retry used for a lost gateway response.
        throw new ProductionRetryDrill(PRODUCTION_DRILL_ACK_LOST);
      }
    } finally { data.fill(0); }
  }

  if (!signed) throw new ArchiveHeld('ARWEAVE_MULTIPART_CHECKPOINT_INVALID');
  const [saved] = await query(`UPDATE archivist_multipart_parts SET state='submitted',transaction_id=$1,reward_winston=$2,
    worker_lease_id=NULL,error_message=NULL,next_attempt_at=now()+interval '15 seconds'
    WHERE id=$3 AND worker_lease_id=$4 AND state='uploading' AND signed_transaction->>'id'=$1 RETURNING id`,
  [signed.id, signed.reward, component.id, component.worker_lease_id]);
  if (!saved) throw new LeaseLost();
}

function terminal(error: unknown) {
  return error instanceof ArchiveHeld || [APPROVED_FEE_EXCEEDED,'ARWEAVE_FEE_LIMIT_EXCEEDED',
    'ARWEAVE_FEE_LIMIT_NOT_CONFIGURED','ARWEAVE_COLLECTION_APPROVAL_INVALID','ARWEAVE_CHECKPOINT_INVALID'].includes(safeError(error));
}

export async function processNextMultipartArchive(expectedParent?: string) {
  const scope = availableScope(expectedParent);
  if (!scope) return null;
  const claimed = await claimComponent(scope);
  if (!claimed) return null;
  const { parent, component } = claimed;
  try {
    if (component.state === 'submitted') await confirmComponent(parent, component);
    else await submitComponent(parent, component);
  } catch (error) {
    if (error instanceof LeaseLost) return null;
    if (component.state === 'submitted' && !terminal(error)) {
      await releaseConfirmation(component, safeError(error));
      return { handled: true };
    }
    const code = safeError(error);
    if (scope.kind === 'production' && component.state !== 'submitted' &&
        (code === 'ARWEAVE_MULTIPART_INSUFFICIENT_BALANCE' || code === 'ARWEAVE_FEE_LIMIT_EXCEEDED'
          || (code === APPROVED_FEE_EXCEEDED && !component.signed_transaction))) {
      // A temporary funding or price change must never expand the reserve or replace a checkpoint.
      await query(`UPDATE archivist_multipart_parts SET worker_lease_id=NULL,error_message=$1,
        attempts=greatest(0,attempts-1),next_attempt_at=now()+interval '2 minutes'
        WHERE id=$2 AND worker_lease_id=$3`, [code, component.id, component.worker_lease_id]);
      return { handled: true };
    }
    const hold = terminal(error) || component.attempts >= 4;
    const productionDrill = error instanceof ProductionRetryDrill;
    await withTransaction(async q => {
      const [affected] = await q(`UPDATE archivist_multipart_parts SET state=CASE WHEN $1 THEN 'held' ELSE state END,
        error_message=$2,worker_lease_id=NULL,next_attempt_at=now()+($3*interval '1 second')
        WHERE id=$4 AND worker_lease_id=$5 RETURNING id`,
      [hold, code, code === TEST_ACK_LOST || productionDrill ? 2 : 30, component.id, component.worker_lease_id]);
      if (!affected) return;
      if (hold) {
        await q(`UPDATE archivist_collection_archive_items SET state='held',updated_at=now()
          WHERE job_id=$1 AND archive_kind='multipart' AND state='queued'`, [parent.job_id]);
      }
      if (code === TEST_ACK_LOST) {
        await q(`INSERT INTO audit_events(user_id,event_type,entity_type,entity_id)
          VALUES($1,'archive.multipart_staging_ack_lost','archive_component',$2)`, [parent.user_id, component.id]);
      }
      if (productionDrill) {
        await q(`INSERT INTO audit_events(user_id,event_type,entity_type,entity_id,metadata)
          SELECT $1,'archive.multipart_production_ack_lost','archive_component',id,
            jsonb_build_object('transactionId',signed_transaction->>'id')
          FROM archivist_multipart_parts WHERE id=$2 AND signed_transaction IS NOT NULL`, [parent.user_id, component.id]);
      }
    });
  }
  return { handled: true };
}

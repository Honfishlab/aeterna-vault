import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Upload } from '@aws-sdk/lib-storage';
import { query, withTransaction } from './db';
import { ARCHIVE_GCM_TAG_BYTES } from './collectionQuote';
import { classifyCollectionQuoteReceipt, loadCollectionQuoteReceiptIndex } from './collectionQuoteReceipts';
import { managedRecoveryAvailable, protectArchiveKey } from './managedArchiveRecovery';
import { tickMultipartPreparation } from './multipartArchiveWorker';
import { isMultipartStaging, multipartWorkerScope } from './multipartPlan';
import { r2Bucket, r2Configured, r2Modules } from './r2';

class SourceUnavailable extends Error {}
class PreparationLeaseLost extends Error {}

type ReservedItem = {
  batch_id: string;
  user_id: string;
  saved_item_id: string;
  media_id: string;
  source_sha256: string;
  original_size: string;
  job_id: string;
  fee_winston: string;
  lease_id: string;
  attempts: number;
};
type VaultOriginal = {key:string;path:string;album:string;mime:string};

async function claimReservedItem() {
  const [item] = await query<ReservedItem>(`
    WITH candidate AS (
      SELECT i.batch_id,i.saved_item_id FROM archivist_collection_archive_items i
      JOIN archivist_collection_archive_approvals b ON b.id=i.batch_id AND b.user_id=i.user_id
      WHERE b.state='approved' AND i.archive_kind='direct' AND i.state IN ('reserved','preparing') AND i.next_attempt_at<=now()
      ORDER BY i.next_attempt_at,i.job_id LIMIT 1 FOR UPDATE OF i SKIP LOCKED
    )
    UPDATE archivist_collection_archive_items i
    SET state='preparing',lease_id=$1,attempts=i.attempts+1,
        next_attempt_at=now()+interval '10 minutes',updated_at=now()
    FROM candidate t WHERE i.batch_id=t.batch_id AND i.saved_item_id=t.saved_item_id
    RETURNING i.batch_id,i.user_id,i.saved_item_id,i.media_id,i.source_sha256,i.original_size,
      i.job_id,i.fee_winston,i.lease_id,i.attempts
  `,[randomUUID()]);
  return item;
}

async function originalFor(item: ReservedItem,q: typeof query = query) {
  const [original] = await q<VaultOriginal>(`
    SELECT m.object_key AS key,i.path,i.album,i.mime_type AS mime
    FROM archivist_collection_archive_approvals b
    JOIN archivist_saved_collections c ON c.id=b.collection_id AND c.user_id=b.user_id AND c.state='complete'
    JOIN archivist_saved_collection_items i ON i.collection_id=c.id
    JOIN media_objects m ON m.id=i.media_id AND m.user_id=b.user_id
    WHERE b.id=$1 AND b.user_id=$2 AND b.state='approved' AND i.id=$3 AND i.copied AND i.media_id=$4
      AND lower(i.source_hash)=$5 AND i.size=$6 AND m.size_bytes=i.size AND m.status='ready' AND m.deleted_at IS NULL
  `,[item.batch_id,item.user_id,item.saved_item_id,item.media_id,item.source_sha256,item.original_size]);
  return original;
}

export function sealArchiveStream(source: Readable,fileKey: Buffer,iv: Buffer,expectedHash: string,expectedSize: number) {
  const originalDigest = createHash('sha256');
  const sealedDigest = createHash('sha256');
  const cipher = createCipheriv('aes-256-gcm',fileKey,iv);
  let result: string | undefined;
  const body = Readable.from((async function* () {
    let consumed = 0;
    for await (const chunk of source) {
      const bytes = Buffer.from(chunk);
      consumed += bytes.length;
      if (consumed > expectedSize) throw new SourceUnavailable('The stored original size changed.');
      originalDigest.update(bytes);
      const encrypted = cipher.update(bytes);
      sealedDigest.update(encrypted);
      yield encrypted;
    }
    if (consumed !== expectedSize || originalDigest.digest('hex') !== expectedHash) {
      throw new SourceUnavailable('The stored original did not match the approved digest.');
    }
    const end = Buffer.concat([cipher.final(),cipher.getAuthTag()]);
    sealedDigest.update(end);
    result = sealedDigest.digest('hex');
    yield end;
  })(),{objectMode:false});
  return {body,digest:() => result};
}

async function canPrepareOriginal(item: ReservedItem,original: VaultOriginal,q: typeof query = query) {
  const receipts = await loadCollectionQuoteReceiptIndex(item.user_id,{query:q,excludeJobId:item.job_id});
  return !classifyCollectionQuoteReceipt(receipts,{
    mediaId:item.media_id,sourceHash:item.source_sha256,size:Number(item.original_size),path:original.path,
  });
}

async function discardUnqueuedCiphertext(item: ReservedItem,key: string) {
  const rows = await query<{id:string}>(
    'SELECT id FROM arweave_storage_jobs WHERE id=$1 AND user_id=$2 AND r2_object_key=$3',
    [item.job_id,item.user_id,key],
  );
  if (rows.length) return;
  const modules = await r2Modules();
  await modules.client.send(new modules.DeleteObjectCommand({Bucket:r2Bucket(),Key:key}));
}

async function prepare(item: ReservedItem) {
  const original = await originalFor(item);
  if (!original) throw new SourceUnavailable('The selected original is no longer available.');
  if (!await canPrepareOriginal(item,original)) throw new SourceUnavailable('An earlier archive receipt now needs review.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),8*60_000);
  timeout.unref();
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const encryptedKey = 'archives/' + item.user_id + '/' + item.job_id + '-' + item.lease_id + '.bin';
  let copied = false;
  let source: Readable | undefined;
  let body: Readable | undefined;
  try {
    const modules = await r2Modules();
    const bucket = r2Bucket();
    const size = Number(item.original_size);
    const encryptedSize = size+ARCHIVE_GCM_TAG_BYTES;
    const object = await modules.client.send(new modules.GetObjectCommand({Bucket:bucket,Key:original.key}),{abortSignal:controller.signal});
    if (object.Body instanceof Readable) source = object.Body;
    if (!source || object.ContentLength !== size) throw new SourceUnavailable('The selected original could not be verified.');
    const sealed = sealArchiveStream(source,key,iv,item.source_sha256,size);
    body = sealed.body;
    await new Upload({
      client:modules.client,abortController:controller,queueSize:1,partSize:8*1024*1024,
      params:{Bucket:bucket,Key:encryptedKey,ContentType:'application/octet-stream',ContentLength:encryptedSize,Body:body},
    }).done();
    copied = true;
    const digest = sealed.digest();
    if (!digest) throw new SourceUnavailable('Encryption did not complete.');
    const metadata = {schema:3,algorithm:'AES-256-GCM',keyManagement:'managed-v1',iv:iv.toString('base64')};
    const wrapped = protectArchiveKey(key.toString('base64url'),{ userId:item.user_id,jobId:item.job_id,payloadHash:digest });
    if (!wrapped) throw new Error('Could not store managed recovery key.');
    const head = await modules.client.send(new modules.HeadObjectCommand({Bucket:bucket,Key:encryptedKey}),{abortSignal:controller.signal});
    if (head.ContentLength !== encryptedSize) throw new SourceUnavailable('The encrypted copy could not be verified.');

    await withTransaction(async q => {
      const [owner] = await q("SELECT id FROM users WHERE id=$1 AND status='active' FOR UPDATE",[item.user_id]);
      if (!owner) throw new SourceUnavailable('The collection owner is no longer active.');
      const [reservation] = await q(
        "SELECT 1 FROM archivist_collection_archive_items WHERE job_id=$1 AND batch_id=$2 AND user_id=$3"
        + " AND state='preparing' AND lease_id=$4 FOR UPDATE",
        [item.job_id,item.batch_id,item.user_id,item.lease_id],
      );
      if (!reservation) throw new PreparationLeaseLost();
      if (!await originalFor(item,q) || !await canPrepareOriginal(item,original,q)) {
        throw new SourceUnavailable('The original or its receipt changed before queuing.');
      }
      const filename = original.path.split('/').at(-1)?.slice(0,255) || 'Archive';
      await q(`
        INSERT INTO arweave_storage_jobs(id,user_id,media_object_id,r2_object_key,original_name,original_content_type,
          encrypted_size_bytes,payload_sha256,encryption_metadata,status,album_name,managed_recovery_key,
          collection_batch_id,source_sha256,approved_fee_winston)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'queued',$10,$11::jsonb,$12,$13,$14)
      `,[item.job_id,item.user_id,item.media_id,encryptedKey,filename,original.mime.slice(0,100),encryptedSize,digest,
        JSON.stringify(metadata),original.album.slice(0,200),JSON.stringify(wrapped),item.batch_id,item.source_sha256,item.fee_winston]);
      await q(
        "UPDATE archivist_collection_archive_items SET state='queued',lease_id=NULL,updated_at=now() WHERE job_id=$1 AND lease_id=$2",
        [item.job_id,item.lease_id],
      );
    });
  } catch (error) {
    if (copied) await discardUnqueuedCiphertext(item,encryptedKey).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timeout);
    source?.destroy();
    body?.destroy();
    key.fill(0);
  }
}

async function prepareNextDirectArchive() {
  const item = await claimReservedItem();
  if (!item) return false;
  try {
    await prepare(item);
  } catch (error) {
    if (error instanceof PreparationLeaseLost) return false;
    const code = (error as {code?:string})?.code;
    const status = error instanceof SourceUnavailable || code === '23505' ? 'held' : item.attempts >= 3 ? 'failed' : 'reserved';
    await query(
      "UPDATE archivist_collection_archive_items SET state=$1,lease_id=NULL,updated_at=now(),next_attempt_at=now()+interval '30 seconds'"
      + " WHERE job_id=$2 AND lease_id=$3 AND state='preparing'",
      [status,item.job_id,item.lease_id],
    );
    if (status !== 'held') console.warn('Collection archive preparation needs attention',error instanceof Error ? error.name : 'UnknownError');
  }
  return true;
}

let preferMultipart = false;

export async function tickCollectionArchivePreparation() {
  if (process.env.ARWEAVE_COLLECTION_APPROVAL_ENABLED !== 'true' || !managedRecoveryAvailable() || !r2Configured()) return false;
  const scope = multipartWorkerScope();
  if (isMultipartStaging() && process.env.ARWEAVE_MULTIPART_SUBMIT_ENABLED === 'true') {
    return scope?.kind === 'staging' ? tickMultipartPreparation(scope.parentId) : false;
  }
  if (scope?.kind !== 'production') return prepareNextDirectArchive();

  preferMultipart = !preferMultipart;
  return preferMultipart
    ? (await tickMultipartPreparation()) || prepareNextDirectArchive()
    : (await prepareNextDirectArchive()) || tickMultipartPreparation();
}

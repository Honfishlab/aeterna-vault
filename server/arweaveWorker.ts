import { execute, query, withTransaction } from './db';
import { arweaveArchiveConfigured, arweaveTransactionStatus, sha256Hex, signEncryptedArchive, submitSignedArchive, verifyArweavePayload, type SignedArchive } from './arweaveStorage';
import { APPROVAL_INVALID, APPROVAL_LEASE_LOST, APPROVED_FEE_EXCEEDED, ORIGINAL_NEEDS_REVIEW, UNSUBMITTED_COLLECTION_PRICE_ERRORS, archiveApprovalBinding, assertApprovedBatchBudget, assertApprovedReward } from './approvedArchivePolicy';
import { classifyCollectionQuoteReceipt, loadCollectionQuoteReceiptIndex } from './collectionQuoteReceipts';
import { r2Bucket, r2Modules } from './r2';
import { deadLetter, heartbeat, notifyUser } from './notifications';
import { processNextMultipartArchive } from './multipartArchiveWorker';
import { isMultipartStaging, multipartWorkerScope } from './multipartPlan';

interface ArchiveJob {
  id: string;
  user_id: string;
  media_object_id: string | null;
  original_name: string;
  original_content_type: string;
  r2_object_key: string;
  payload_sha256: string;
  signed_transaction: SignedArchive | null;
  transaction_id: string | null;
  status: 'uploading' | 'submitted';
  attempts: number;
  encrypted_size_bytes: string;
  collection_batch_id?: string | null;
  source_sha256?: string | null;
  approved_fee_winston?: string | null;
}

let busy = false;
let preferMultipart = false;

export function startArweaveWorker() {
  if (busy) return { accepted: false, busy: true };
  busy = true;
  void dispatchArchiveWorker().catch(error => console.error('Arweave worker failed', error)).finally(() => { busy = false; });
  return { accepted: true, busy: false };
}

async function dispatchArchiveWorker() {
  const scope = multipartWorkerScope();
  const stagingTrial = isMultipartStaging() && process.env.ARWEAVE_MULTIPART_SUBMIT_ENABLED === 'true';
  if (!stagingTrial && scope?.kind !== 'production') return processNextArweaveJob();
  const configured = arweaveArchiveConfigured();
  await heartbeat('arweave-worker', { configured });
  if (!configured) return { configured: false };
  if (stagingTrial) return scope?.kind === 'staging' ? processNextMultipartArchive(scope.parentId) : null;

  preferMultipart = !preferMultipart;
  return preferMultipart
    ? (await processNextMultipartArchive()) ?? processDirectArchive()
    : (await processDirectArchive()) ?? processNextMultipartArchive();
}

async function readR2Archive(key: string) {
  const { client, GetObjectCommand } = await r2Modules();
  const object = await client.send(new GetObjectCommand({ Bucket: r2Bucket(), Key: key }));
  return new Uint8Array(await object.Body.transformToByteArray());
}

type ArchiveApproval = NonNullable<ReturnType<typeof archiveApprovalBinding>>;

async function validateCollectionApproval(q: typeof query, job: ArchiveJob, lease: string, approval: ArchiveApproval) {
  // Use the same owner lock as approval and legacy archive reservation. It
  // serializes the receipt check with app writes without holding a lock across
  // signing or gateway requests.
  const [owner] = await q<{id:string}>(
    "SELECT id FROM users WHERE id=$1 AND status='active' FOR UPDATE", [job.user_id],
  );
  if (!owner) throw new Error(APPROVAL_INVALID);

  const [current] = await q<{id:string}>(
    "SELECT id FROM arweave_storage_jobs WHERE id=$1 AND worker_lease_id=$2 AND status='uploading'",
    [job.id,lease],
  );
  if (!current) throw new Error(APPROVAL_LEASE_LOST);

  const [budget] = await q<{total:string; reserved:string; invalid:boolean}>(`
    SELECT b.total_winston AS total, sums.reserved, sums.invalid
    FROM archivist_collection_archive_approvals b
    JOIN archivist_collection_archive_items i ON i.batch_id=b.id AND i.user_id=b.user_id
    JOIN arweave_storage_jobs j ON j.id=i.job_id AND j.user_id=b.user_id AND j.collection_batch_id=b.id
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(all_items.fee_winston),0)::text AS reserved,
        coalesce(bool_or(all_items.fee_winston::text !~ '^[1-9][0-9]{0,30}$'),true) AS invalid
      FROM archivist_collection_archive_items all_items WHERE all_items.batch_id=b.id
    ) sums
    WHERE b.id=$1 AND b.user_id=$2 AND b.state='approved' AND b.approved_at IS NOT NULL
      AND b.approved_at<b.expires_at
      AND i.job_id=$3 AND i.state='queued' AND i.source_sha256=$4 AND i.fee_winston::text=$5
      AND i.media_id=j.media_object_id AND j.media_object_id=$6
      AND j.source_sha256=$4 AND j.approved_fee_winston=$5 AND j.encrypted_size_bytes=$7 AND i.original_size=$8
  `, [approval.batchId,job.user_id,job.id,approval.sourceHash,approval.maximum,job.media_object_id,
    approval.encryptedBytes,approval.originalBytes]);
  if (!budget || budget.invalid) throw new Error(APPROVAL_INVALID);
  assertApprovedBatchBudget(budget.total,budget.reserved,approval.maximum);

  const receipts = await loadCollectionQuoteReceiptIndex(job.user_id,{excludeJobId:job.id,query:q});
  const prior = classifyCollectionQuoteReceipt(receipts,{
    mediaId:job.media_object_id,
    sourceHash:approval.sourceHash,
    size:approval.originalBytes,
    path:job.original_name,
  });
  if (prior) throw new Error(ORIGINAL_NEEDS_REVIEW);
}

export async function processNextArweaveJob(readArchive = readR2Archive) {
  const configured = arweaveArchiveConfigured();
  await heartbeat('arweave-worker', { configured });
  return configured ? processDirectArchive(readArchive) : { configured: false };
}

async function processDirectArchive(readArchive = readR2Archive) {
  const lease = crypto.randomUUID();
  const pinnedJob = process.env.ARWEAVE_WORKER_JOB_ID?.trim() || null;
  const [job] = await query<ArchiveJob>(`UPDATE arweave_storage_jobs
    SET worker_lease_id=$1, next_attempt_at=now()+interval '10 minutes', updated_at=now(),
      attempts=attempts+CASE WHEN status='submitted' THEN 0 ELSE 1 END,
      status=CASE WHEN status='submitted' THEN 'submitted' ELSE 'uploading' END
    WHERE id=(SELECT id FROM arweave_storage_jobs
      WHERE status IN ('queued','uploading','submitted') AND next_attempt_at<=now() AND ($2::text IS NULL OR id=$2)
      ORDER BY CASE WHEN status='submitted' THEN 0 ELSE 1 END, next_attempt_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING *`, [lease, pinnedJob]);
  if (!job) return null;

  if (job.status === 'submitted') {
    const status = await arweaveTransactionStatus(job.transaction_id!);
    const verification = status.confirmed ? await verifyArweavePayload(job.transaction_id!, job.payload_sha256) : null;
    if (!verification?.verified) {
      const message = status.confirmed ? 'The transaction is confirmed. Waiting for both gateways to serve the verified archive.' : null;
      await execute(`UPDATE arweave_storage_jobs SET confirmations=$1,error_message=$2,worker_lease_id=NULL,
        next_attempt_at=now()+interval '1 minute',updated_at=now() WHERE id=$3 AND worker_lease_id=$4`, [status.confirmations, message, job.id, lease]);
      return { id: job.id, status: 'submitted' };
    }
    const updated = await query(`UPDATE arweave_storage_jobs SET status='confirmed',block_height=$1,confirmations=$2,
      confirmed_at=now(),updated_at=now(),error_message=NULL,worker_lease_id=NULL
      WHERE id=$3 AND worker_lease_id=$4 RETURNING id`, [status.blockHeight, status.confirmations, job.id, lease]);
    if (updated.length) await notifyUser(job.user_id, 'success', 'Permanent archive confirmed', `${job.original_name} is ready to recover.`, { actionView: 'audit', entityType: 'arweave_storage_job', entityId: job.id });
    return { id: job.id, status: updated.length ? 'confirmed' : 'lease_lost' };
  }

  let signed = job.signed_transaction;
  try {
    const approval = archiveApprovalBinding(job);
    if (job.attempts > 3) throw new Error('ARWEAVE_RETRY_LIMIT_REACHED');
    if (approval) {
      if (signed) assertApprovedReward(approval.maximum,signed.reward);
      await withTransaction(q => validateCollectionApproval(q,job,lease,approval));
    }
    const data = await readArchive(job.r2_object_key);
    if ((approval && data.byteLength !== approval.encryptedBytes) ||
        sha256Hex(data) !== job.payload_sha256.toLowerCase()) throw new Error('ARCHIVE_HASH_MISMATCH');
    if (!signed) {
      signed = await signEncryptedArchive({
        data, jobId:job.id, mediaId:job.media_object_id, payloadHash:job.payload_sha256,
        contentType:job.original_content_type, approvedFeeWinston:approval?.maximum,
      });
      if (approval) assertApprovedReward(approval.maximum,signed.reward);
      const checkpoint = async (q: typeof query) => q(`UPDATE arweave_storage_jobs SET signed_transaction=$1::jsonb,updated_at=now()
        WHERE id=$2 AND worker_lease_id=$3 RETURNING id`, [JSON.stringify(signed), job.id, lease]);
      const saved = approval ? await withTransaction(async q => {
        await validateCollectionApproval(q,job,lease,approval);
        return checkpoint(q);
      }) : await checkpoint(query);
      if (!saved.length) return { id: job.id, status: 'lease_lost' };
    } else if (approval) {
      await withTransaction(q => validateCollectionApproval(q,job,lease,approval));
    }
    if (approval) assertApprovedReward(approval.maximum,signed.reward);
    await submitSignedArchive(signed, data);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code === APPROVAL_LEASE_LOST) return { id: job.id, status: 'lease_lost' };
    const terminal = ['ARCHIVE_HASH_MISMATCH', 'ARWEAVE_FEE_LIMIT_NOT_CONFIGURED', 'ARWEAVE_FEE_LIMIT_EXCEEDED', 'ARWEAVE_CHECKPOINT_INVALID', 'ARWEAVE_RETRY_LIMIT_REACHED', APPROVAL_INVALID, APPROVED_FEE_EXCEEDED, ORIGINAL_NEEDS_REVIEW].includes(code);
    const retry = !terminal && job.attempts < 3;
    const message = terminal ? code : 'ARWEAVE_UPLOAD_FAILED';
    const releaseIfUnsubmitted = Boolean(job.collection_batch_id && !retry && UNSUBMITTED_COLLECTION_PRICE_ERRORS.includes(code));
    const updated = await query(`
      WITH affected AS (
        UPDATE arweave_storage_jobs SET status=$1,error_message=$2,worker_lease_id=NULL,
          next_attempt_at=now()+($3*interval '1 second'),updated_at=now()
        WHERE id=$4 AND worker_lease_id=$5
        RETURNING id,user_id,collection_batch_id,signed_transaction,transaction_id
      ), released AS (
        UPDATE archivist_collection_archive_items i SET state='failed',updated_at=now()
        FROM affected a WHERE $6::boolean AND i.batch_id=a.collection_batch_id AND i.user_id=a.user_id
          AND i.job_id=a.id AND i.state='queued' AND a.signed_transaction IS NULL AND a.transaction_id IS NULL
      )
      SELECT id FROM affected`,
    [retry ? 'queued' : 'failed', message, Math.min(600, 30 * 2 ** job.attempts), job.id, lease, releaseIfUnsubmitted]);
    if (!retry && updated.length) {
      await deadLetter('arweave', job.id, job.user_id, message, { name: job.original_name });
      await notifyUser(job.user_id, 'error', 'Permanent archive needs attention', 'Open the archive status to see what happened and whether to retry.', { actionView: 'audit', entityType: 'arweave_storage_job', entityId: job.id });
    }
    return { id: job.id, status: updated.length ? (retry ? 'queued' : 'failed') : 'lease_lost' };
  }

  const updated = await query(`UPDATE arweave_storage_jobs SET status='submitted',transaction_id=$1,reward_winston=$2,
    submitted_at=now(),next_attempt_at=now()+interval '1 minute',updated_at=now(),error_message=NULL,worker_lease_id=NULL
    WHERE id=$3 AND worker_lease_id=$4 RETURNING id`, [signed.id, signed.reward, job.id, lease]);
  if (updated.length) await notifyUser(job.user_id, 'info', 'Permanent archive submitted', `${job.original_name} is awaiting confirmation.`, { actionView: 'audit', entityType: 'arweave_storage_job', entityId: job.id });
  return { id: job.id, status: updated.length ? 'submitted' : 'lease_lost', transactionId: signed.id };
}

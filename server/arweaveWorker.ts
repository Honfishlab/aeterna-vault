import { execute, query } from './db';
import { arweaveConfigured, arweaveTransactionStatus, sha256Hex, signEncryptedArchive, submitSignedArchive, verifyArweavePayload, type SignedArchive } from './arweaveStorage';
import { r2Bucket, r2Modules } from './r2';
import { deadLetter, heartbeat, notifyUser } from './notifications';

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
}

let busy = false;
const stagingInterruption = 'ARWEAVE_STAGING_INTERRUPTED_AFTER_ACCEPTANCE';

export function startArweaveWorker() {
  if (busy) return { accepted: false, busy: true };
  busy = true;
  void processNextArweaveJob().catch(error => console.error('Arweave worker failed', error)).finally(() => { busy = false; });
  return { accepted: true, busy: false };
}

async function readR2Archive(key: string) {
  const { client, GetObjectCommand } = await r2Modules();
  const object = await client.send(new GetObjectCommand({ Bucket: r2Bucket(), Key: key }));
  return new Uint8Array(await object.Body.transformToByteArray());
}

export async function processNextArweaveJob(readArchive = readR2Archive) {
  const configured = arweaveConfigured();
  await heartbeat('arweave-worker', { configured });
  if (!configured) return { configured: false };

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
    if (job.attempts > 3) throw new Error('ARWEAVE_RETRY_LIMIT_REACHED');
    const data = await readArchive(job.r2_object_key);
    if (sha256Hex(data) !== job.payload_sha256.toLowerCase()) throw new Error('ARCHIVE_HASH_MISMATCH');
    if (!signed) {
      signed = await signEncryptedArchive({ data, jobId: job.id, mediaId: job.media_object_id, payloadHash: job.payload_sha256, contentType: job.original_content_type });
      const checkpoint = await query(`UPDATE arweave_storage_jobs SET signed_transaction=$1::jsonb,updated_at=now()
        WHERE id=$2 AND worker_lease_id=$3 RETURNING id`, [JSON.stringify(signed), job.id, lease]);
      if (!checkpoint.length) return { id: job.id, status: 'lease_lost' };
    }
    await submitSignedArchive(signed, data);
    // One-shot staging rehearsal. Fail after gateway acceptance and before the
    // submission receipt is committed, then let the normal retry resume.
    if (job.attempts === 1 && process.env.RENDER_SERVICE_ID === 'srv-dcfot6g473hc73dbr1fg'
      && pinnedJob === job.id && process.env.ARWEAVE_STAGING_INTERRUPT_JOB_ID === job.id) {
      console.info('Arweave staging interruption', { jobId: job.id, transactionId: signed.id });
      throw new Error(`${stagingInterruption}:${signed.id}`);
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const terminal = ['ARCHIVE_HASH_MISMATCH', 'ARWEAVE_FEE_LIMIT_NOT_CONFIGURED', 'ARWEAVE_FEE_LIMIT_EXCEEDED', 'ARWEAVE_CHECKPOINT_INVALID', 'ARWEAVE_RETRY_LIMIT_REACHED'].includes(code);
    const retry = !terminal && job.attempts < 3;
    const message = terminal || code.startsWith(`${stagingInterruption}:`) ? code : 'ARWEAVE_UPLOAD_FAILED';
    const updated = await query(`UPDATE arweave_storage_jobs SET status=$1,error_message=$2,worker_lease_id=NULL,
      next_attempt_at=now()+($3*interval '1 second'),updated_at=now() WHERE id=$4 AND worker_lease_id=$5 RETURNING id`,
    [retry ? 'queued' : 'failed', message, Math.min(600, 30 * 2 ** job.attempts), job.id, lease]);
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

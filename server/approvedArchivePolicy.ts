const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = /^[a-f0-9]{64}$/;
const positiveWinston = /^[1-9][0-9]{0,30}$/;
const batchWinston = /^[1-9][0-9]{0,39}$/;
const GCM_TAG_BYTES = 16;

export const APPROVAL_INVALID = 'ARWEAVE_COLLECTION_APPROVAL_INVALID';
export const APPROVED_FEE_EXCEEDED = 'ARWEAVE_APPROVED_FEE_EXCEEDED';
export const ORIGINAL_NEEDS_REVIEW = 'ARWEAVE_ORIGINAL_NEEDS_RECEIPT_REVIEW';
export const APPROVAL_LEASE_LOST = 'ARWEAVE_COLLECTION_APPROVAL_LEASE_LOST';
export const UNSUBMITTED_COLLECTION_PRICE_ERRORS = [APPROVED_FEE_EXCEEDED, 'ARWEAVE_FEE_LIMIT_EXCEEDED'];

type JobBinding = {
  collection_batch_id?: string | null;
  source_sha256?: string | null;
  approved_fee_winston?: string | null;
  encrypted_size_bytes?: string | number;
  media_object_id: string | null;
};

export function archiveApprovalBinding(job: JobBinding) {
  const { collection_batch_id: batchId, source_sha256: sourceHash, approved_fee_winston: maximum } = job;
  if (batchId == null && sourceHash == null && maximum == null) return null;
  const encryptedBytes = Number(job.encrypted_size_bytes);
  if (!batchId || !uuid.test(batchId) || !sourceHash || !digest.test(sourceHash) || !job.media_object_id
      || !maximum || !positiveWinston.test(maximum) || !Number.isSafeInteger(encryptedBytes)
      || encryptedBytes <= GCM_TAG_BYTES || encryptedBytes > 100 * 1024 * 1024) {
    throw new Error(APPROVAL_INVALID);
  }
  return { batchId, sourceHash, maximum, encryptedBytes, originalBytes: encryptedBytes - GCM_TAG_BYTES };
}

export function assertApprovedBatchBudget(total: string, reservedTotal: string, maximum: string) {
  if (!batchWinston.test(total) || !batchWinston.test(reservedTotal) || !positiveWinston.test(maximum)
      || BigInt(maximum) > BigInt(reservedTotal) || BigInt(reservedTotal) > BigInt(total)) {
    throw new Error(APPROVAL_INVALID);
  }
}

export function assertApprovedReward(maximum: string, reward: string) {
  if (!positiveWinston.test(maximum) || !positiveWinston.test(reward) || BigInt(reward) > BigInt(maximum)) {
    throw new Error(APPROVED_FEE_EXCEEDED);
  }
}

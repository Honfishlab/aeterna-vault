ALTER TABLE arweave_storage_jobs
  ADD COLUMN IF NOT EXISTS signed_transaction jsonb,
  ADD COLUMN IF NOT EXISTS worker_lease_id uuid;

-- The previous worker could be interrupted between broadcasting and recording
-- its transaction ID. An abandoned legacy upload requires reconciliation.
UPDATE arweave_storage_jobs
SET status = 'failed', error_message = 'LEGACY_ARCHIVE_RECONCILIATION_REQUIRED', updated_at = now()
WHERE status = 'uploading' AND worker_lease_id IS NULL AND signed_transaction IS NULL;

-- An older worker may have broadcast an archive without saving a transaction
-- ID. Reconcile attempted legacy jobs before letting a signer issue a new one.
UPDATE arweave_storage_jobs
SET status = 'failed', error_message = 'LEGACY_ARCHIVE_RECONCILIATION_REQUIRED', updated_at = now()
WHERE status IN ('queued', 'failed')
  AND attempts > 0
  AND transaction_id IS NULL
  AND signed_transaction IS NULL;

ALTER TABLE arweave_storage_jobs ADD COLUMN IF NOT EXISTS legacy_managed_recovery_key jsonb;

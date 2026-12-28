CREATE TABLE archivist_collection_archive_approvals (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  collection_id uuid NOT NULL REFERENCES archivist_saved_collections(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'quoted' CHECK (state IN ('quoted','approved')),
  total_winston numeric(40,0) NOT NULL CHECK (total_winston > 0),
  plan jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  UNIQUE (id,user_id)
);
CREATE UNIQUE INDEX archivist_unapproved_quote_per_collection ON archivist_collection_archive_approvals(collection_id) WHERE state='quoted';
CREATE INDEX archivist_archive_approval_owner ON archivist_collection_archive_approvals(user_id,collection_id,approved_at DESC);

CREATE TABLE archivist_collection_archive_items (
  batch_id uuid NOT NULL,
  user_id text NOT NULL,
  saved_item_id uuid NOT NULL,
  media_id text NOT NULL,
  source_sha256 text NOT NULL CHECK(source_sha256 ~ '^[a-f0-9]{64}$'),
  job_id text NOT NULL UNIQUE,
  fee_winston numeric(32,0) NOT NULL CHECK (fee_winston > 0),
  original_size bigint NOT NULL CHECK (original_size BETWEEN 1 AND 104857568),
  state text NOT NULL CHECK(state IN ('quoted','reserved','preparing','queued','held','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(batch_id,saved_item_id),
  FOREIGN KEY (batch_id,user_id) REFERENCES archivist_collection_archive_approvals(id,user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX archivist_archive_original_claim ON archivist_collection_archive_items(user_id,source_sha256)
  WHERE state IN ('reserved','preparing','queued');
CREATE INDEX archivist_archive_claim_media ON archivist_collection_archive_items(user_id,media_id)
  WHERE state IN ('reserved','preparing','queued');
CREATE INDEX archivist_archive_prepare_queue ON archivist_collection_archive_items(next_attempt_at,batch_id)
  WHERE state IN ('reserved','preparing');

ALTER TABLE arweave_storage_jobs ADD COLUMN collection_batch_id uuid REFERENCES archivist_collection_archive_approvals(id) ON DELETE RESTRICT;
ALTER TABLE arweave_storage_jobs ADD COLUMN source_sha256 text;
ALTER TABLE arweave_storage_jobs ADD COLUMN approved_fee_winston text;
ALTER TABLE arweave_storage_jobs ADD CONSTRAINT arweave_collection_approval_fields CHECK (
  (collection_batch_id IS NULL AND source_sha256 IS NULL AND approved_fee_winston IS NULL)
  OR (collection_batch_id IS NOT NULL AND source_sha256 IS NOT NULL AND approved_fee_winston IS NOT NULL
    AND source_sha256 ~ '^[a-f0-9]{64}$' AND approved_fee_winston ~ '^[1-9][0-9]{0,30}$')
);
CREATE UNIQUE INDEX archivist_archive_unique_network_original ON arweave_storage_jobs(user_id,source_sha256)
  WHERE source_sha256 IS NOT NULL AND (
    status IN ('staging','queued','uploading','submitted','confirmed')
    OR transaction_id IS NOT NULL OR signed_transaction IS NOT NULL
  );

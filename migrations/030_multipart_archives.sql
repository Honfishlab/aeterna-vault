ALTER TABLE archivist_collection_archive_items
  ADD COLUMN archive_kind text NOT NULL DEFAULT 'direct' CHECK (archive_kind IN ('direct','multipart')),
  DROP CONSTRAINT archivist_collection_archive_items_original_size_check,
  DROP CONSTRAINT archivist_collection_archive_items_state_check;

ALTER TABLE archivist_collection_archive_items
  ADD CONSTRAINT archivist_collection_archive_items_original_size_check CHECK (
    (archive_kind='direct' AND original_size BETWEEN 1 AND 104857568)
    OR (archive_kind='multipart' AND original_size BETWEEN 104857569 AND 536870912)
  ),
  ADD CONSTRAINT archivist_collection_archive_items_state_check CHECK (
    state IN ('quoted','reserved','preparing','queued','held','failed') OR (archive_kind='multipart' AND state='confirmed')
  );

-- A possibly submitted component keeps its source claim across all failure states.
CREATE UNIQUE INDEX archivist_multipart_original_claim ON archivist_collection_archive_items(user_id,source_sha256)
  WHERE archive_kind='multipart';

CREATE TABLE archivist_multipart_parts (
  id text PRIMARY KEY,
  parent_job_id text NOT NULL REFERENCES archivist_collection_archive_items(job_id) ON DELETE CASCADE,
  part_index integer NOT NULL CHECK (part_index BETWEEN 0 AND 17),
  kind text NOT NULL CHECK (kind IN ('part','manifest')),
  byte_offset bigint NOT NULL CHECK (byte_offset BETWEEN 0 AND 536870912),
  plain_bytes bigint NOT NULL,
  encrypted_bytes bigint NOT NULL CHECK (encrypted_bytes=plain_bytes+16),
  fee_winston numeric(32,0) NOT NULL CHECK (fee_winston>0),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','ready','uploading','submitted','confirmed','held')),
  r2_object_key text,
  payload_sha256 text CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  plain_sha256 text CHECK (plain_sha256 ~ '^[a-f0-9]{64}$'),
  iv text CHECK (iv ~ '^[A-Za-z0-9+/]{16}$'),
  wrapped_key jsonb,
  signed_transaction jsonb,
  transaction_id text UNIQUE CHECK (transaction_id ~ '^[A-Za-z0-9_-]{43}$'),
  reward_winston text CHECK (reward_winston ~ '^[1-9][0-9]{0,31}$'),
  confirmed_at timestamptz,
  worker_lease_id uuid,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  error_message text,
  UNIQUE (parent_job_id,part_index),
  CHECK ((kind='part' AND plain_bytes BETWEEN 1 AND 33554416) OR (kind='manifest' AND plain_bytes=32768))
);
CREATE UNIQUE INDEX archivist_multipart_one_manifest ON archivist_multipart_parts(parent_job_id) WHERE kind='manifest';
CREATE INDEX archivist_multipart_parts_pending ON archivist_multipart_parts(parent_job_id,next_attempt_at,part_index)
  WHERE state IN ('reserved','ready','uploading','submitted');

CREATE FUNCTION keep_multipart_parent_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.archive_kind IS DISTINCT FROM OLD.archive_kind OR (OLD.archive_kind='multipart' AND
    ROW(NEW.batch_id,NEW.user_id,NEW.saved_item_id,NEW.media_id,NEW.source_sha256,NEW.job_id,NEW.fee_winston,NEW.original_size)
    IS DISTINCT FROM ROW(OLD.batch_id,OLD.user_id,OLD.saved_item_id,OLD.media_id,OLD.source_sha256,OLD.job_id,OLD.fee_winston,OLD.original_size))
  THEN RAISE EXCEPTION 'multipart archive reservation cannot change';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER archivist_multipart_parent_reservation BEFORE UPDATE ON archivist_collection_archive_items
  FOR EACH ROW EXECUTE FUNCTION keep_multipart_parent_reservation();

CREATE FUNCTION keep_multipart_component_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.parent_job_id,NEW.part_index,NEW.kind,NEW.byte_offset,NEW.plain_bytes,NEW.encrypted_bytes,NEW.fee_winston)
    IS DISTINCT FROM ROW(OLD.id,OLD.parent_job_id,OLD.part_index,OLD.kind,OLD.byte_offset,OLD.plain_bytes,OLD.encrypted_bytes,OLD.fee_winston)
  THEN RAISE EXCEPTION 'multipart archive component reservation cannot change';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER archivist_multipart_component_reservation BEFORE UPDATE ON archivist_multipart_parts
  FOR EACH ROW EXECUTE FUNCTION keep_multipart_component_reservation();

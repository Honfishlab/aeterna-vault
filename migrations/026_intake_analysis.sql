ALTER TABLE archivist_intake_projects
    ADD COLUMN sort_lease_until timestamptz,
    ADD COLUMN sort_lease_token uuid,
    ADD COLUMN ai_attempts integer NOT NULL DEFAULT 0,
    ADD COLUMN ai_status text NOT NULL DEFAULT 'pending';
ALTER TABLE archivist_intake_files
    ADD COLUMN intake_role text NOT NULL DEFAULT 'asset',
    ADD COLUMN zip_member jsonb,
    ADD COLUMN zip_cursor bigint,
    ADD COLUMN zip_entries integer NOT NULL DEFAULT 0,
    ADD COLUMN indexed_bytes bigint NOT NULL DEFAULT 0,
    ADD COLUMN date_source text,
    ADD COLUMN metadata jsonb,
    ADD COLUMN sidecar_found boolean NOT NULL DEFAULT false,
    ADD COLUMN ai_requested boolean NOT NULL DEFAULT false,
    ADD COLUMN ai_caption boolean NOT NULL DEFAULT false;
CREATE TABLE archivist_intake_sidecars (
    project_id uuid NOT NULL REFERENCES archivist_intake_projects(id) ON DELETE CASCADE,
    target_path text NOT NULL,
    PRIMARY KEY (project_id, target_path),
    metadata jsonb NOT NULL
);
CREATE INDEX archivist_intake_processing_files ON archivist_intake_files(project_id,
    (CASE WHEN parent_id IS NULL AND path ~* '[.]zip$' THEN 0 WHEN intake_role='metadata' THEN 1 WHEN sidecar_found THEN 2 ELSE 3 END),
    created_at, id) WHERE state='ready';
CREATE INDEX archivist_intake_source_path ON archivist_intake_files(project_id,path) WHERE state='ready';

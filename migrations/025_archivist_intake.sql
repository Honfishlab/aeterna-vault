CREATE TABLE archivist_intake_projects (
    id uuid PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title text NOT NULL,
    use_ai boolean NOT NULL DEFAULT false,
    state text NOT NULL DEFAULT 'upload' CHECK (state IN ('upload','queued','processing','review','deleting','deleted')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '14 days'),
    sort_started_at timestamptz,
    extended boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX archivist_intake_one_active ON archivist_intake_projects(user_id) WHERE state <> 'deleted';
CREATE INDEX archivist_intake_work ON archivist_intake_projects(state, expires_at, updated_at);

CREATE TABLE archivist_intake_files (
    id uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES archivist_intake_projects(id) ON DELETE CASCADE,
    parent_id uuid REFERENCES archivist_intake_files(id) ON DELETE CASCADE,
    source_key text NOT NULL,
    path text NOT NULL,
    size bigint NOT NULL CHECK (size > 0 AND size <= 100000000000),
    modified bigint NOT NULL DEFAULT 0,
    object_key text NOT NULL,
    upload_id text,
    state text NOT NULL DEFAULT 'upload' CHECK (state IN ('upload','ready','done','duplicate','excluded','error')),
    album text,
    date text,
    title text,
    caption text,
    note text,
    preview_key text,
    hash text,
    lease_until timestamptz,
    lease_token uuid,
    attempts integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (project_id, source_key)
);
CREATE INDEX archivist_intake_file_review ON archivist_intake_files(project_id, state, album, id);
CREATE INDEX archivist_intake_file_hash ON archivist_intake_files(project_id, hash) WHERE hash IS NOT NULL;

CREATE TABLE archivist_saved_collections (
    id uuid PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source_project_id uuid REFERENCES archivist_intake_projects(id) ON DELETE SET NULL,
    title text NOT NULL,
    selected_albums text[] NOT NULL,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','copying','failed','complete','deleting','deleted')),
    item_count integer NOT NULL,
    album_count integer NOT NULL,
    bytes bigint NOT NULL,
    copied_count integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    saved_at timestamptz,
    lease_until timestamptz,
    lease_token uuid,
    error text
);
CREATE UNIQUE INDEX archivist_saved_collection_source ON archivist_saved_collections(source_project_id)
    WHERE source_project_id IS NOT NULL AND state <> 'deleted';
CREATE INDEX archivist_saved_collection_owner ON archivist_saved_collections(user_id,saved_at DESC,id)
    WHERE state = 'complete';
CREATE INDEX archivist_saved_work ON archivist_saved_collections(state,updated_at,id);

CREATE TABLE archivist_saved_collection_items (
    id uuid PRIMARY KEY,
    collection_id uuid NOT NULL REFERENCES archivist_saved_collections(id) ON DELETE CASCADE,
    media_id text REFERENCES media_objects(id) ON DELETE SET NULL,
    source_item_id uuid NOT NULL,
    album text NOT NULL,
    title text NOT NULL,
    caption text,
    date text,
    path text NOT NULL,
    mime_type text NOT NULL,
    size bigint NOT NULL,
    source_hash text NOT NULL,
    copied boolean NOT NULL DEFAULT false,
    attempts integer NOT NULL DEFAULT 0,
    UNIQUE (collection_id, source_item_id)
);
CREATE INDEX archivist_saved_item_album ON archivist_saved_collection_items(collection_id,album,id);
CREATE INDEX archivist_saved_copy_pending ON archivist_saved_collection_items(collection_id,id) WHERE NOT copied;

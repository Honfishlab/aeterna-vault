CREATE TABLE IF NOT EXISTS archivist_projects (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  brief text NOT NULL DEFAULT '',
  use_ai boolean NOT NULL DEFAULT false,
  source_album text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'analyzing', 'review', 'approved')),
  proposal jsonb,
  approved_groups jsonb,
  album_count integer NOT NULL DEFAULT 0,
  item_count integer NOT NULL DEFAULT 0,
  version integer NOT NULL DEFAULT 1,
  analysis_started_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz
);

CREATE INDEX IF NOT EXISTS archivist_projects_owner_updated_idx
  ON archivist_projects(user_id, updated_at DESC);

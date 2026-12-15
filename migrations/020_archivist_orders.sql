CREATE TABLE IF NOT EXISTS archivist_orders (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  package text NOT NULL CHECK (package IN ('keepsake', 'family', 'legacy', 'care', 'documents')),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'quoted', 'paid', 'organizing', 'review', 'delivered', 'closed')),
  quote_cents integer CHECK (quote_cents BETWEEN 100 AND 10000000),
  checkout_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS archivist_orders_recent ON archivist_orders(updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS archivist_orders_one_open_package ON archivist_orders(user_id, package)
  WHERE status NOT IN ('delivered', 'closed');

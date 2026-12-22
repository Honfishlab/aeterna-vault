ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_method text NOT NULL DEFAULT 'password'
  CHECK (auth_method IN ('password', 'passkey'));

CREATE TABLE IF NOT EXISTS account_passkeys (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key bytea NOT NULL,
  counter bigint NOT NULL CHECK (counter >= 0),
  transports text[] NOT NULL DEFAULT '{}',
  label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX IF NOT EXISTS account_passkeys_user_id_idx ON account_passkeys(user_id);

CREATE TABLE IF NOT EXISTS passkey_challenges (
  token_hash text PRIMARY KEY,
  operation text NOT NULL CHECK (operation IN ('register', 'sign_in')),
  user_id text REFERENCES users(id) ON DELETE CASCADE,
  challenge text NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK ((operation = 'register') = (user_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS passkey_challenges_expires_idx ON passkey_challenges(expires_at);

CREATE TABLE IF NOT EXISTS vault_recovery_contacts (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email text NOT NULL,
  invitation_hash text NOT NULL UNIQUE,
  invitation_expires_at timestamptz NOT NULL,
  accepted_at timestamptz
);

CREATE TABLE IF NOT EXISTS vault_recovery_requests (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  owner_token_hash text NOT NULL UNIQUE,
  contact_token_hash text UNIQUE,
  contact_approved_at timestamptz,
  expires_at timestamptz NOT NULL
);

ALTER TABLE arweave_storage_jobs ADD COLUMN IF NOT EXISTS managed_recovery_key jsonb;

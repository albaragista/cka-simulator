-- Admin Console durable state. Runtime SQLite migration creates the same tables;
-- this file is applied by Neon deployments through the normal migration process.
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, action TEXT NOT NULL,
  target_type TEXT NOT NULL, target_id TEXT, metadata_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_labs (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, domain TEXT,
  metadata_json TEXT NOT NULL, published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_lab_permissions (
  lab_id TEXT NOT NULL REFERENCES admin_labs(id) ON DELETE CASCADE,
  domain TEXT NOT NULL, resource TEXT NOT NULL, PRIMARY KEY (lab_id, domain, resource)
);
CREATE TABLE IF NOT EXISTS admin_override_requests (
  id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, environment TEXT NOT NULL,
  lab_id TEXT, session_id TEXT, command_hash TEXT NOT NULL, block_reason TEXT NOT NULL,
  admin_reason TEXT NOT NULL, status TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
  token_hash TEXT, confirmed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL
);

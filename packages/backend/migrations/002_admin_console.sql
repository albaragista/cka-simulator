-- Admin Console durable state. Runtime SQLite migration creates the same tables.
-- Neon runtime reads/writes cka_preview or cka_production; never create these
-- tables in public, which would bypass the environment isolation boundary.
-- Migration metadata: PR135 validation uses this idempotent migration for explicit preview/production targets.
DO $$
DECLARE
  schema_name TEXT;
BEGIN
  FOREACH schema_name IN ARRAY ARRAY['cka_preview', 'cka_production'] LOOP
    EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', schema_name);
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I.admin_audit_log (
      id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, action TEXT NOT NULL,
      target_type TEXT NOT NULL, target_id TEXT, metadata_json TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL
    )', schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON %I.admin_audit_log (created_at DESC)', schema_name);
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I.admin_labs (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, domain TEXT,
      metadata_json TEXT NOT NULL, published BOOLEAN NOT NULL DEFAULT FALSE,
      archived BOOLEAN NOT NULL DEFAULT FALSE, source_lab_id TEXT UNIQUE,
      created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
    )', schema_name);
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I.admin_lab_permissions (
      lab_id TEXT NOT NULL REFERENCES %I.admin_labs(id) ON DELETE CASCADE,
      domain TEXT NOT NULL, resource TEXT NOT NULL, PRIMARY KEY (lab_id, domain, resource)
    )', schema_name, schema_name);
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I.admin_override_requests (
      id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, environment TEXT NOT NULL,
      lab_id TEXT, session_id TEXT, command_hash TEXT NOT NULL, block_reason TEXT NOT NULL,
      admin_reason TEXT NOT NULL, status TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      token_hash TEXT, confirmed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL
    )', schema_name);
    EXECUTE format('CREATE INDEX IF NOT EXISTS admin_override_expiry_idx ON %I.admin_override_requests (expires_at)', schema_name);
  END LOOP;
END $$;
DO $$
DECLARE schema_name TEXT;
BEGIN
  FOREACH schema_name IN ARRAY ARRAY['cka_preview', 'cka_production'] LOOP
    EXECUTE format('ALTER TABLE %I.admin_labs ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT FALSE', schema_name);
    EXECUTE format('ALTER TABLE %I.admin_labs ADD COLUMN IF NOT EXISTS source_lab_id TEXT', schema_name);
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS admin_labs_source_lab_idx ON %I.admin_labs(source_lab_id) WHERE source_lab_id IS NOT NULL', schema_name);
  END LOOP;
END $$;

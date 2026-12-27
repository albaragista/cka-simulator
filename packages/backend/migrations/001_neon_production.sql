-- Idempotent Neon PostgreSQL schema for CKA Simulator Production boundary (cka_production).
-- Apply ONLY to the dedicated Production Neon Free project (NEON_DATABASE_URL_PRODUCTION).
-- Never share a Neon project/database between Production and Preview.

CREATE SCHEMA IF NOT EXISTS "cka_production";

CREATE TABLE IF NOT EXISTS "cka_production"."boundary_jobs" (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL CHECK (environment = 'production'),
  account_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (environment, account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS boundary_jobs_account_idx
  ON "cka_production"."boundary_jobs" (account_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS "cka_production"."boundary_nonces" (
  namespace TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at_ms BIGINT NOT NULL,
  PRIMARY KEY (namespace, nonce)
);

CREATE INDEX IF NOT EXISTS boundary_nonces_expires_idx
  ON "cka_production"."boundary_nonces" (namespace, expires_at_ms);

-- Stores ONLY SHA-256 hex digests of single-use terminal tickets (TTL <= 30s).
CREATE TABLE IF NOT EXISTS "cka_production"."boundary_terminal_tickets" (
  ticket_hash TEXT PRIMARY KEY,
  environment TEXT NOT NULL CHECK (environment = 'production'),
  account_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS boundary_terminal_tickets_expires_idx
  ON "cka_production"."boundary_terminal_tickets" (expires_at_ms);

CREATE TABLE IF NOT EXISTS "cka_production"."auth_accounts" (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'google',
  provider_sub TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  name TEXT,
  picture_url TEXT,
  scopes TEXT NOT NULL,
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  token_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
  ,role TEXT
  ,banned BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS "cka_production"."auth_sessions" (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES "cka_production"."auth_accounts"(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS auth_sessions_account_idx
  ON "cka_production"."auth_sessions" (account_id);
CREATE INDEX IF NOT EXISTS auth_sessions_expires_idx
  ON "cka_production"."auth_sessions" (expires_at);

CREATE TABLE IF NOT EXISTS "cka_production"."oauth_states" (
  state TEXT PRIMARY KEY,
  code_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  requested_scope TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS oauth_states_expires_idx
  ON "cka_production"."oauth_states" (expires_at);

CREATE TABLE IF NOT EXISTS "cka_production"."sync_state" (
  account_id TEXT PRIMARY KEY REFERENCES "cka_production"."auth_accounts"(id) ON DELETE CASCADE,
  drive_enabled INTEGER NOT NULL DEFAULT 0,
  auto_sync INTEGER NOT NULL DEFAULT 1,
  drive_file_id TEXT,
  last_synced_at TEXT,
  last_snapshot_sha256 TEXT,
  last_status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "cka_production"."sessions" (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  kind TEXT NOT NULL,
  exam_id TEXT,
  exercise_number INTEGER,
  status TEXT NOT NULL,
  cluster_name TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_updated_idx
  ON "cka_production"."sessions" (updated_at DESC);
CREATE INDEX IF NOT EXISTS sessions_exercise_idx
  ON "cka_production"."sessions" (exercise_number);
CREATE INDEX IF NOT EXISTS sessions_status_idx
  ON "cka_production"."sessions" (status);

CREATE TABLE IF NOT EXISTS "cka_production"."attempts" (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES "cka_production"."sessions"(id),
  kind TEXT NOT NULL,
  exam_id TEXT,
  exercise_number INTEGER,
  title TEXT NOT NULL,
  domain TEXT,
  score INTEGER,
  passed INTEGER,
  duration_ms INTEGER,
  started_at TEXT,
  submitted_at TEXT NOT NULL,
  detail TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS attempts_submitted_idx
  ON "cka_production"."attempts" (submitted_at DESC);
CREATE INDEX IF NOT EXISTS attempts_kind_idx
  ON "cka_production"."attempts" (kind);

CREATE TABLE IF NOT EXISTS "cka_production"."question_results" (
  attempt_id TEXT NOT NULL REFERENCES "cka_production"."attempts"(id),
  question_number INTEGER NOT NULL,
  awarded DOUBLE PRECISION NOT NULL,
  points DOUBLE PRECISION NOT NULL,
  score INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  report TEXT NOT NULL,
  suggestion TEXT,
  PRIMARY KEY (attempt_id, question_number)
);

CREATE TABLE IF NOT EXISTS "cka_production"."learner_state" (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "cka_production"."lockscreen_attempts" (
  ip_hash TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL,
  first_failed_at TIMESTAMPTZ NOT NULL,
  locked_until TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS "cka_production"."labs" (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  title TEXT NOT NULL,
  task_steps TEXT NOT NULL,
  command_validations TEXT NOT NULL,
  references_json TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  notes TEXT NOT NULL,
  published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS labs_account_updated_idx ON "cka_production"."labs" (account_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS "cka_production"."admin_audit_log" (
  id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, action TEXT NOT NULL,
  target_type TEXT NOT NULL, target_id TEXT, metadata_json TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS "cka_production"."admin_labs" (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, domain TEXT, metadata_json TEXT NOT NULL,
  published BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS "cka_production"."admin_lab_permissions" (
  lab_id TEXT NOT NULL REFERENCES "cka_production"."admin_labs"(id) ON DELETE CASCADE,
  domain TEXT NOT NULL, resource TEXT NOT NULL, PRIMARY KEY (lab_id, domain, resource)
);

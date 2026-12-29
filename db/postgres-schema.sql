-- Load Lab v2.3.0 — Enterprise PostgreSQL Target Schema
-- Provides relational integrity, multi-tenant Row-Level Security (RLS) templates,
-- indexing, and retention support for multi-host enterprise deployments.

BEGIN;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS organizations (
  id              TEXT PRIMARY KEY,
  slug            TEXT UNIQUE NOT NULL,
  name            TEXT NOT NULL,
  customer_ref    TEXT NOT NULL DEFAULT '',
  retention_count INTEGER NOT NULL DEFAULT 20 CHECK (retention_count BETWEEN 5 AND 500),
  retention_days  INTEGER NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 7 AND 3650),
  branding_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS projects (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  slug        TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  slo_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS memberships (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id  TEXT REFERENCES projects(id) ON DELETE CASCADE,
  actor       TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('viewer', 'reviewer', 'operator', 'project_admin', 'org_admin')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reports (
  seq         BIGSERIAL PRIMARY KEY,
  id          TEXT UNIQUE NOT NULL,
  org_id      TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  body        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS report_meta (
  report_id    TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE,
  org_id       TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  release_tag  TEXT NOT NULL DEFAULT '',
  tags_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes        TEXT NOT NULL DEFAULT '',
  is_baseline  BOOLEAN NOT NULL DEFAULT FALSE,
  provenance   TEXT NOT NULL DEFAULT 'synthetic_fixture',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS active_runs (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor      TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit (
  id         BIGSERIAL PRIMARY KEY,
  org_id     TEXT,
  at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor      TEXT NOT NULL,
  action     TEXT NOT NULL,
  run_id     TEXT
);

CREATE TABLE IF NOT EXISTS domains (
  host       TEXT PRIMARY KEY,
  org_id     TEXT,
  body       JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  token_hash  TEXT UNIQUE NOT NULL,
  org_id      TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor       TEXT NOT NULL,
  sub         TEXT NOT NULL,
  role        TEXT NOT NULL,
  provider    TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at  BIGINT NOT NULL,
  revoked_at  BIGINT
);

CREATE TABLE IF NOT EXISTS telemetry_imports (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  run_id       TEXT,
  source       TEXT NOT NULL,
  imported_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  samples_json JSONB NOT NULL,
  summary_json JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS report_schedules (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  cadence      TEXT NOT NULL CHECK (cadence IN ('daily', 'weekly', 'monthly')),
  format       TEXT NOT NULL CHECK (format IN ('html', 'json', 'csv')),
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at  TIMESTAMPTZ,
  next_run_at  TIMESTAMPTZ,
  created_by   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(org_id);
CREATE INDEX IF NOT EXISTS idx_memberships_org_actor ON memberships(org_id, actor);
CREATE INDEX IF NOT EXISTS idx_reports_org_seq ON reports(org_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_report_meta_org_proj ON report_meta(org_id, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action_at ON audit(action, at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_actor_exp ON sessions(actor, expires_at);
CREATE INDEX IF NOT EXISTS idx_telemetry_org_run ON telemetry_imports(org_id, run_id);

-- Row-Level Security template (enable after setting app.current_org_id per session/transaction)
-- ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
-- CREATE POLICY org_isolation_projects ON projects
--   USING (org_id = current_setting('app.current_org_id', true));
-- ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
-- CREATE POLICY org_isolation_reports ON reports
--   USING (org_id = current_setting('app.current_org_id', true));
-- ALTER TABLE report_meta ENABLE ROW LEVEL SECURITY;
-- CREATE POLICY org_isolation_report_meta ON report_meta
--   USING (org_id = current_setting('app.current_org_id', true));

INSERT INTO schema_migrations(version, name) VALUES (2, 'enterprise-multitenancy-reporting-sessions-v2.3.0')
ON CONFLICT (version) DO NOTHING;

COMMIT;

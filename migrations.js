export const MIGRATIONS = [
  {
    version: 1,
    name: 'baseline-v2.2.0',
    sql: `
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, runId TEXT
      );
      CREATE TABLE IF NOT EXISTS reports (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS active (
        id TEXT PRIMARY KEY, actor TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS domains (
        host TEXT PRIMARY KEY, body TEXT NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: 'enterprise-multitenancy-reporting-sessions-v2.3.0',
    sql: `
      CREATE TABLE IF NOT EXISTS organizations (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        customerRef TEXT NOT NULL DEFAULT '',
        retentionCount INTEGER NOT NULL DEFAULT 20,
        retentionDays INTEGER NOT NULL DEFAULT 90,
        brandingJson TEXT NOT NULL DEFAULT '{}',
        createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        orgId TEXT NOT NULL,
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        sloJson TEXT NOT NULL DEFAULT '{}',
        createdAt TEXT NOT NULL,
        UNIQUE(orgId, slug)
      );
      CREATE TABLE IF NOT EXISTS memberships (
        id TEXT PRIMARY KEY,
        orgId TEXT NOT NULL,
        projectId TEXT,
        actor TEXT NOT NULL,
        role TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS report_meta (
        reportId TEXT PRIMARY KEY,
        orgId TEXT NOT NULL,
        projectId TEXT NOT NULL,
        releaseTag TEXT NOT NULL DEFAULT '',
        tagsJson TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        isBaseline INTEGER NOT NULL DEFAULT 0,
        provenance TEXT NOT NULL DEFAULT 'synthetic_fixture',
        createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        tokenHash TEXT UNIQUE NOT NULL,
        orgId TEXT NOT NULL,
        actor TEXT NOT NULL,
        sub TEXT NOT NULL,
        role TEXT NOT NULL,
        provider TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        expiresAt INTEGER NOT NULL,
        revokedAt INTEGER
      );
      CREATE TABLE IF NOT EXISTS telemetry_imports (
        id TEXT PRIMARY KEY,
        orgId TEXT NOT NULL,
        projectId TEXT NOT NULL,
        runId TEXT,
        source TEXT NOT NULL,
        importedAt TEXT NOT NULL,
        samplesJson TEXT NOT NULL,
        summaryJson TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS report_schedules (
        id TEXT PRIMARY KEY,
        orgId TEXT NOT NULL,
        projectId TEXT NOT NULL,
        name TEXT NOT NULL,
        cadence TEXT NOT NULL,
        format TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        lastRunAt TEXT,
        nextRunAt TEXT,
        createdBy TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_projects_org ON projects(orgId);
      CREATE INDEX IF NOT EXISTS idx_memberships_org_actor ON memberships(orgId, actor);
      CREATE INDEX IF NOT EXISTS idx_report_meta_org_proj ON report_meta(orgId, projectId, createdAt);
      CREATE INDEX IF NOT EXISTS idx_sessions_actor_exp ON sessions(actor, expiresAt);
      CREATE INDEX IF NOT EXISTS idx_telemetry_org_run ON telemetry_imports(orgId, runId);
      CREATE INDEX IF NOT EXISTS idx_audit_action_at ON audit(action, at);
    `,
  },
];

export const SEALED_ENTERPRISE_TABLES = [
  'organizations',
  'projects',
  'memberships',
  'report_meta',
  'sessions',
  'telemetry_imports',
  'report_schedules',
];

export function applyMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      appliedAt TEXT NOT NULL
    );
  `);
  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((r) => r.version),
  );
  const record = db.prepare('INSERT INTO schema_migrations(version,name,appliedAt) VALUES (?,?,?)');
  const appliedNow = [];
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(migration.sql);
      record.run(migration.version, migration.name, new Date().toISOString());
      db.exec('COMMIT');
      appliedNow.push(migration.version);
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw Error('Database migration v' + migration.version + ' failed.', { cause: err });
    }
  }
  return appliedNow;
}

export function getSchemaVersion(db) {
  try {
    const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get();
    return row?.version ?? 0;
  } catch {
    return 0;
  }
}

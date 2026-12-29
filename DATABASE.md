# Database Architecture & Migrations

## SQLite Storage (Single-Host Default)

Load Lab uses Node.js built-in `node:sqlite` (`DatabaseSync`) with:
- `PRAGMA locking_mode = EXCLUSIVE` (single writer enforced)
- `PRAGMA synchronous = FULL` (durable commits)
- `PRAGMA busy_timeout = 1000`
- Versioned transactional migrations recorded in `schema_migrations` (`migrations.js`).

### Schema Version 2 Tables

| Table | Purpose |
| --- | --- |
| `audit` | Append/capped audit trail (default 10,000 rows) |
| `reports` | Complete test reports JSON (configurable `LAB_REPORT_RETENTION`, default `20`, range `5`–`500`) |
| `active` | Crash-recovery markers for in-flight runs |
| `domains` | Preserved v2.2.0 DNS verification registry records |
| `workspace` | Tenant/issuer/audience binding and HMAC-SHA256 integrity seal |
| `schema_migrations` | Applied migration versions and UTC timestamps |
| `organizations` | Organisation metadata, retention policy, and report branding |
| `projects` | Per-org projects/workspaces and SLO thresholds |
| `memberships` | Actor-to-org/project role assignments |
| `report_meta` | Release tags, tags array, notes, baseline marker, provenance |
| `sessions` | Hashed, expiring, revocable enterprise sessions |
| `telemetry_imports` | Imported server-side telemetry samples and correlation summaries |
| `report_schedules` | Scheduled report metadata and run timestamps |

### Upgrading from v2.2.0

Opening a v2.2.0 SQLite database with v2.3.0 automatically runs Migration `2` inside a transaction. Sealed v2.2.0 corporate databases whose new enterprise tables are empty are verified against the legacy HMAC payload first, then transparently upgraded to the v2.3.0 seal upon startup bootstrap. Verified by `test/migrations.test.js`.

## PostgreSQL Target Migration Path

For multi-host enterprise deployments:

1. Provision PostgreSQL 15+ and apply [db/postgres-schema.sql](db/postgres-schema.sql).
2. Stop Load Lab cleanly and export your SQLite database:
   ```bash
   node db/migrate-sqlite-to-pg.mjs /path/to/reports.sqlite /secure/export.sql YOUR_ORG_ID
   ```
3. Inspect the generated SQL and apply it inside a transaction against PostgreSQL.
4. Enable the Row-Level Security (RLS) policy templates included at the bottom of `db/postgres-schema.sql`.

### Rollback Strategy

Retain the original SQLite database and an encrypted JWE snapshot (`BACKUP-RESTORE.md`) before running any upgrade or export. To roll back, stop the upgraded instance and restore the snapshot to a fresh private directory.

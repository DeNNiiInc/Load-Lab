# Changelog

## v2.3.0 — Enterprise Platform, Analytics & Observability

### Added
- **Versioned SQLite migrations** (`migrations.js`) with `schema_migrations`, indexes, and seamless upgrade path from sealed v2.2.0 databases.
- **Multi-organisation & project management** (`tenancy.js`, `store.js`, `proxy-server.js`) with 5 roles (`viewer`, `reviewer`, `operator`, `project_admin`, `org_admin`), SLOs, report branding, and strict cross-organisation isolation (`403` + `denied.cross_org` audit).
- **Enterprise authentication extensions** (`auth.js`, `enterprise.js`): OIDC discovery client, Microsoft Entra ID URL builder, PKCE `S256` helpers, JWKS rotation cache, `groups`/`roles` claim mappings, revocable server-side sessions, logout endpoint, and hashed service identities.
- **PostgreSQL target schema & migration utility** (`db/postgres-schema.sql`, `db/migrate-sqlite-to-pg.mjs`) with RLS policy templates.
- **Backup verification CLI** (`node enterprise.js verify ARCHIVE KEYFILE`).
- **Analytics & reporting engine** (`analytics.js`): provenance badges, latency histogram, per-endpoint breakdown, availability summary, release-to-release baseline comparison & regression detection, historical trend charts, actionable recommendations, server telemetry correlation (JSON/CSV), and printable branded HTML executive reports.
- **Sanitized HAR resource waterfall & bottleneck analysis** (`insights.js`).
- **Observability & monitoring** (`observability.js`, `monitoring/`): `/ready` probe, structured secret-redacting JSON logger, event-loop delay monitor, API latency P95, OTel-compatible trace span buffer, Prometheus exposition endpoint, optional NDJSON audit sink (`LAB_AUDIT_LOG_FILE`), `GET /api/audit/verify`, `Idempotency-Key` deduplication on `POST /api/runs`, and Prometheus/Grafana/OTel configs.
- **Enterprise SaaS dashboard UI** (`index.html`, `styles.css`, `script.js`): Executive Overview, Workspace Distribution tab & Executive HTML export, Site Analysis Waterfall, searchable/taggable Run History, Comparisons, Monitoring & Telemetry Correlation, and Admin (Organisations & Projects, Audit & Integrity, Schedules, Sessions).
- **Comprehensive tests & docs**: 5 new Node test suites (`auth`, `tenancy`, `analytics`, `observability`, `migrations`), `enterprise-e2e.mjs`, `planning/` tracker, and full v2.3.0 documentation suite.

### Changed
- Bumped version to `2.3.0`.
- Parsed request URLs via `new URL()` in `proxy-server.js` to support query parameters cleanly while keeping strict allowlist checks.
- Added configurable report retention (`LAB_REPORT_RETENTION`, default remains `20`).
- Added skip-to-content link, `prefers-reduced-motion`, semantic table regions, and auto-scroll for mobile nav tabs.

### Deferred / Preserved
- Existing v2.2.0 `domains.js` DNS TXT verification registry and regression tests preserved untouched; §9 domain verification expansions deferred per workspace rule.
- Workload engine remains strictly bounded to isolated loopback fixtures and explicitly opted-in local apps.

## v2.2.0 — Domain verification and enterprise controls
- DNS TXT ownership verification, corporate RS256 `at+jwt` validation, HMAC workspace integrity seal, encrypted JWE backups, process supervision, `/health` and `/api/metrics`.

## v2.1.0 — Managed testing and reporting
- Operator/viewer roles, SQLite persistence, startup interruption recovery, offline HAR import, historical reports.

## v2.0.0 — Application redesign
- Modern responsive dashboard, bounded local workload engine, JSON/CSV exports, Playwright E2E suite.

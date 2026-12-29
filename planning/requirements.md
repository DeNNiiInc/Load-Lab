# Requirements Gap Analysis & Tracker — Load Lab v2.3.0

Baseline commit: `1d8871f` (`main`, post-PR #1 merge).

Status legend: `Pending` · `In progress` · `Implemented` · `Testing` · `Verified` · `Blocked` · `Deferred`

## Product & Safety Boundaries

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| SAF-01 | Loopback-only dashboard & bounded workload engine (`§3`) | Implemented & verified | Verified | Strict `127.0.0.1` binding, `X-Load-Lab: allow` opt-in, `HEAD /` probe, never weakened; `test/web.test.js` & `soak.mjs` |
| SAF-02 | Live public-domain stress testing (`§3`) | Not performed | Deferred | Requires separate safety and authorisation assessment per `CLAUDE.md §3` |

## Domain Ownership Verification (`§9`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| DOM-01 | Preserve existing v2.2.0 DNS TXT verification (`domains.js`) | Implemented & verified | Verified | Preserved untouched; `test/domains.test.js` & `registry.mjs` pass |
| DOM-02 | Domain ownership history, renewal reminders, approval workflows, multi-approvers, transfer, exports, customer associations, `DOMAIN-VERIFICATION.md` (`§9`, `§19`) | Not implemented | Deferred | **Deferred per workspace rule** (ignore website/domain verification expansion requests in repository) |

## Enterprise Authentication & Identity (`§10`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| AUTH-01 | Local access keys & corporate RS256 `at+jwt` validation | Implemented & verified | Verified | `test/managed.test.js`, `test/enterprise.test.js` |
| AUTH-02 | OIDC discovery & Microsoft Entra ID compatibility | Missing | Verified | `auth.js`, `test/auth.test.js` (controlled loopback fixtures) |
| AUTH-03 | JWKS key rotation cache & cooldown refresh | Static JWKS only | Verified | `auth.js` (`createJwksResolver`), `test/auth.test.js` |
| AUTH-04 | Group/role claim mappings (`groups`, `roles`) | Subject map only | Verified | `enterprise.js` & `auth.js` (`groupRoleMap`), `test/auth.test.js` |
| AUTH-05 | Enterprise sessions, expiry, logout & revocation | Stateless bearer only | Verified | `migrations.js`, `store.js`, `proxy-server.js`, `test/auth.test.js` |
| AUTH-06 | Service identities (`svc:<id>:<secret>`) | Missing | Verified | `enterprise.js` (`serviceIdentities`), `test/auth.test.js` |

## Multi-Tenancy, Database, HA & Audit (`§11`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| TEN-01 | Multi-org, projects, workspaces & role hierarchy | Single-host/tenant DB | Verified | `migrations.js`, `tenancy.js`, `store.js`, `proxy-server.js`, `test/tenancy.test.js` |
| TEN-02 | Automated cross-organisation data isolation tests | Missing | Verified | `test/tenancy.test.js` (403 across orgs, projects, reports, comparisons, telemetry, memberships) |
| DB-01 | Versioned transactional SQLite migrations & indexes | Ad-hoc `CREATE IF NOT EXISTS` | Verified | `migrations.js`, `test/migrations.test.js` (v2.2.0 sealed DB upgrade) |
| DB-02 | Configurable report retention & audited deletion | Hardcoded 20 | Verified | `store.js` (default `20`), `test/migrations.test.js` |
| DB-03 | PostgreSQL target schema & SQLite-to-PG migration tool | Missing | Verified | `db/postgres-schema.sql`, `db/migrate-sqlite-to-pg.mjs`, `test/migrations.test.js` |
| HA-01 | `/ready` readiness endpoint & `Idempotency-Key` support | `/health` only | Verified | `proxy-server.js`, `test/observability.test.js` |
| HA-02 | Encrypted snapshot verification CLI (`enterprise.js verify`) | `keygen`/`backup`/`restore` only | Verified | `enterprise.js` (`verifySnapshot`), `test/migrations.test.js` |
| HA-03 | Multi-host failover & active-active clustering | Single-host supervisor | Deferred | Infrastructure-level; documented in `DEPLOYMENT.md` & `KNOWN-LIMITATIONS.md` |
| AUD-01 | Integrity verification API (`/api/audit/verify`), filterable audit & optional NDJSON sink | Startup check only | Verified | `enterprise.js`, `store.js`, `proxy-server.js`, `test/observability.test.js` |

## Reporting & Analytics (`§12`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| REP-01 | Provenance labels (synthetic, opted-in local, imported, estimate) | Partial | Verified | `analytics.js`, `test/analytics.test.js` |
| REP-02 | Latency histogram, per-path breakdown, availability summary | Missing | Verified | `analytics.js`, Workspace `#distribution` tab, `enterprise-e2e.mjs` |
| REP-03 | Baseline comparisons, release-to-release diffs & regression detection | Missing | Verified | `analytics.js`, `#comparePage`, `test/analytics.test.js`, `enterprise-e2e.mjs` |
| REP-04 | Percentile trend chart across runs | Missing | Verified | `analytics.js` (`buildTrend`), `#overviewPage`, `enterprise-e2e.mjs` |
| REP-05 | Actionable performance recommendations | Missing | Verified | `analytics.js`, `test/analytics.test.js`, `enterprise-e2e.mjs` |
| REP-06 | Sanitized HAR resource waterfall & bottleneck analysis | Aggregate stats only | Verified | `insights.js`, `test/analytics.test.js`, `enterprise-e2e.mjs` |
| REP-07 | Tagging, notes, baseline flag, search & filtering | Missing | Verified | `report_meta`, `GET /api/reports`, `#past`, `enterprise-e2e.mjs` |
| REP-08 | Branded printable HTML/PDF executive report export | JSON/CSV only | Verified | `analytics.js`, `GET /api/reports/:id/executive`, `test/analytics.test.js`, `enterprise-e2e.mjs` |
| REP-09 | Scheduled report generation records & manual trigger | Missing | Verified | `report_schedules`, `/api/schedules`, `#adminPage`, `enterprise-e2e.mjs` |

## Monitoring & Observability (`§13`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| OBS-01 | Structured JSON logger with secret redaction | Plain `console.log` | Verified | `observability.js`, `test/observability.test.js` |
| OBS-02 | Runtime metrics (event-loop delay, memory, API latency) | Basic uptime/counts | Verified | `observability.js`, `GET /api/metrics`, `test/observability.test.js` |
| OBS-03 | Prometheus exposition endpoint & Grafana/OTel configs | Missing | Verified | `GET /api/metrics/prometheus`, `monitoring/*`, `test/observability.test.js` |
| OBS-04 | OTel-compatible trace span ring buffer | Missing | Verified | `observability.js`, `GET /api/telemetry/traces`, `test/observability.test.js` |
| OBS-05 | Authorised server-side telemetry import & correlation | Missing | Verified | `analytics.js`, `POST /api/telemetry`, `#monitoringPage`, `enterprise-e2e.mjs` |

## UI/UX & Documentation (`§14`, `§19`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| UI-01 | Enterprise dashboard views (Overview, Workspace, Site analysis, Run history, Compare, Monitoring, Admin) | 3 basic views | Verified | `index.html`, `styles.css`, `script.js`, screenshots inspected |
| UI-02 | Responsive 320px–1440px, dark/light themes, keyboard & skip-link accessibility | Good baseline | Verified | `enterprise-e2e.mjs` & baseline E2E suites |
| DOC-01 | Full documentation suite (17 docs) | Only `README`, `OPERATIONS`, `CLAUDE` | Verified | `DOMAIN-VERIFICATION.md` deferred per workspace rule |

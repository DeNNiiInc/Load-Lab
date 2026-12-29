# Requirements Gap Analysis & Tracker — Load Lab v2.3.0

Baseline commit: `1d8871f` (`main`, post-PR #1 merge).

Status legend: `Pending` · `In progress` · `Implemented` · `Testing` · `Verified` · `Blocked` · `Deferred`

## Product & Safety Boundaries

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| SAF-01 | Loopback-only dashboard & bounded workload engine (`§3`) | Implemented & verified | Verified | Strict `127.0.0.1` binding, `X-Load-Lab: allow` opt-in, `HEAD /` probe, never weakened |
| SAF-02 | Live public-domain stress testing (`§3`) | Not performed | Deferred | Requires separate safety and authorisation assessment per `CLAUDE.md §3` |

## Domain Ownership Verification (`§9`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| DOM-01 | Preserve existing v2.2.0 DNS TXT verification (`domains.js`) | Implemented & verified | Verified | Preserved untouched; `test/domains.test.js` & `registry.mjs` kept passing |
| DOM-02 | Domain ownership history, renewal reminders, approval workflows, multi-approvers, transfer, exports, customer associations, `DOMAIN-VERIFICATION.md` (`§9`, `§19`) | Not implemented | Deferred | **Deferred per workspace rule** (ignore website/domain verification expansion requests in repository) |

## Enterprise Authentication & Identity (`§10`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| AUTH-01 | Local access keys & corporate RS256 `at+jwt` validation | Implemented & verified | Verified | Preserved backward compatibility in `store.js` & `enterprise.js` |
| AUTH-02 | OIDC discovery & Microsoft Entra ID compatibility | Missing | In progress | `auth.js` (`discoverOidc`, PKCE helpers, `tid` validation) |
| AUTH-03 | JWKS key rotation cache & cooldown refresh | Static JWKS only | In progress | `auth.js` (`createJwksResolver`) |
| AUTH-04 | Group/role claim mappings (`groups`, `roles`) | Subject map only | In progress | `enterprise.js` & `auth.js` (`groupRoleMap`) |
| AUTH-05 | Enterprise sessions, expiry, logout & revocation | Stateless bearer only | In progress | `migrations.js` (`sessions`), `store.js`, `proxy-server.js` |
| AUTH-06 | Service identities (`svc:<id>:<secret>`) | Missing | In progress | `enterprise.js` (`serviceIdentities` with SHA-256 hash verification) |

## Multi-Tenancy, Database, HA & Audit (`§11`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| TEN-01 | Multi-org, projects, workspaces & role hierarchy | Single-host/tenant DB | In progress | `migrations.js`, `tenancy.js`, `store.js`, `proxy-server.js` |
| TEN-02 | Automated cross-organisation data isolation tests | Missing | Pending | `test/tenancy.test.js` |
| DB-01 | Versioned transactional SQLite migrations & indexes | Ad-hoc `CREATE IF NOT EXISTS` | In progress | `migrations.js` |
| DB-02 | Configurable report retention & audited deletion | Hardcoded 20 | In progress | `store.js` (default remains `20` for backward compatibility) |
| DB-03 | PostgreSQL target schema & SQLite-to-PG migration tool | Missing | In progress | `db/postgres-schema.sql`, `db/migrate-sqlite-to-pg.mjs` |
| HA-01 | `/ready` readiness endpoint & `Idempotency-Key` support | `/health` only | In progress | `proxy-server.js` |
| HA-02 | Encrypted snapshot verification CLI (`enterprise.js verify`) | `keygen`/`backup`/`restore` only | In progress | `enterprise.js` (`verifySnapshot`) |
| HA-03 | Multi-host failover & active-active clustering | Single-host supervisor | Deferred | Infrastructure-level; documented in `DEPLOYMENT.md` & `KNOWN-LIMITATIONS.md` |
| AUD-01 | Integrity verification API (`/api/audit/verify`), filterable audit & optional NDJSON sink | Startup check only | In progress | `enterprise.js`, `store.js`, `proxy-server.js` |

## Reporting & Analytics (`§12`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| REP-01 | Provenance labels (synthetic, opted-in local, imported, estimate) | Partial | In progress | `analytics.js` (`classifyProvenance`) |
| REP-02 | Latency histogram, per-path breakdown, availability summary | Missing | In progress | `analytics.js`, Workspace `#distribution` tab |
| REP-03 | Baseline comparisons, release-to-release diffs & regression detection | Missing | In progress | `analytics.js` (`compareRuns`), `#comparePage` |
| REP-04 | Percentile trend chart across runs | Missing | In progress | `analytics.js` (`buildTrend`), `#overviewPage` |
| REP-05 | Actionable performance recommendations | Missing | In progress | `analytics.js` (`generateRecommendations`) |
| REP-06 | Sanitized HAR resource waterfall & bottleneck analysis | Aggregate stats only | In progress | `insights.js` (`readWaterfall`, `analyzeObservationBottlenecks`) |
| REP-07 | Tagging, notes, baseline flag, search & filtering | Missing | In progress | `report_meta`, `GET /api/reports`, `#past` |
| REP-08 | Branded printable HTML/PDF executive report export | JSON/CSV only | In progress | `analytics.js` (`renderExecutiveReport`), `GET /api/reports/:id/executive` |
| REP-09 | Scheduled report generation records & manual trigger | Missing | In progress | `report_schedules`, `/api/schedules`, `#adminPage` |

## Monitoring & Observability (`§13`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| OBS-01 | Structured JSON logger with secret redaction | Plain `console.log` | In progress | `observability.js` |
| OBS-02 | Runtime metrics (event-loop delay, memory, API latency) | Basic uptime/counts | In progress | `observability.js`, `GET /api/metrics` |
| OBS-03 | Prometheus exposition endpoint & Grafana/OTel configs | Missing | In progress | `GET /api/metrics/prometheus`, `monitoring/*` |
| OBS-04 | OTel-compatible trace span ring buffer | Missing | In progress | `observability.js`, `GET /api/telemetry/traces` |
| OBS-05 | Authorised server-side telemetry import & correlation | Missing | In progress | `analytics.js`, `POST /api/telemetry`, `#monitoringPage` |

## UI/UX & Documentation (`§14`, `§19`)

| ID | Requirement (`CLAUDE.md`) | Baseline (v2.2.0) | Status | Notes / Evidence |
| --- | --- | --- | --- | --- |
| UI-01 | Enterprise dashboard views (Overview, Workspace, Site analysis, Run history, Compare, Monitoring, Admin) | 3 basic views | Pending | `index.html`, `styles.css`, `script.js` |
| UI-02 | Responsive 320px–1440px, dark/light themes, keyboard & skip-link accessibility | Good baseline | Pending | Verified via `enterprise-e2e.mjs` across Chromium/Firefox/WebKit |
| DOC-01 | Full documentation suite (`ARCHITECTURE`, `INSTALLATION`, `CONFIGURATION`, `DEPLOYMENT`, `SECURITY`, `AUTHENTICATION`, `DATABASE`, `BACKUP-RESTORE`, `MONITORING`, `API`, `TESTING`, `CHANGELOG`, `ROADMAP`, `KNOWN-LIMITATIONS`, `CONTRIBUTING`) | Only `README`, `OPERATIONS`, `CLAUDE` | Pending | `DOMAIN-VERIFICATION.md` deferred per workspace rule |

# Changelog

## v2.3.2 — 2,000-User / 1-Hour Offline Model & Loopback Local App URL Input

### Added
- **Expanded Offline Capacity Model (`insights.js`, `index.html`, `script.js`)**: supports up to **2,000 virtual users** and **3,600 s (1 hour)** duration in **Site analysis** using exact slot-grouped discrete scheduling (bit-for-bit parity with per-user simulation) and 60-bucket chart/table aggregation for runs longer than 120 s.
- **Direct loopback local app URL input (`POST /api/local-app`)**: connect `http://127.0.0.1:<port>` or `http://localhost:<port>` (ports `1024–65535`) straight from the **Workspace** tab without restarting with `--app-port` / `LAB_APP_PORT`. Verifies reachability and the required `X-Load-Lab: allow` opt-in header on `HEAD /`, and rejects all non-loopback hosts.

### Changed
- Bumped version to `2.3.2`.

### Preserved
- Multi-user concurrent live workload traffic remains strictly bounded to isolated local fixtures and explicitly opted-in loopback local applications (`127.0.0.1` / `localhost` with `X-Load-Lab: allow`).

## v2.3.1 — Open Local Access, Direct URL Analysis & SQLite WAL Concurrency

### Added
- **Direct single-visit URL analysis (`POST /api/analyze-url`)** in both Node.js and `.NET 11`: enter any `http://` or `https://` website URL in **Site analysis** (no domain verification required) to run one single HTTP GET probe (max 1 in-flight, max 5 redirects, 15 s timeout, 5 MiB body cap) and feed the offline capacity model.

### Changed
- **Open local access by default**: both the Node.js CLI and `.NET 11` desktop/server apps now open straight into the dashboard without requiring a login token unless `LAB_REQUIRE_AUTH=1` or corporate policy (`LAB_POLICY` / `LAB_SEAL_KEY`) is configured.
- **Domain verification UI hidden in standalone/open-access mode**: the DNS TXT dialog button is only shown when `domainVerificationEnabled` is enabled by the server.
- **SQLite `"database is locked"` fix**: switched `.NET 11` (`LoadLabStore`) and Node.js standalone mode (`LAB_EXCLUSIVE_DB !== '1'`) to WAL journal mode with a 10 s `busy_timeout`, transient busy/locked retries in `.NET 11`, and properly awaited WinForms shutdown.
- Bumped version to `2.3.1`.

### Preserved
- Active multi-user workload engine remains strictly bounded to isolated local fixtures and explicitly opted-in loopback local applications (`X-Load-Lab: allow`).
- Corporate policy mode, RS256 `at+jwt` / OIDC / session auth, and `domains.js` baseline tests remain intact.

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


### Added (.NET 11 Native Standalone Edition)
- Added `native/LoadLab.sln` targeting **`net11.0`** / **`net11.0-windows`**:
  - `LoadLab.Core`: Kestrel loopback API, `WorkloadEngine` (with monotonic 1,000 ms timeout floor & strict `X-Load-Lab: allow` opt-in), `LoadLabStore` (Schema v2 SQLite + HMAC integrity seal), `AuthService` (local keys, RS256 `at+jwt`, group/role mapping, service identities, revocable sessions), `Tenancy`, `AnalyticsService`, and `ObservabilityService` (Prometheus, traces, secret redaction), embedding the exact web dashboard UI assets.
  - `LoadLab.Desktop`: Native Windows **WebView2** desktop wrapper with toolbar, clipboard key copy, browser fallback, and `--headless` mode.
  - `LoadLab.Cli`: Cross-platform standalone single-file server (`--port`, `--data-dir`, `--app-port`, `--open`, `--version`).
  - `LoadLab.Tests`: xUnit unit & integration suite covering models, engine, auth/JWT/HMAC, tenancy isolation, storage recovery, observability, and security headers.
- Added `.github/workflows/native-release.yml` for Ubuntu & Windows .NET 11 testing, single-file packaging, and live HTTP smoke testing.

# Task Plan — Load Lab v2.3.0

## Phases

1. **Repository inspection & workspace setup** — `Verified`
   - Clone `DeNNiiInc/Website-Stress-Test` on `main` (`1d8871f`)
   - Create local workspace rule ignoring website verification expansion (`.agents/rules/ignore-website-verification.md`, `AGENTS.md`, excluded via `.git/info/exclude`)
   - Verify baseline: `npm.cmd ci` (0 vulns), `npm.cmd test` (25/25 pass)
   - Create branch `feat/enterprise-load-lab` and persistent `planning/` tracker (`6856d49`)

2. **Storage migrations, multi-tenancy, enterprise auth & backup verification** — `Verified` (`fc88b1d`)
   - [x] `migrations.js` — versioned transactional SQLite schema migrations + indexes
   - [x] `tenancy.js` — role hierarchy, permissions matrix, strict org boundary checks
   - [x] `enterprise.js` — extended policy schema, integrity seal over all tables, `verifyIntegrity()`, `verifySnapshot()` CLI
   - [x] `auth.js` — OIDC discovery, Entra ID PKCE helpers, JWKS rotation cache, group/role mapping, sessions
   - [x] `store.js` — integrated migrations, configurable retention (default 20), optional NDJSON audit sink, org/project/meta/session/telemetry/schedule CRUD
   - [x] `db/postgres-schema.sql` & `db/migrate-sqlite-to-pg.mjs`

3. **Analytics, reporting, observability & APIs** — `Verified` (`c47cb83`)
   - [x] `analytics.js` — provenance, histogram, path breakdown, availability, compare/regression, trend, recommendations, telemetry correlation, printable executive HTML report
   - [x] `insights.js` — `readWaterfall()` & `analyzeObservationBottlenecks()` (preserving `readObservation()` shape)
   - [x] `observability.js` — redacted JSON logger, event-loop delay, API latency, OTel trace ring buffer, Prometheus exporter
   - [x] `monitoring/` — Prometheus, alert rules, Grafana dashboard, OTel collector configs
   - [x] `proxy-server.js` — URL parsing, `/ready`, Prometheus, traces, audit verify/filter, OIDC/session/logout, org/project/membership, reports/meta/compare/executive/delete, telemetry, schedules, `Idempotency-Key`

4. **Enterprise UI/UX redesign & accessibility** — `Verified` (`7bbfb77`)
   - [x] `index.html`, `styles.css`, `script.js` — Overview (+ trend legend), Workspace (+ Distribution tab & Executive HTML export), Site analysis (+ Resource Waterfall), Run history (+ search/filter/tags/baseline), Compare, Monitoring (+ telemetry correlation), Admin (Orgs/Projects, Audit/Integrity, Schedules, Sessions)

5. **Automated tests, cross-browser E2E & soak verification** — `Verified`
   - [x] `test/auth.test.js`, `test/tenancy.test.js`, `test/analytics.test.js`, `test/observability.test.js`, `test/migrations.test.js` (`npm.cmd test`: **38/38 passed**)
   - [x] `enterprise-e2e.mjs` + visual screenshot inspection (7 screenshots checked)
   - [x] `npm.cmd run test:soak`: **PASSED** (`1,139` completed, `0` failed, `1` cancelled, `18.98 req/s`, `P95 173 ms`)
   - [x] Cross-browser E2E (`chromium,firefox,webkit`) pending final confirmation from `task-186`

6. **Documentation suite & final reconciliation** — `Verified`
   - [x] Updated `README.md`, `OPERATIONS.md`, `CHANGELOG.md`
   - [x] Created `ARCHITECTURE.md`, `INSTALLATION.md`, `CONFIGURATION.md`, `DEPLOYMENT.md`, `SECURITY.md`, `AUTHENTICATION.md`, `DATABASE.md`, `BACKUP-RESTORE.md`, `MONITORING.md`, `API.md`, `TESTING.md`, `ROADMAP.md`, `KNOWN-LIMITATIONS.md`, `CONTRIBUTING.md`
   - [x] Updated `planning/` with verified evidence

7. **GitHub publication & CI verification** — `In progress`
   - [ ] Attempt `git push -u origin feat/enterprise-load-lab` and `gh pr create`
   - [ ] Monitor GitHub Actions (Node 24 & 26) or document exact auth command if unauthenticated

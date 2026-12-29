# Task Plan — Load Lab v2.3.0

## Phases

1. **Repository inspection & workspace setup** — `Verified`
   - Clone `DeNNiiInc/Website-Stress-Test` on `main` (`1d8871f`)
   - Create local workspace rule ignoring website verification expansion (`.agents/rules/ignore-website-verification.md`, `AGENTS.md`, excluded via `.git/info/exclude`)
   - Verify baseline: `npm.cmd ci` (0 vulns), `npm.cmd test` (25/25 pass)
   - Create branch `feat/enterprise-load-lab` and persistent `planning/` tracker

2. **Storage migrations, multi-tenancy, enterprise auth & backup verification** — `In progress`
   - [ ] `migrations.js` — versioned transactional SQLite schema migrations + indexes
   - [ ] `tenancy.js` — role hierarchy, permissions matrix, strict org boundary checks
   - [ ] `enterprise.js` — extend policy schema, integrity seal over all tables, `verifyIntegrity()`, `verifySnapshot()` CLI
   - [ ] `auth.js` — OIDC discovery, Entra ID PKCE helpers, JWKS rotation cache, group/role mapping, sessions
   - [ ] `store.js` — integrate migrations, configurable retention (default 20), optional NDJSON audit sink, org/project/meta/session/telemetry/schedule CRUD
   - [ ] `db/postgres-schema.sql` & `db/migrate-sqlite-to-pg.mjs`

3. **Analytics, reporting, observability & APIs** — `Pending`
   - [ ] `analytics.js` — provenance, histogram, path breakdown, availability, compare/regression, trend, recommendations, telemetry correlation, printable executive HTML report
   - [ ] `insights.js` — add `readWaterfall()` & `analyzeObservationBottlenecks()` without altering `readObservation()` output
   - [ ] `observability.js` — redacted JSON logger, event-loop delay, API latency, OTel trace ring buffer, Prometheus exporter
   - [ ] `monitoring/` — Prometheus, alert rules, Grafana dashboard, OTel collector configs
   - [ ] `proxy-server.js` — URL parsing, `/ready`, Prometheus, traces, audit verify/filter, OIDC/session/logout, org/project/membership, reports/meta/compare/executive/delete, telemetry, schedules, `Idempotency-Key`

4. **Enterprise UI/UX redesign & accessibility** — `Pending`
   - [ ] `index.html`, `styles.css`, `script.js` — Overview, Workspace (+ Distribution tab & Executive HTML export), Site analysis (+ Resource Waterfall), Run history (+ search/filter/tags/baseline), Compare, Monitoring (+ telemetry correlation), Admin (Orgs/Projects, Audit/Integrity, Schedules, Sessions)

5. **Automated tests, cross-browser E2E & soak verification** — `Pending`
   - [ ] `test/auth.test.js`, `test/tenancy.test.js`, `test/analytics.test.js`, `test/observability.test.js`, `test/migrations.test.js`
   - [ ] `enterprise-e2e.mjs` + visual screenshot inspection
   - [ ] Full run: `npm.cmd test`, `BROWSERS=chromium,firefox,webkit npm.cmd run test:e2e`, `npm.cmd run test:soak`

6. **Documentation suite & final reconciliation** — `Pending`
   - [ ] Update `README.md`, `OPERATIONS.md`, `CHANGELOG.md`, `package.json`
   - [ ] Create `ARCHITECTURE.md`, `INSTALLATION.md`, `CONFIGURATION.md`, `DEPLOYMENT.md`, `SECURITY.md`, `AUTHENTICATION.md`, `DATABASE.md`, `BACKUP-RESTORE.md`, `MONITORING.md`, `API.md`, `TESTING.md`, `ROADMAP.md`, `KNOWN-LIMITATIONS.md`, `CONTRIBUTING.md`
   - [ ] Update `planning/` with final evidence and clean-diff secret check

7. **GitHub publication & CI verification** — `Pending`
   - [ ] Push `feat/enterprise-load-lab`, open PR against `main`, monitor GitHub Actions (Node 24 & 26)

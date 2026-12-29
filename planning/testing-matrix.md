# Testing Matrix — Load Lab v2.3.0

| Layer | Suite | Coverage |
| --- | --- | --- |
| Unit / Domain (preserved) | `test/domains.test.js` | Exact hostname, TXT proof, revocation race, capacity reclaim, failed recheck |
| Unit / Engine (preserved) | `test/engine.test.js` | Closed schema, deterministic users, nearest-rank metrics, pause/resume/stop |
| Integration / Enterprise (preserved) | `test/enterprise.test.js` | RS256 JWT, offline revocation, HMAC seal, encrypted backup/restore, supervisor recovery |
| Unit / Insights (preserved) | `test/insights.test.js` | HAR privacy stripping, offline visit estimator, iframe/redirect rejection |
| Integration / Managed (preserved) | `test/managed.test.js` | Roles fail-closed, restart persistence, writer exclusivity, emergency stop |
| Integration / Web (preserved) | `test/web.test.js` | Static allowlist, CSP/origin/body limits, start races, local app opt-in, redirects, shutdown |
| Unit & Integration / Auth | `test/auth.test.js` | OIDC discovery fixture, PKCE, Entra `tid` + `groups` role mapping, JWKS rotation, sessions, logout, service identity |
| Integration / Tenancy | `test/tenancy.test.js` | Multi-org/project CRUD, 5-role permissions matrix, cross-org isolation (403) on every route |
| Unit / Analytics | `test/analytics.test.js` | Provenance, histogram, path breakdown, compare/regression, trends, recommendations, waterfall privacy, telemetry correlation, executive HTML |
| Integration / Observability | `test/observability.test.js` | `/health`, `/ready`, `/api/metrics`, Prometheus text, traces, secret redaction, `/api/audit/verify`, NDJSON sink, `Idempotency-Key` |
| Integration / Migrations | `test/migrations.test.js` | v2.2.0-to-v2.3.0 in-place upgrade, `enterprise.js verify`, configurable retention, audited deletion, SQLite-to-PG export |
| E2E / Baseline (preserved) | `e2e.mjs` | All workload scenarios, pause/resume/stop, sparse P95 chart, JSON/CSV export, dark mode, offline reconnect |
| E2E / Managed (preserved) | `managed.mjs` | Sign-in, viewer restrictions, synthetic example.com capture, 4 models, mobile, operator audit |
| E2E / Registry (preserved) | `registry.mjs` | Enterprise token, loopback DNS TXT fixture, mobile layout, revoke, audit |
| E2E / Enterprise | `enterprise-e2e.mjs` | Overview, Distribution histogram, Executive HTML export, Site waterfall, Run history search/tag/baseline, Compare, Monitoring + telemetry import, Admin tabs, responsive 320–1440px, dark/light, zero external requests |
| Soak | `soak.mjs` | 60-second max-concurrency local fixture run, reconciliation, zero failures |
| CI | `.github/workflows/checks.yml` | Node 24 & 26 matrix: unit/integration, Chromium/Firefox/WebKit E2E, Node 24 soak |

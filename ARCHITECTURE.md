# Architecture — Load Lab v2.3.0

Load Lab is a zero-framework Node.js 24+ ESM service with a single runtime dependency (`jose`). All UI assets are served same-origin with zero CDN dependencies.

```mermaid
flowchart TB
  Browser["Dashboard UI (index.html, styles.css, script.js, model.js, insights.js, analytics.js)"]
  Server["HTTP API & Static Allowlist (proxy-server.js)"]
  Auth["Auth & OIDC/Entra (auth.js, enterprise.js)"]
  Tenancy["Multi-Tenancy & RBAC (tenancy.js)"]
  Obs["Observability (observability.js)"]
  Store["SQLite Persistence + Migrations + HMAC Seal (store.js, migrations.js)"]
  Engine["Loopback Workload Engine (engine.js)"]
  Domains["Preserved DNS TXT Registry (domains.js)"]
  Sup["Process Supervisor (supervisor.js)"]
  PG["PostgreSQL Migration Kit (db/)"]

  Browser --> Server
  Sup -->|"IPC heartbeat / restart"| Server
  Server --> Auth
  Server --> Tenancy
  Server --> Obs
  Server --> Store
  Server --> Engine
  Server --> Domains
  Store -.->|"db/migrate-sqlite-to-pg.mjs"| PG
```

## Module Map

| File | Responsibility |
| --- | --- |
| `proxy-server.js` | Loopback HTTP server, security headers, URL parsing, CSRF/Origin checks, API routing, `Idempotency-Key` cache |
| `engine.js` | Isolated local HTTP fixture server and strictly bounded workload dispatcher (`X-Load-Lab: allow` opt-in) |
| `model.js` | Closed-schema config validation, deterministic traffic curves, nearest-rank summary calculations |
| `analytics.js` | Isomorphic reporting module (provenance, histograms, path breakdowns, comparisons, trends, recommendations, telemetry correlation, executive HTML report) |
| `insights.js` | Offline HAR/JSON capture parser, sanitized resource waterfall, bottleneck analysis, discrete visit estimator |
| `migrations.js` | Transactional versioned SQLite migration runner (`schema_migrations`) |
| `store.js` | Exclusive SQLite writer, configurable retention, optional NDJSON audit sink, full CRUD |
| `tenancy.js` | Role hierarchy (`viewer`, `reviewer`, `operator`, `project_admin`, `org_admin`), permission predicates, strict `orgId` guards |
| `auth.js` | OIDC discovery client, Microsoft Entra ID URL builder, PKCE S256 helpers, JWKS rotation cache, group/role mapping, session token generation |
| `enterprise.js` | Policy loading, RS256 `at+jwt` verification, service identities, HMAC-SHA256 integrity seal, JWE backup/restore/verify CLI |
| `observability.js` | Secret-redacting JSON logger, event-loop delay monitor, API latency reservoir, trace span buffer, Prometheus exposition text |
| `domains.js` | Preserved v2.2.0 DNS TXT ownership registry |
| `supervisor.js` | Single-host child process supervisor with IPC heartbeat and exponential backoff |
| `index.html`, `styles.css`, `script.js` | Responsive enterprise SaaS dashboard (light/dark, 320px–1440px, WCAG AA focus/contrast) |

## Trust Boundaries

1. **Dashboard Listener**: Bound exclusively to `127.0.0.1` with exact `Host`, `Origin`, `sec-fetch-site`, and `X-Load-Lab: dashboard` checks.
2. **Workload Dispatcher**: Connects solely to the in-process loopback fixture or an explicitly opted-in `LAB_APP_PORT` on `127.0.0.1` returning `X-Load-Lab: allow`.
3. **Offline Site Analysis**: Processes HAR/JSON files strictly in browser memory; URLs, paths, queries, headers, cookies, and bodies are stripped.
4. **Tenant Isolation**: Every report, project, membership, schedule, telemetry record, and session is scoped by `orgId`; cross-org requests return `403` and emit `denied.cross_org` audit events.

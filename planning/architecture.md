# Target Architecture — Load Lab v2.3.0

```mermaid
flowchart TB
  UI["Browser Dashboard (index.html, styles.css, script.js, analytics.js, insights.js, model.js)"]
  SRV["Loopback HTTP Server (proxy-server.js :3000)"]
  AUTH["Identity & Sessions (auth.js, enterprise.js, jose)"]
  TEN["Multi-Tenancy & RBAC (tenancy.js)"]
  OBS["Observability (observability.js: JSON logs, metrics, Prometheus, OTel spans)"]
  STORE["SQLite Persistence (store.js, migrations.js, HMAC integrity seal)"]
  ENG["Bounded Local Workload Engine (engine.js: fixtures + opted-in loopback app)"]
  DOM["Preserved v2.2.0 DNS Registry (domains.js)"]
  SUP["Process Supervisor (supervisor.js)"]
  PG["PostgreSQL Migration Kit (db/postgres-schema.sql, migrate-sqlite-to-pg.mjs)"]

  UI -->|"Bearer token / Origin + X-Load-Lab"| SRV
  SUP -->|"IPC heartbeat & restart"| SRV
  SRV --> AUTH
  SRV --> TEN
  SRV --> OBS
  SRV --> STORE
  SRV --> ENG
  SRV --> DOM
  STORE -.->|"Offline export / upgrade"| PG
```

## Module Responsibilities
- `proxy-server.js`: Loopback-only HTTP API, static asset allowlist, security headers, `Idempotency-Key` deduplication, health/readiness probes.
- `migrations.js`: Transactional versioned schema migrations (`schema_migrations` table) upgrading v2.2.0 databases cleanly in place.
- `tenancy.js`: Role hierarchy (`viewer`, `reviewer`, `operator`, `project_admin`, `org_admin`), permission checks, and strict `orgId` boundary guards.
- `auth.js`: OIDC discovery client, Microsoft Entra ID PKCE helpers, JWKS rotation cache, claim-to-role resolution, revocable server-side sessions.
- `enterprise.js`: Policy loading, RS256 JWT verification, service identities, HMAC-SHA256 workspace seal, JWE encrypted backup/restore/verify CLI.
- `store.js`: Exclusive SQLite writer, configurable retention, optional NDJSON audit sink, transactional org/project/meta/session/telemetry/schedule persistence.
- `analytics.js`: Isomorphic pure analytics engine (provenance, histograms, path breakdowns, availability, baseline comparison & regression detection, trends, recommendations, telemetry correlation, printable executive HTML report).
- `insights.js`: Privacy-preserving offline HAR/JSON capture analysis, sanitized resource waterfall, bottleneck detection.
- `observability.js`: Secret-redacting JSON logger, event-loop delay monitor, API latency reservoir, OTel-compatible span buffer, Prometheus exporter.
- `engine.js`: Unchanged safety boundary — isolated loopback fixtures and explicitly opted-in local HTTP app only.

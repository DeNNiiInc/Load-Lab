# Load Lab · Website Stress Test (v2.3.1)

Enterprise-grade performance analysis, baseline comparison, observability, and bounded local workload testing — zero external CDN dependencies, pure Node.js 24+ ESM.

![Load Lab report with latency, request counts and pass criteria](screenshots/hero.png)

## Quick Start

Requires **Node.js 24 or later**.

```bash
npm ci
npm start
```

Open the loopback address printed in the terminal (default `http://127.0.0.1:3000/`). Local and standalone runs open straight into the workspace without a login token or domain verification prompt. Set `LAB_REQUIRE_AUTH=1` to require local access keys from `accounts.json`, or configure `LAB_POLICY` / `LAB_SEAL_KEY` for corporate RS256/OIDC mode. Never commit or share access keys.

For crash-supervised single-host execution:

```bash
npm run start:managed
```

## Key Capabilities (v2.3.1)

- **Bounded Local Workload Engine**: Steady, ramp, burst, and deterministic random patterns against built-in local fixtures or an explicitly opted-in loopback HTTP app (`LAB_APP_PORT` + `X-Load-Lab: allow`). Strict 1–12 virtual users, 2–60 s duration, 20 starts/s dispatcher ceiling, separate cancellation accounting.
- **Enterprise Analytics & Reporting**:
  - Provenance labeling (`synthetic_fixture`, `opted_in_local_app`, `imported_browser_capture`, `offline_mathematical_estimate`).
  - Latency distribution histogram, per-endpoint breakdown, availability summary, and actionable recommendations.
  - Release-to-release **Baseline Comparison** & automated regression detection (`Improved` / `Stable` / `Warning` / `Regression`).
  - Historical **P50 / P95 / P99 trend chart** on the Executive Overview dashboard.
  - Branded, self-contained **Executive HTML Report** (print-to-PDF ready, zero external requests), plus full JSON and CSV exports.
  - Searchable/filterable Run History with release tags, notes, baseline markers, configurable retention, and audited deletion.
  - Scheduled report metadata management.
- **Offline Site Analysis & Resource Waterfall**:
  - Privacy-preserving browser HAR / observation JSON parser (`examples/example.com-observation.json` synthetic sample included).
  - Strips URLs, paths, query strings, headers, cookies, and request bodies.
  - Displays sanitized relative resource timing waterfall and TTFB/tail bottleneck insights.
- **Enterprise Identity, Sessions & Multi-Tenancy**:
  - Local access keys, corporate RS256 `at+jwt` tokens, service identities (`svc:<id>:<secret>`), and revocable server-side sessions (`session:<hex>`).
  - OIDC discovery client with PKCE (`S256`), Microsoft Entra ID tenant & group/role mapping helpers, JWKS rotation cache.
  - Organisation, project, workspace, SLO, and membership management with 5 roles (`viewer`, `reviewer`, `operator`, `project_admin`, `org_admin`) and strict cross-organisation isolation (`403` + audit event).
- **Database, Backups & Migration**:
  - Versioned transactional SQLite migrations (`schema_migrations` v2) upgrading v2.2.0 databases seamlessly.
  - Keyed HMAC-SHA256 workspace integrity seal over audit, reports, domains, and enterprise tables.
  - Encrypted AES-256-GCM JWE backup, restore, and archive verification CLI (`node enterprise.js verify`).
  - PostgreSQL target schema (`db/postgres-schema.sql`) and SQLite-to-PostgreSQL migration exporter (`db/migrate-sqlite-to-pg.mjs`).
- **Monitoring & Observability**:
  - `GET /health` and `GET /ready` probes.
  - `GET /api/metrics` (runtime memory, event-loop delay, API latency, denied credentials, storage health) and `GET /api/metrics/prometheus`.
  - OTel-compatible trace span ring buffer (`GET /api/telemetry/traces`) and secret-redacting structured JSON logs.
  - Ready-to-use configs in `monitoring/` (Prometheus, alert rules, Grafana dashboard, OTel collector).
  - Authorised server-side telemetry import (JSON/CSV) correlated against test runs.
- **Preserved v2.2.0 Domain Verification**: Existing DNS TXT verification registry (`domains.js`) remains intact for historical site-analysis evidence. It does not permit public workload generation.

## Documentation

| Document | Purpose |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | System architecture, module map, and data flows |
| [INSTALLATION.md](INSTALLATION.md) | Clean install, Node 24+, Playwright setup |
| [CONFIGURATION.md](CONFIGURATION.md) | Environment variables and corporate policy schema |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Single-host supervision, reverse-proxy warnings, HA target |
| [OPERATIONS.md](OPERATIONS.md) | Day-2 managed operation and runbooks |
| [SECURITY.md](SECURITY.md) | Threat model, workload boundary, CSP, redaction |
| [AUTHENTICATION.md](AUTHENTICATION.md) | Local keys, RS256 JWT, OIDC/Entra ID, sessions, service IDs |
| [DATABASE.md](DATABASE.md) | SQLite schema, migrations, PostgreSQL target & upgrade |
| [BACKUP-RESTORE.md](BACKUP-RESTORE.md) | Encrypted JWE snapshots, verification, recovery drill |
| [MONITORING.md](MONITORING.md) | Health/ready, Prometheus, Grafana, OTel, telemetry import |
| [API.md](API.md) | Complete REST API reference |
| [TESTING.md](TESTING.md) | Unit, integration, cross-browser E2E, soak, and CI |
| [CHANGELOG.md](CHANGELOG.md) | Release history from v2.0 to v2.3.0 |
| [ROADMAP.md](ROADMAP.md) | Planned future milestones |
| [KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md) | Explicit boundary of implemented vs production-qualified |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development workflow, coding standards, licensing note |

## Verification Commands

```bash
npm test
npm run test:e2e
npm run test:soak
```

For all three browsers on POSIX: `BROWSERS=chromium,firefox,webkit npm run test:e2e`.
On PowerShell: `$env:BROWSERS="chromium,firefox,webkit"; npm.cmd run test:e2e`.

## Safety Boundary

Load Lab listens strictly on `127.0.0.1`. Its workload engine **never** sends traffic to public or third-party websites — only to its built-in isolated loopback fixtures or an explicitly opted-in local HTTP application returning `X-Load-Lab: allow`. Do not expose Load Lab through a public tunnel or shared reverse proxy.


## Native .NET 11 Standalone Edition (`native/`)

Alongside the Node.js web deployment, Load Lab ships a **self-contained single-file .NET 11** desktop & server edition built from the exact same dashboard UI assets (`<EmbeddedResource>` links in `native/LoadLab.Core`):

- **`LoadLab-win-x64.exe`** (`native/LoadLab.Desktop`): Native Windows desktop app with embedded **WebView2** (plus automatic system-browser fallback), toolbar (`Copy Operator Key`, `Open in Browser`, `Data Folder`, `Reload`, `Exit`), and `--headless` mode.
- **`LoadLab-Server-win-x64.exe` / `load-lab-linux-x64`** (`native/LoadLab.Cli`): Cross-platform standalone single-file loopback server (`--port`, `--data-dir`, `--app-port`, `--open`, `--version`).

Run `dotnet test native/LoadLab.Tests/LoadLab.Tests.csproj -c Release` to verify, or download prebuilt standalone executables from [GitHub Releases](https://github.com/DeNNiiInc/Load-Lab/releases).

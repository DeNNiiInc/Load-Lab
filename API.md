# REST API Reference — Load Lab v2.3.0

All `/api/*` endpoints require `Authorization: Bearer <credential>`. All mutating requests (`POST`, `PUT`, `DELETE`) require `Origin: http://127.0.0.1:<port>` and `X-Load-Lab: dashboard`.

## Health & Auth

| Method | Path | Role | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | Public (loopback) | Liveness check (`200` / `503`) |
| `GET` | `/ready` | Public (loopback) | Readiness check with schema version |
| `GET` | `/auth/oidc/login` | Public (loopback) | Initiate PKCE S256 OIDC login (`501` if unconfigured) |
| `GET` | `/auth/oidc/callback` | Public (loopback) | Exchange code & issue revocable `session:` token |
| `POST` | `/api/auth/logout` | Any | Revoke active session and audit logout |
| `GET` | `/api/auth/sessions` | Operator+ | List org-scoped enterprise sessions |
| `POST` | `/api/auth/sessions/:id/revoke` | Operator+ | Revoke an enterprise session |
| `GET` | `/api/status` | Any | Active run snapshot, identity, storage health, version |

## Workloads & Reports

| Method | Path | Role | Description |
| --- | --- | --- | --- |
| `POST` | `/api/runs` | Operator+ | Start local bounded workload (optional `Idempotency-Key`, max 2048 B body) |
| `POST` | `/api/runs/:id/(pause\|resume\|stop)` | Operator+ | Control active run (`stop` wins even on degraded storage) |
| `GET` | `/api/history` | Any | Retained raw report array |
| `GET` | `/api/reports` | Any | Org-scoped reports + metadata (`?q=&tag=&projectId=&target=&pass=`) |
| `GET` | `/api/reports/compare` | Any | Compare `?baseline=<id>&candidate=<id>` with regression verdict |
| `GET` | `/api/reports/:id/executive` | Any | Printable HTML/PDF executive report (org-branded) |
| `POST` | `/api/reports/:id/meta` | Reviewer+ | Update `releaseTag`, `tags`, `notes`, `isBaseline`, `projectId` |
| `DELETE` | `/api/reports/:id` | Operator+ | Audited report deletion |

## Organisations, Projects & Memberships

| Method | Path | Role | Description |
| --- | --- | --- | --- |
| `GET` | `/api/orgs` | Any | Current user's organisation |
| `POST` | `/api/orgs` | Operator/Admin | Create organisation |
| `PUT` | `/api/orgs/:id` | Operator/Admin | Update name, retention, or report branding (org-scoped) |
| `GET` | `/api/projects` | Any | List org projects (`403` on cross-org `?orgId=`) |
| `POST` | `/api/projects` | Operator/Admin | Create project & SLO targets |
| `PUT` | `/api/projects/:id` | Operator/Admin | Update project & SLO targets |
| `GET` | `/api/memberships` | Admin/Operator | List org memberships |
| `POST` | `/api/memberships` | Admin/Operator | Add actor membership |
| `DELETE` | `/api/memberships/:id` | Admin/Operator | Remove membership |

## Observability, Telemetry, Audit & Schedules

| Method | Path | Role | Description |
| --- | --- | --- | --- |
| `GET` | `/api/metrics` | Operator+ | JSON runtime, HTTP, storage, and count metrics |
| `GET` | `/api/metrics/prometheus` | Operator+ | Prometheus `0.0.4` text exposition |
| `GET` | `/api/telemetry/traces` | Operator+ | Recent OTel-compatible spans (`?limit=`) |
| `GET` | `/api/telemetry` | Any | List imported server telemetry (`?runId=`) |
| `POST` | `/api/telemetry` | Operator+ | Import & correlate JSON/CSV server telemetry (max 256 KiB) |
| `GET` | `/api/audit` | Operator+ | Filterable audit log (`?actor=&action=&since=&limit=`) |
| `GET` | `/api/audit/verify` | Operator+ | Verify HMAC workspace seal / DB status |
| `GET` | `/api/schedules` | Any | List report schedules |
| `POST` | `/api/schedules` | Operator+ | Create report schedule |
| `POST` | `/api/schedules/:id/run` | Operator+ | Record manual schedule trigger |
| `DELETE` | `/api/schedules/:id` | Operator+ | Delete report schedule |
| `GET` | `/api/domains` | Any | Preserved v2.2.0 domain registry records |
| `POST` | `/api/domains` | Operator+ | Preserved v2.2.0 DNS challenge actions |

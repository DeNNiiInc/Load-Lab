# Known Limitations & Production Readiness Assessment

This document distinguishes clearly between **implemented**, **tested**, and **production-qualified** capabilities.

## Capability Matrix

| Capability | Implemented | Tested (Automated) | Production-Qualified |
| --- | :---: | :---: | :---: |
| Bounded local workload engine & cancellation accounting | Yes | Yes (unit, E2E, soak) | Single-host local use |
| Offline HAR analysis, resource waterfall & estimates | Yes | Yes (unit, E2E) | Browser-side offline use |
| Executive reports (HTML/JSON/CSV), histograms & comparisons | Yes | Yes (unit, E2E) | Single-host use |
| SQLite migrations (v2.2.0 → v2.3.0) & HMAC integrity seal | Yes | Yes (unit, integration) | Single-host use |
| Encrypted JWE backup, restore & verify CLI | Yes | Yes (integration) | Single-host use |
| Multi-org/project tenancy & cross-org isolation | Yes | Yes (integration) | Requires host/OS separation per tenant for high-sensitivity workloads |
| OIDC discovery, PKCE, Entra ID claims, JWKS rotation, sessions | Yes | Yes (fixture-based) | **Not yet tested against a live corporate IdP** |
| Prometheus exporter, traces, redacted logs, telemetry correlation | Yes | Yes (unit, E2E) | Requires external Prometheus/Grafana/SIEM stack |
| PostgreSQL migration kit (`db/`) | Yes | Yes (SQL export tested) | **No live PostgreSQL runtime adapter yet** |
| Multi-host HA / automatic failover | No | No | Infrastructure responsibility |
| Live public-domain stress testing | No | No | Deferred (separate safety/authorisation assessment required) |
| Domain verification workflow expansions (`CLAUDE.md §9`) | No | Baseline v2.2.0 preserved | Deferred per workspace rule |

## Specific Remaining Limitations

1. **Single-host SQLite runtime**: `store.js` enforces an exclusive SQLite lock on one host. Multi-host clustering requires adding a live PostgreSQL storage adapter using `db/postgres-schema.sql`.
2. **Offline estimates vs real capacity**: Site analysis models constant page load time and cannot predict server contention, queueing, or production throughput.
3. **Physical device & assistive tech testing**: Automated Playwright tests cover desktop (`1440×960`, `1280×840`) and mobile viewports (`360×740`, `320×680`) in Chromium, Firefox, and WebKit, but physical phones and screen readers (NVDA/JAWS/VoiceOver) were not manually tested.
4. **Live IdP & SIEM integration**: OIDC/Entra flows were validated using controlled loopback mocks and generated RS256 keys. Validate against your live identity provider and external immutable SIEM before production deployment.
5. **Licensing metadata reconciliation**: The repository root [LICENSE](LICENSE) contains **GNU GPLv3**, while `package.json` is marked `"private": true` with no `"license"` field. Reconcile licensing terms legally before any external redistribution.
6. **Scheduled report execution**: `report_schedules` stores schedule metadata and supports manual trigger recording; automated background cron execution and email/webhook delivery are future work.

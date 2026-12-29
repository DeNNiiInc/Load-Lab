# Testing & Verification Guide

## Suites

| Command | Scope |
| --- | --- |
| `npm test` | 11 Node test files (38 tests): engine, model, web, managed, domains, enterprise, auth/OIDC, tenancy isolation, analytics/waterfall, observability/Prometheus, migrations/backup verify |
| `npm run test:e2e` | `e2e.mjs`, `managed.mjs`, `registry.mjs`, and `enterprise-e2e.mjs` in Chromium |
| `BROWSERS=chromium,firefox,webkit npm run test:e2e` | Full cross-browser E2E matrix (all 3 engines) |
| `npm run test:soak` | 60-second max-concurrency local fixture run validating sample reconciliation and zero failures |

## PowerShell Cross-Browser Command

```powershell
$env:BROWSERS = "chromium,firefox,webkit"
npm.cmd run test:e2e
```

## Test Evidence & Artifacts

Playwright writes screenshots and JSON reports to `test-results/` (git-ignored):
- `test-results/` — Baseline workspace & workload scenarios
- `test-results/managed/` — Managed roles & synthetic site analysis
- `test-results/registry/` — Preserved DNS TXT fixture & corporate JWT
- `test-results/enterprise/` — Overview, distribution histogram, compare, site waterfall, monitoring, admin audit, mobile dark mode (360px & 320px)

## Continuous Integration

`.github/workflows/checks.yml` runs on every push and pull request across Node 24 and Node 26:
1. `npm ci --ignore-scripts`
2. `npm test`
3. Playwright browser install (`chromium firefox webkit`)
4. `npm run test:e2e` with `BROWSERS=chromium,firefox,webkit`
5. `npm run test:soak` (Node 24 job)

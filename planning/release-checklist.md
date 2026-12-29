# Release Checklist — Load Lab v2.3.0 (`CLAUDE.md §22`)

Status legend: `Pending` · `Verified` · `Deferred`

| Criterion | Status | Evidence / Notes |
| --- | --- | --- |
| Installs cleanly from checkout (`npm ci`) | Verified | 3 packages, 0 vulnerabilities |
| All implemented functionality works end to end | Verified | All 4 Playwright suites + 38 Node tests |
| Existing v2.2.0 functionality has not regressed | Verified | All 25 baseline tests + `e2e.mjs`, `managed.mjs`, `registry.mjs` pass |
| Automated unit/integration tests pass | Verified | **38/38 passed** in 5.19s (11 test files) |
| Cross-browser Playwright tests pass (Chromium/Firefox/WebKit) | Verified | `e2e.mjs`, `managed.mjs`, `registry.mjs`, `enterprise-e2e.mjs` all passed on Chromium, Firefox & WebKit |
| 60-second soak test passes | Verified | `1,139` completed, `0` failed, `1` cancelled, `18.98 req/s`, `P95 173 ms` |
| GitHub Actions passes (Node 24 & 26) | Pending | Milestone 7 |
| Authentication, OIDC/Entra compatibility & permissions work | Verified | `test/auth.test.js`, `test/tenancy.test.js` (fixture-based) |
| Organisation data remains strictly isolated | Verified | `test/tenancy.test.js` (403 + `denied.cross_org` audit) |
| Domain verification expansion (`CLAUDE.md §9`) | Deferred | Deferred per workspace rule; v2.2.0 `domains.js` preserved |
| Live public-domain stress testing (`CLAUDE.md §3`) | Deferred | Requires separate safety/authorisation assessment |
| Reports contain accurate measurements & clear provenance | Verified | `test/analytics.test.js`, `enterprise-e2e.mjs` |
| Encrypted backup verification & restore demonstrated | Verified | `test/migrations.test.js` (`verifySnapshot` + v2.2.0 upgrade) |
| Recovery procedures tested (interruption, supervisor, degraded storage) | Verified | `test/enterprise.test.js`, `test/managed.test.js` |
| Monitoring & operational documentation exist | Verified | `monitoring/*`, `MONITORING.md`, `OPERATIONS.md` |
| Responsive (320px–1440px), dark/light & accessible | Verified | `enterprise-e2e.mjs` + 7 visually inspected screenshots |
| No credentials committed | Pending | Final diff audit in Step 3 |
| Published to GitHub PR & CI verified | Pending | Milestone 7 |
| Remaining limitations explicitly documented | Verified | `KNOWN-LIMITATIONS.md` |

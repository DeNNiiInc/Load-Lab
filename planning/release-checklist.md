# Release Checklist — Load Lab v2.3.0 (`CLAUDE.md §22`)

Status legend: `Pending` · `Verified` · `Deferred`

| Criterion | Status | Evidence / Notes |
| --- | --- | --- |
| Installs cleanly from checkout (`npm ci`) | Pending | Will verify in Milestone 5 |
| All implemented functionality works end to end | Pending | Will verify in Milestone 5 |
| Existing v2.2.0 functionality has not regressed | Pending | 25/25 baseline passed; full regression in Milestone 5 |
| Automated unit/integration tests pass | Pending | Milestone 5 |
| Cross-browser Playwright tests pass (Chromium/Firefox/WebKit) | Pending | Milestone 5 |
| GitHub Actions passes (Node 24 & 26) | Pending | Milestone 7 |
| Authentication, OIDC/Entra compatibility & permissions work | Pending | `test/auth.test.js`, `test/tenancy.test.js` |
| Organisation data remains strictly isolated | Pending | `test/tenancy.test.js` |
| Domain verification expansion (`CLAUDE.md §9`) | Deferred | Deferred per workspace rule; v2.2.0 `domains.js` preserved |
| Live public-domain stress testing (`CLAUDE.md §3`) | Deferred | Requires separate safety/authorisation assessment |
| Reports contain accurate measurements & clear provenance | Pending | `test/analytics.test.js`, `enterprise-e2e.mjs` |
| Encrypted backup verification & restore demonstrated | Pending | `test/migrations.test.js` |
| Recovery procedures tested (interruption, supervisor, degraded storage) | Pending | `test/enterprise.test.js`, `test/managed.test.js` |
| Monitoring & operational documentation exist | Pending | `monitoring/*`, `MONITORING.md`, `OPERATIONS.md` |
| Responsive (320px–1440px), dark/light & accessible | Pending | `enterprise-e2e.mjs` + screenshot review |
| No credentials committed | Pending | Pre-push diff audit in Milestone 6 |
| Published to GitHub PR & CI verified | Pending | Milestone 7 |
| Remaining limitations explicitly documented | Pending | `KNOWN-LIMITATIONS.md` |

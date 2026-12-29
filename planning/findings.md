# Findings — Codebase Inspection (v2.2.0 Baseline)

## Repository State
- `main` (`1d8871f`) is 2 commits ahead of `origin/100x/domain-verification`. PR #1 is already merged (`cf3dbea`).
- Commit `1d8871f` replaced `examples/corporatetech-observation.json` with synthetic `examples/example.com-observation.json`. `CLAUDE.md` still links to the removed filename as historical handover context.
- Zero runtime frameworks; pure Node.js ESM (`>=24`) using `node:sqlite`, `node:http`, `node:crypto`, `jose` (only runtime dependency), and `playwright` (only dev dependency).

## Defects & Gaps Identified
1. **Exact URL matching in `proxy-server.js`**: `req.url` was matched verbatim without parsing `pathname`/`searchParams`, preventing query filtering on `/api/history`, `/api/audit`, or `/api/reports`.
2. **Hardcoded report retention in `store.js`**: Reports capped at 20 with no tagging, notes, baseline markers, search, filtering, or audited deletion.
3. **No schema migrations**: `openStore` used ad-hoc `CREATE TABLE IF NOT EXISTS` statements with no `schema_migrations` version table or secondary indexes.
4. **Partial workspace integrity verification**: `integrity()` sealed tables on write and checked on startup, but had no on-demand `/api/audit/verify` endpoint or CLI `enterprise.js verify` archive check.
5. **Single-tenant static auth**: Corporate policy supported only static RSA JWKS and subject-level mappings — no OIDC discovery, PKCE helpers, JWKS rotation, Entra ID group/role mapping, sessions, or service identities.
6. **Limited observability**: No `/ready` probe, no Prometheus exposition endpoint, no structured redacted JSON logger, no event-loop delay or API latency tracking, and no server telemetry import/correlation.
7. **Basic reporting**: No latency histograms, per-path breakdowns, baseline run comparisons, regression detection, trend charts, recommendations, resource waterfall, or printable executive HTML report.
8. **Minor UI/client quirks**: `script.js` `api()` duplicated the `headers` key in the object literal when `body` was present; footer pinned to `v2.2.0`.
9. **Licensing metadata**: `LICENSE` is GPLv3 while `package.json` has `"private": true` and no `license` field; `OPERATIONS.md` notes reconciling this before external redistribution.

## Test Compatibility Invariants to Preserve
- `test/web.test.js`: Default report retention MUST remain `20`; `GET /api/history` returns raw report objects; `POST /api/runs` body cap `2048` bytes; static allowlist returns `404` for unlisted files.
- `test/enterprise.test.js`: Existing policy JSON schema must keep working; tampering with `reports` or `audit` must throw `/integrity/`.
- `managed.mjs`: `readObservation()` output shape must stay unchanged (`assert.deepEqual(report.observation, site)`).
- `e2e.mjs`, `managed.mjs`, `registry.mjs`: Preserve all existing DOM IDs, labels, `#chart` geometry (`left=38`, `.trace`), default `Workspace` landing view, zero external network requests, and zero horizontal overflow down to `320px`.
- `domains.js` & `#registry`: Preserved untouched per workspace rule.

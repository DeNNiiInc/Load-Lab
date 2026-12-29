# Security Model & Safeguards

## Core Controls

1. **Loopback-Only Binding**: HTTP server and fixture server listen exclusively on `127.0.0.1`.
2. **Workload Safety Boundary**: `engine.js` never connects to public hosts, follows redirects, or honours proxy env vars. Opted-in local apps must explicitly return `X-Load-Lab: allow` on both `HEAD /` and every subsequent response.
3. **Browser & CSRF Hardening**:
   - Strict `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`.
   - `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store`.
   - Exact `Host`, `Origin`, `sec-fetch-site`, and `X-Load-Lab: dashboard` checks on mutations.
4. **Static Asset Allowlist**: Only explicitly named UI files are served; unlisted paths (e.g., `/package.json`, `/.git/config`, `/engine.js`) return `404`.
5. **Authentication & RBAC**:
   - Fail-closed authorization on all `/api/*` routes.
   - Constant-time comparisons (`timingSafeEqual`) for local keys and hashed service identity secrets.
   - RS256 `at+jwt` verification via `jose` with issuer, audience, `tid`, `exp`, `iat`, `sub`, and `maxTokenAge` checks.
   - 5-tier role hierarchy with strict cross-organisation isolation (`403` + `denied.cross_org` audit).
6. **Data Minimisation & Secret Redaction**:
   - HAR import and resource waterfall strip URLs, paths, query strings, headers, cookies, and request bodies.
   - Structured JSON logger (`observability.js`) redacts Bearer tokens, 64-char hex keys, and sensitive keys (`authorization`, `token`, `secret`, `password`, `key`, `cookie`, `credential`).
   - Executive HTML reports escape all untrusted fields and include zero external URLs.
7. **Tamper Detection**: Corporate mode seals `audit`, `reports`, `active`, `domains`, and enterprise tables inside every SQLite transaction with HMAC-SHA256. Use `GET /api/audit/verify` to verify on demand.

## Reporting Security Issues

Do not disclose live credentials or private keys in issue trackers or PRs. Report security findings privately to Beyond Cloud Technology / repository maintainers.

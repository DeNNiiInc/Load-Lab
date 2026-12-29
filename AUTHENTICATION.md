# Authentication & Identity Guide

Load Lab supports four credential formats on the `Authorization: Bearer <credential>` header:

| Mode | Format | Storage / Validation |
| --- | --- | --- |
| Local account key | 64-char lowercase hex | `accounts.json` (`timingSafeEqual`) |
| Corporate RS256 JWT | `eyJ...` (`typ: at+jwt`) | `jose` `jwtVerify` against static JWKS or `oidc.jwksUri` |
| Enterprise session | `session:<64-char-hex>` | SHA-256 hash stored in `sessions` table; revocable & expiring |
| Service identity | `svc:<id>:<secret>` | SHA-256 hash stored in `policy.serviceIdentities` |

## Roles & Permissions Matrix

| Capability | `viewer` | `reviewer` | `operator` | `project_admin` | `org_admin` |
| --- | :---: | :---: | :---: | :---: | :---: |
| View workspace, reports, comparisons, site analysis | Yes | Yes | Yes | Yes | Yes |
| Tag reports, add notes, mark baseline | No | Yes | Yes | Yes | Yes |
| Start/pause/resume/stop local workload runs | No | No | Yes | Yes | Yes |
| Delete reports & import telemetry | No | No | Yes | Yes | Yes |
| Read/filter/verify audit log & metrics/Prometheus | No | No | Yes | Yes | Yes |
| Manage schedules & revoke sessions | No | No | Yes | Yes | Yes |
| Manage org/projects/memberships | No | No | Yes (local) | Yes | Yes |

## Interactive OIDC & Microsoft Entra ID

Configure `policy.oidc` with either `discoveryUrl` or `entraTenantId` (which builds `https://login.microsoftonline.com/<tid>/v2.0/.well-known/openid-configuration`).

- `GET /auth/oidc/login`: Returns a PKCE (`S256`) `authorizationUrl` and `state`.
- `GET /auth/oidc/callback?code=...&state=...`: Exchanges the code using the stored `code_verifier`, validates the access token against policy, creates a server-side session, and returns `{ token: "session:...", session, identity, endSessionEndpoint }`.
- `POST /api/auth/logout`: Immediately revokes the active session.
- `GET /api/auth/sessions` / `POST /api/auth/sessions/:id/revoke`: List and revoke sessions per organisation.

> **Note**: Interactive OIDC was verified against controlled discovery/token fixtures (`test/auth.test.js`). Live Microsoft Entra ID tenant testing must be qualified on your own tenant prior to production rollout.

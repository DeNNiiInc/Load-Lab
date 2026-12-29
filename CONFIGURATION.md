# Configuration Reference

All configuration uses environment variables and protected local files. Never commit secrets, private keys, or live tokens.

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Loopback dashboard HTTP port (`127.0.0.1`) |
| `LAB_DATA_DIR` | `.lab-data` | Restricted directory for `reports.sqlite` and `accounts.json` |
| `LAB_APP_PORT` | unset | Optional opted-in local application port (`1024`–`65535`) returning `X-Load-Lab: allow` |
| `LAB_REPORT_RETENTION` | `20` | Maximum retained reports in SQLite (`5`–`500`) |
| `LAB_AUDIT_LOG_FILE` | unset | Optional append-only NDJSON file path for external audit shipping |
| `LAB_POLICY` | unset | Path to corporate identity policy JSON (enables enterprise mode) |
| `LAB_SEAL_KEY` | unset | Path to 32-byte hex HMAC seal key (required with `LAB_POLICY`) |
| `BROWSERS` | `chromium` | Comma-separated Playwright engines for `npm run test:e2e` |
| `EVIDENCE_DIR` | `test-results` | Output directory for Playwright screenshots/artifacts |

## Corporate Identity Policy Schema (`LAB_POLICY`)

```json
{
  "issuer": "https://identity.example.org",
  "audience": "load-lab",
  "tenant": "north",
  "orgId": "north",
  "subjects": [
    { "sub": "subject-1", "name": "pat", "role": "org_admin" },
    { "sub": "subject-2", "name": "lee", "role": "viewer" }
  ],
  "groupRoleMap": {
    "loadlab-operators": "operator",
    "loadlab-reviewers": "reviewer"
  },
  "serviceIdentities": [
    {
      "id": "ci-bot",
      "name": "ci-runner",
      "role": "operator",
      "keyHash": "REPLACE_WITH_SHA256_HEX_OF_SECRET"
    }
  ],
  "authPolicy": {
    "maxTokenAge": "15m",
    "sessionTtlSeconds": 3600
  },
  "oidc": {
    "discoveryUrl": "https://login.microsoftonline.com/<TENANT_ID>/v2.0/.well-known/openid-configuration",
    "clientId": "REPLACE_WITH_CLIENT_ID",
    "redirectUri": "http://127.0.0.1:3000/auth/oidc/callback",
    "scopes": ["openid", "profile", "email"],
    "jwksUri": "https://identity.example.org/.well-known/jwks.json"
  },
  "jwks": {
    "keys": [{ "kid": "current", "kty": "RSA", "e": "AQAB", "n": "REPLACE_WITH_PUBLIC_MODULUS" }]
  }
}
```

Policy JSON is re-read on every request so subject revocation, key rotation, and role changes take effect immediately without restart.

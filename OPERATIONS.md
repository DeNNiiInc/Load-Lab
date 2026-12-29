# Managed single-host operation

## Access and startup

Use Node.js 24 or newer on a trusted, isolated workstation. The server binds to IPv4 loopback. Set PORT to select the dashboard port. Set LAB_DATA_DIR to an access-restricted, persistent directory before first start. The default is .lab-data under the process working directory. Use a stable path across upgrades. Exclude the data directory from Git, file sync and web serving.

On first start the server writes accounts.json with one random operator key and logs the file location. Do not share this file. Restrict directory access to the service owner. On Windows, check inherited directory permissions. The file and SQLite database are plaintext. Use protected storage. The dashboard asks for the key, stores it in this tab's session storage where available and sends it in the Authorization header for API requests. Use Sign out to clear it. A key remains valid on other clients until rotated.

| Capability | Viewer | Operator |
| --- | --- | --- |
| Open stored reports and download samples | Yes | Yes |
| Import and analyse a capture within the tab | Yes | Yes |
| Start, pause, resume and stop runs | No | Yes |
| Download the server audit log from the account menu | No | Yes |

Every account shares all run results. If a user can read accounts.json or modify the service, the UI role offers no protection against that user.

## Enrol or revoke an account

1. Stop the service and open accounts.json privately. It contains an array of records. Each record has a unique name, a role of operator or viewer, and a unique 64-character lowercase hexadecimal key. Use up to 100 accounts. Names allow 1â€“48 letters, digits, dots, dashes or underscores.
2. Generate a fresh random key for each new account using a password manager or a secure local console. With Node, `node -p "require('node:crypto').randomBytes(32).toString('hex')"` prints a new secret. Avoid recorded terminals and deliver it only to that account holder through an approved secret channel.
3. To revoke access remove that record or change its key. Maintain at least one operator. Start the server again, check that a revoked key is rejected and verify the intended role with a fresh session. Account changes are read at startup.

## Storage and recovery

Only one process may use the SQLite database at a time. The service retains the latest 20 terminal reports and up to 10,000 audit records, including startup, operator run controls, denied role checks, final states and interrupted runs. A completed report and its terminal event commit together. The audit export contains actor, UTC time, action, run ID where applicable and a sequence number. It does not record anonymous requests, report reads, downloads, sign-outs or client-side capture processing. It is not tamper-proof.

To back up the service, stop it cleanly and copy the complete protected data directory to restricted storage. Test recovery in a different private directory on the same host. Point LAB_DATA_DIR at the copy and confirm the latest report and audit events. Rotate any copied keys before returning a restored instance to service.

A crash can leave an active run without a final report. On startup the service records an interruption and never resumes traffic. No partial samples are reconstructed. If a write fails, the service marks storage degraded, prevents new starts and still permits an emergency stop. Export any available current report, check disk space and file permissions, then restart. The health endpoint returns 503 after a detected storage write failure. A healthy response does not guarantee capacity.

## Workload boundary

The dashboard address and workload destination are independent controls. The dashboard listens only on 127.0.0.1. The workload engine supports its fixtures and a local HTTP application with explicit consent. LAB_APP_PORT selects that application's port. Use the read-only root route in an isolated test environment. See README.md for the opt-in contract. Do not expose this interface through a public tunnel or reverse proxy.

The separate site analysis view parses one-page browser captures offline. It never performs a public stress test. Share only the exported, reviewed summary when authorised. The origin and capture timestamp can still identify a site.

## Corporate mode and isolation

Run a dedicated service under a separate OS identity with its own restricted data directory, port, policy and seal key for each organisation. Keep the default loopback listener. Users who can read or modify other tenantsâ€™ files are outside the isolation boundary. Within each service all accounts can read the same reports.

1. From the checkout, install dependencies with `npm ci`. Provision a **new** private directory, a public signing key set from your identity administrator and a policy file outside the checkout. Never put a private signing key in this file.
2. Run `node enterprise.js keygen PATH_TO_SEAL_KEY` once in protected storage separate from the database. The command refuses to overwrite files. Provide the path to the process as `LAB_SEAL_KEY`. Set `LAB_POLICY` to the policy file and `LAB_DATA_DIR` to the new directory. Use a fixed free `PORT`. Protect all three locations with OS access controls. Retain the seal key separately for recovery.
3. Start with `npm run start:managed`. Enterprise mode rejects local credentials. The service binds the database to the tenant, issuer and audience and refuses to adopt existing local data. To test local mode again use a separate local directory and unset both corporate settings.
4. Supply a short-lived signed access token through the dashboard or as a Bearer token for the API. The browser keeps corporate credentials in memory until reload or sign-out. The application validates tokens, it does not obtain them through a browser sign-in redirect.

Example policy structure follows. Replace the issuer, audience, tenant, subject and sample key material with values from the approved provider before use.

```json
{
  "issuer": "https://identity.example.org",
  "audience": "load-lab",
  "tenant": "north",
  "subjects": [
    { "sub": "subject-1", "name": "pat", "role": "operator" },
    { "sub": "subject-2", "name": "lee", "role": "viewer" }
  ],
  "jwks": { "keys": [{ "kid": "current", "kty": "RSA", "e": "AQAB", "n": "REPLACE_WITH_PUBLIC_MODULUS" }] }
}
```

The provider must issue RS256 access tokens with type `at+jwt`, a matching issuer and audience, `tid` equal to the configured tenant, a mapped `sub`, issue time and expiry. Tokens older than 15 minutes are rejected. Roles come from the policy. Replace the policy atomically to revoke a subject or remove a public key. The next request reads it again. Retain at least one operator. Revocation prevents further controls by that user. It does not automatically abort an existing local run. Rotate trust anchors with an overlap period. Changing tenant, issuer or audience requires separate storage.

## Monitoring and recovery

- Poll `GET /health` for process and storage status. A signed-in operator can fetch `GET /api/metrics` for uptime, rejected credential count, storage health, run state and report and domain counts. Alert on failed health, repeated restarts and abnormal credential denials. Test those alerts on the intended host.
- Corporate mode authenticates the retained audit rows, reports, active markers and DNS registry on startup with a keyed integrity check. New audit events also go to standard output as signed JSON lines among ordinary service messages. Collect them in protected external storage, checking for sequence gaps. The local seal cannot detect rollback of an entire valid snapshot, protect a stolen seal key or guarantee delivery after abrupt termination.
- The supervisor expects a heartbeat within 15 seconds. It waits for the old process to exit before restarting, with exponential backoff and at most five consecutive short-lived failures. It never resumes an interrupted run. Service-manager restart, redundant hosts and storage failover remain infrastructure responsibilities.
- Challenge checks use the configured DNS resolver with a bounded lookup and a ten-second cooldown. Allow up to one minute for an open registry to refresh or press **Refresh**. Store only non-sensitive ticket IDs. Signed DNS responses and contractual scope are not validated. Each tenant can keep up to 100 distinct hostnames and reissue for an expired or revoked hostname. At capacity, the oldest inactive entry is archived when adding a new host. The audit history is preserved within its normal retention window.

## Encrypted snapshots

Stop the service cleanly before backup. Use a separate backup key, stored apart from both the source and the snapshot. Substitute private paths for the arguments below.

```text
node enterprise.js keygen BACKUP_KEY
node enterprise.js backup SOURCE.sqlite ARCHIVE.jwe BACKUP_KEY
node enterprise.js restore ARCHIVE.jwe NEW.sqlite BACKUP_KEY
```

Backup uses a temporary SQLite copy in the protected source directory and encrypts it with authenticated AES-256-GCM through JOSE. Ensure sufficient disk and memory. Inspect the directory for leftover temporary copies after a crash. Restore refuses an existing destination. Place the recovered database as `reports.sqlite` in a fresh, private directory. The archive excludes the identity policy, account file, seal key and backup key. Recover these through separate secure procedures. Validate history, tenant, audit, and DNS dates before allowing use. Revoke any restored challenges that are no longer current.

## Production release gates

Qualify your identity provider and revocation process, host and storage separation, DNS trust, off-host immutable log retention, protected backups, service alerts and recovery objectives on your own infrastructure. Obtain independent operations and privacy reviews. Reconcile the upstream MIT package metadata and GPLv3 LICENSE before redistribution.

This is a single-host service. No multi-host failover, live corporate provider integration or public-site capacity has been validated.


## Related v2.3.0 Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — module map and trust boundaries
- [CONFIGURATION.md](CONFIGURATION.md) — environment variables and policy schema
- [AUTHENTICATION.md](AUTHENTICATION.md) — OIDC, Entra ID, sessions, and service identities
- [DATABASE.md](DATABASE.md) — SQLite migrations and PostgreSQL target schema
- [BACKUP-RESTORE.md](BACKUP-RESTORE.md) — encrypted JWE snapshots and verification CLI
- [MONITORING.md](MONITORING.md) — `/ready`, Prometheus, Grafana, OTel, and telemetry correlation
- [API.md](API.md) — complete REST API reference
- [SECURITY.md](SECURITY.md) — security model and safeguards
- [KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md) — implemented vs tested vs production-qualified matrix

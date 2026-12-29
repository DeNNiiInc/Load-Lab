# Deployment & Recovery Guide

## Supported Topology (v2.3.0)

Load Lab v2.3.0 is a **single-host loopback service**. Deploy it on a trusted, access-restricted host under a dedicated OS identity with isolated storage per organisation/tenant.

> **Do not expose** `http://127.0.0.1:3000` through a public tunnel, shared listener, or unauthenticated reverse proxy.

## Supervised Deployment

1. Provision a private data directory (`0700`) outside the repository checkout.
2. Generate seal and backup keys in separate protected locations:
   ```bash
   node enterprise.js keygen /secure/keys/seal.key
   node enterprise.js keygen /secure/keys/backup.key
   ```
3. Set `LAB_DATA_DIR`, `LAB_POLICY`, `LAB_SEAL_KEY`, `LAB_REPORT_RETENTION`, and optionally `LAB_AUDIT_LOG_FILE`.
4. Start with `npm run start:managed`.
5. Monitor `GET /health` (liveness) and `GET /ready` (readiness).

## Process Supervision Behaviour

- IPC heartbeat every `2 s`; forced kill if unresponsive for `15 s`.
- Exponential backoff (`500 ms` × `2^(n-1)`) up to `5` consecutive short-lived crashes (< `60 s`).
- Interrupted active runs are recorded as `interrupted` audit events on startup and are **never** automatically resumed.

## Recovery Objectives (Single-Host Reference)

| Metric | Target | Notes |
| --- | --- | --- |
| Process crash recovery (RTO) | < 5 seconds | Supervised automatic restart on same host |
| Database restore RTO | < 5 minutes | Decrypt JWE snapshot, verify integrity, restart service |
| Snapshot RPO | Last scheduled backup | No continuous WAL replication in SQLite mode |
| Multi-host failover | Outside v2.3.0 | Requires PostgreSQL (`db/postgres-schema.sql`) and external orchestration |

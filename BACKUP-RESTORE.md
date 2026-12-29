# Encrypted Backup & Restore Guide

Load Lab encrypts SQLite snapshots with authenticated **AES-256-GCM** using JOSE (`alg: dir`, `enc: A256GCM`, `typ: load-lab-db`).

## Generate a Separate Backup Key

Store the backup key separately from both the database and snapshot archives.

```bash
node enterprise.js keygen /secure/keys/backup.key
```

## Create an Encrypted Backup

Stop the service cleanly before creating a snapshot (or run against a quiescent database copy).

```bash
node enterprise.js backup /secure/data/reports.sqlite /secure/backups/reports-2026-12-29.jwe /secure/keys/backup.key
```

## Verify an Encrypted Backup (No Overwrite)

Decrypts into a temporary protected directory, runs SQLite `PRAGMA integrity_check`, confirms the `workspace` row and schema version, outputs JSON counts, and cleans up the temp directory:

```bash
node enterprise.js verify /secure/backups/reports-2026-12-29.jwe /secure/keys/backup.key
```

## Restore to a Fresh Directory

Restore refuses to overwrite an existing file (`flag: 'wx'`).

```bash
node enterprise.js restore /secure/backups/reports-2026-12-29.jwe /secure/restore/reports.sqlite /secure/keys/backup.key
```

Then:
1. Point `LAB_DATA_DIR` at `/secure/restore` (with the matching `LAB_POLICY` and `LAB_SEAL_KEY` for corporate mode).
2. Start Load Lab and confirm `GET /ready` returns `200`.
3. Call `GET /api/audit/verify` as an operator/admin to confirm the integrity seal.
4. Rotate any copied local account keys before returning the restored instance to service.

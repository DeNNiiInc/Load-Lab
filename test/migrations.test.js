import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPair, exportJWK } from 'jose';
import { enterprise, snapshot, verifySnapshot } from '../enterprise.js';
import { openStore } from '../store.js';
import { exportSqliteToPostgres } from '../db/migrate-sqlite-to-pg.mjs';
import { createHmac } from 'node:crypto';

const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('v2.2.0 sealed database upgrades seamlessly to v2.3.0 schema without losing data', async (t) => {
  const dir = folder(t);
  const dbPath = join(dir, 'v22.sqlite');
  const policyFile = join(dir, 'policy.json');
  const sealFile = join(dir, 'seal.key');
  const { publicKey } = await generateKeyPair('RS256');
  const secretHex = randomBytes(32).toString('hex');
  writeFileSync(sealFile, secretHex);
  const policy = {
    issuer: 'https://idp.example.org',
    audience: 'load-lab',
    tenant: 'legacy',
    subjects: [{ sub: 'u1', name: 'ops', role: 'operator' }],
    jwks: { keys: [await exportJWK(publicKey)] },
  };
  writeFileSync(policyFile, JSON.stringify(policy));
  const binding = JSON.stringify(['legacy', policy.issuer, policy.audience]);

  // Construct an authentic v2.2.0 database with sealed legacy MAC
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE audit (id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, runId TEXT);
    CREATE TABLE reports (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
    CREATE TABLE active (id TEXT PRIMARY KEY, actor TEXT NOT NULL);
    CREATE TABLE domains (host TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE workspace (slot INTEGER PRIMARY KEY CHECK(slot=1), binding TEXT NOT NULL, mac TEXT);
    INSERT INTO audit(at,actor,action,runId) VALUES ('2026-12-01T00:00:00Z','ops','startup',NULL);
    INSERT INTO reports(id,body) VALUES ('11111111-1111-1111-1111-111111111111','{"id":"11111111-1111-1111-1111-111111111111","state":"completed"}');
  `);
  const payload = [
    legacyDb.prepare('SELECT * FROM audit ORDER BY id').all(),
    legacyDb.prepare('SELECT * FROM domains ORDER BY host').all(),
    legacyDb.prepare('SELECT * FROM reports ORDER BY seq').all(),
    legacyDb.prepare('SELECT * FROM active ORDER BY id').all(),
  ];
  const mac = createHmac('sha256', Buffer.from(secretHex, 'hex'))
    .update(JSON.stringify([binding, payload]))
    .digest('hex');
  legacyDb.prepare('INSERT INTO workspace VALUES (1,?,?)').run(binding, mac);
  legacyDb.close();

  // Open with v2.3.0 store — migration v2 runs and upgrades the seal seamlessly
  const access = enterprise(policyFile, sealFile);
  const store = openStore(dbPath, access);
  try {
    assert.equal(store.schemaVersion(), 2);
    assert.equal(store.history().length, 1);
    assert.equal(store.verifyIntegrity().ok, true);
    assert.equal(store.verifyIntegrity().sealed, true);
  } finally {
    store.close();
  }

  // Backup + verifySnapshot + SQLite-to-PostgreSQL export
  const backupKey = randomBytes(32);
  const archive = join(dir, 'backup.jwe');
  await snapshot(dbPath, archive, backupKey);
  const verified = await verifySnapshot(archive, backupKey);
  assert.equal(verified.ok, true);
  assert.equal(verified.integrity, 'ok');
  assert.equal(verified.schemaVersion, 2);
  assert.equal(verified.counts.reports, 1);
  await assert.rejects(() => verifySnapshot(archive, randomBytes(32)));

  const sqlOut = join(dir, 'export.sql');
  const exp = exportSqliteToPostgres(dbPath, sqlOut, { orgId: 'legacy' });
  assert.equal(exp.counts.reports, 1);
  const sql = readFileSync(sqlOut, 'utf8');
  assert.match(sql, /INSERT INTO organizations/);
  assert.match(sql, /INSERT INTO reports/);
  assert.match(sql, /COMMIT;/);
});

test('configurable report retention keeps requested window and supports audited deletion', (t) => {
  const store = openStore(':memory:', undefined, undefined, { reportRetention: 5 });
  t.after(() => store.close());
  for (let i = 0; i < 8; i++) {
    const id = `00000000-0000-0000-0000-00000000000${i}`;
    store.record('ops', 'start', id);
    store.finish({ id, actor: 'ops', state: 'completed', started: new Date().toISOString(), config: { target: 'store' }, metrics: { total: 1 } });
  }
  const history = store.history();
  assert.equal(history.length, 5);
  store.deleteReport('ops', store.defaultOrgId, history[0].id);
  assert.equal(store.history().length, 4);
  assert.ok(store.audit({ action: 'report.deleted' }).length === 1);
});

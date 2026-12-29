import { DatabaseSync } from 'node:sqlite';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { integrity, enterprise } from './enterprise.js';
import { resolve } from 'node:path';

export function newOperator() {
  return { name: 'operator', role: 'operator', key: randomBytes(32).toString('hex') };
}

// The access file is never served or embedded in a report.
export function serviceConfig(directory) {
  const path = resolve(directory);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.env.LAB_POLICY !== undefined || process.env.LAB_SEAL_KEY !== undefined) {
    return {
      db: resolve(path, 'reports.sqlite'),
      access: enterprise(process.env.LAB_POLICY, process.env.LAB_SEAL_KEY),
      mirror: (entry) => console.log(JSON.stringify(entry)),
    };
  }
  const file = resolve(path, 'accounts.json');
  try {
    writeFileSync(file, JSON.stringify([newOperator()], null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  console.log('Access keys are in ' + file);
  let users;
  try {
    users = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw Error('Cannot read the accounts file. Check permissions and JSON syntax.');
  }
  return { db: resolve(path, 'reports.sqlite'), users };
}

export function accessControl(users) {
  const names = new Set(),
    keys = new Set();
  if (!Array.isArray(users) || !users.length || users.length > 100) throw Error('Invalid account list.');
  for (const u of users) {
    if (
      typeof u?.name !== 'string' ||
      !/^[A-Za-z0-9._-]{1,48}$/.test(u.name) ||
      names.has(u.name) ||
      !['operator', 'viewer'].includes(u.role) ||
      typeof u.key !== 'string' ||
      !/^[a-f0-9]{64}$/.test(u.key) ||
      keys.has(u.key)
    )
      throw Error('Invalid account, role or duplicate key.');
    names.add(u.name);
    keys.add(u.key);
  }
  if (!users.some((u) => u.role === 'operator')) throw Error('Account list must include an operator.');
  const entries = users.map(({ key, name, role }) => ({
    secret: Buffer.from(key, 'hex'),
    identity: { name, role },
  }));
  return (header) => {
    if (!/^Bearer [a-f0-9]{64}$/.test(header || '')) return null;
    const token = Buffer.from(header.slice(7), 'hex');
    return entries.find((e) => timingSafeEqual(token, e.secret))?.identity ?? null;
  };
}

export function openStore(path, access, mirror) {
  const db = new DatabaseSync(path);
  let failed = false;
  try {
    db.exec(`
    PRAGMA busy_timeout = 1000;
    PRAGMA locking_mode = EXCLUSIVE;
    BEGIN EXCLUSIVE;

    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, runId TEXT
    );
    CREATE TABLE IF NOT EXISTS reports (seq INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS active (id TEXT PRIMARY KEY, actor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS domains (host TEXT PRIMARY KEY, body TEXT NOT NULL);
    COMMIT;
    PRAGMA synchronous = FULL;
  `);
  } catch (err) {
    db.close();
    throw Error('Could not open the report database exclusively.', { cause: err });
  }
  let guard;
  try {
    guard = integrity(db, access, mirror);
  } catch (err) {
    db.close();
    throw err;
  }
  const insert = db.prepare('INSERT INTO audit(at,actor,action,runId) VALUES (?,?,?,?)');
  function transaction(fn) {
    try {
      db.exec('BEGIN IMMEDIATE');
      fn();
      db.exec('DELETE FROM audit WHERE id <= (SELECT max(id)-10000 FROM audit);');
      guard.seal();
      db.exec('COMMIT');
      guard.emit();
    } catch {
      if (db.isTransaction) db.exec('ROLLBACK');
      failed = true;
      throw Error('Report storage unavailable. Check the data directory before restarting.');
    }
  }
  const event = (actor, action, id = null) => insert.run(new Date().toISOString(), actor, action, id);
  try {
    transaction(() => {
      for (const row of db.prepare('SELECT * FROM active').all()) event(row.actor, 'interrupted', row.id);
      db.exec('DELETE FROM active');
      event('system', 'startup');
    });
  } catch (err) {
    db.close();
    throw err;
  }
  return {
    close: () => db.close(),
    healthy: () => !failed,
    domains: () =>
      db
        .prepare('SELECT body FROM domains ORDER BY host')
        .all()
        .map((r) => JSON.parse(r.body)),
    domain(actor, row, action, reclaim) {
      if (failed) throw Error('Report storage unavailable.');
      transaction(() => {
        if (reclaim) {
          db.prepare('DELETE FROM domains WHERE host=?').run(reclaim.host);
          event(actor, 'domain.archived ' + reclaim.host, reclaim.id);
        }
        db.prepare('INSERT OR REPLACE INTO domains VALUES (?,?)').run(row.host, JSON.stringify(row));
        event(actor, 'domain.' + action + ' ' + row.host + ' ' + row.kind + ' ' + row.reference, row.id);
      });
    },
    history: () =>
      db
        .prepare('SELECT body FROM reports ORDER BY seq DESC LIMIT 20')
        .all()
        .map((row) => JSON.parse(row.body)),
    audit: () => db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 10000').all(),
    record(actor, action, id = null) {
      if (failed) throw Error('Report storage unavailable. Restart required.');
      transaction(() => {
        event(actor, action, id);
        if (action === 'start') db.prepare('INSERT INTO active VALUES (?,?)').run(id, actor);
      });
    },
    finish(report) {
      transaction(() => {
        db.prepare('INSERT INTO reports(id,body) VALUES (?,?)').run(report.id, JSON.stringify(report));
        db.exec('DELETE FROM reports WHERE seq <= (SELECT max(seq)-20 FROM reports)');
        db.prepare('DELETE FROM active WHERE id=?').run(report.id);
        event(report.actor, report.state, report.id);
      });
    },
  };
}

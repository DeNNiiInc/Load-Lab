import { createLocalJWKSet, jwtVerify, CompactEncrypt, compactDecrypt } from 'jose';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

function config(file) {
  const value = JSON.parse(readFileSync(file, 'utf8'));
  const { issuer, audience, tenant, subjects, jwks } = value;
  const name = (s) => typeof s === 'string' && /^[a-zA-Z0-9._-]{1,48}$/.test(s);
  if (
    !name(tenant) ||
    tenant === 'local' ||
    typeof audience !== 'string' ||
    !audience ||
    typeof issuer !== 'string' ||
    !issuer.startsWith('https://') ||
    new URL(issuer).hash ||
    !Array.isArray(subjects) ||
    !subjects.some((u) => u.role === 'operator') ||
    !subjects.every(
      (u) => typeof u.sub === 'string' && u.sub && name(u.name) && ['operator', 'viewer'].includes(u.role),
    ) ||
    ['sub', 'name'].some((k) => new Set(subjects.map((u) => u[k])).size !== subjects.length) ||
    !Array.isArray(jwks?.keys) ||
    !jwks.keys.length ||
    !jwks.keys.every((k) => k.kty === 'RSA' && k.n && k.e && !k.d)
  )
    throw Error('Invalid enterprise identity policy.');
  return value;
}

export function keyFile(path) {
  const key = readFileSync(path, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw Error('Expected a 32-byte hex key.');
  return Buffer.from(key, 'hex');
}

export function enterprise(file, sealFile) {
  const { tenant, issuer, audience } = config(file);
  const secret = keyFile(sealFile);
  const binding = JSON.stringify([tenant, issuer, audience]);
  return {
    tenant,
    binding,
    seal: (data) =>
      createHmac('sha256', secret)
        .update(JSON.stringify([binding, data]))
        .digest('hex'),
    async identify(header) {
      if (typeof header !== 'string' || header.length > 8200 || !header.startsWith('Bearer ')) return null;
      try {
        // Re-read policy per decision so revocation and key removal take effect on the next request.
        const policy = config(file);
        if (policy.tenant !== tenant || policy.issuer !== issuer || policy.audience !== audience)
          return null;
        const { payload } = await jwtVerify(header.slice(7), createLocalJWKSet(policy.jwks), {
          issuer,
          audience,
          algorithms: ['RS256'],
          typ: 'at+jwt',
          requiredClaims: ['exp', 'iat', 'sub', 'tid'],
          maxTokenAge: '15m',
        });
        if (payload.tid !== tenant) return null;
        const u = policy.subjects.find((s) => s.sub === payload.sub);
        return u ? { name: u.name, role: u.role, tenant } : null;
      } catch {
        return null;
      }
    },
  };
}

// Seal the retained workspace records in the same SQLite transaction.
// Forward signed checkpoints to the service log for retention outside this host.
export function integrity(db, access, mirror) {
  const binding = access?.binding ?? 'local';
  db.exec(
    'CREATE TABLE IF NOT EXISTS workspace (slot INTEGER PRIMARY KEY CHECK(slot=1),binding TEXT NOT NULL, mac TEXT)',
  );
  const meta = db.prepare('SELECT * FROM workspace WHERE slot=1').get();
  const latest = db.prepare('SELECT max(id) AS id FROM audit');
  const read = db.prepare('SELECT * FROM audit ORDER BY id');
  const domains = db.prepare('SELECT * FROM domains ORDER BY host');
  const reports = db.prepare('SELECT * FROM reports ORDER BY seq');
  const active = db.prepare('SELECT * FROM active ORDER BY id');
  const mac = () => access.seal([read.all(), domains.all(), reports.all(), active.all()]);
  if (meta) {
    if (meta.binding !== binding) throw Error('Database belongs to a different tenant or identity policy.');
    if (access && meta.mac !== mac()) throw Error('Stored workspace integrity check failed.');
  } else {
    if (
      access &&
      ['audit', 'reports', 'active', 'domains'].some((table) =>
        db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get(),
      )
    )
      throw Error('Corporate tenant requires a new database.');
    db.prepare('INSERT INTO workspace VALUES (1,?,?)').run(binding, access ? mac() : null);
  }
  let last = latest.get().id ?? 0;
  return {
    seal() {
      if (!access) return;
      db.prepare('UPDATE workspace SET mac=? WHERE slot=1').run(mac());
    },
    emit() {
      if (!access || !mirror) return;
      for (const row of db.prepare('SELECT * FROM audit WHERE id>? ORDER BY id').all(last)) {
        mirror({ tenant: access.tenant, event: row, signature: access.seal(row) });
        last = row.id;
      }
    },
  };
}

export async function snapshot(source, destination, key, restore = false) {
  const save = (data) => writeFileSync(destination, data, { flag: 'wx', mode: 0o600, flush: true });
  if (restore) {
    const { plaintext, protectedHeader } = await compactDecrypt(readFileSync(source, 'utf8'), key, {
      keyManagementAlgorithms: ['dir'],
      contentEncryptionAlgorithms: ['A256GCM'],
    });
    if (
      protectedHeader.typ !== 'load-lab-db' ||
      Buffer.from(plaintext.subarray(0, 16)).toString() !== 'SQLite format 3\0'
    )
      throw Error('Invalid snapshot.');
    save(plaintext);
    return;
  }
  const dir = mkdtempSync(join(dirname(resolve(source)), '.snapshot-'));
  try {
    const tmp = join(dir, 'copy.sqlite');
    const db = new DatabaseSync(source, { readOnly: true });
    try {
      if (
        db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
        !db.prepare('SELECT * FROM workspace WHERE slot=1').get()
      )
        throw Error('Invalid database.');
      await backup(db, tmp);
    } finally {
      db.close();
    }
    save(
      await new CompactEncrypt(readFileSync(tmp))
        .setProtectedHeader({ alg: 'dir', enc: 'A256GCM', typ: 'load-lab-db' })
        .encrypt(key),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , operation, source, destination, file] = process.argv;
  if (operation === 'keygen')
    writeFileSync(source, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  else if (['backup', 'restore'].includes(operation) && file)
    await snapshot(source, destination, keyFile(file), operation === 'restore');
  else throw Error('Use keygen FILE or backup|restore SOURCE DESTINATION KEYFILE.');
}

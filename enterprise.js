import { createLocalJWKSet, jwtVerify, CompactEncrypt, compactDecrypt } from 'jose';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createJwksResolver, createOidcClient, resolveRoleFromClaims, sha256Hex } from './auth.js';
import { SEALED_ENTERPRISE_TABLES, getSchemaVersion } from './migrations.js';
import { isValidRole } from './tenancy.js';

function config(file) {
  const value = JSON.parse(readFileSync(file, 'utf8'));
  const { issuer, audience, tenant, subjects, jwks, groupRoleMap, serviceIdentities, oidc, authPolicy } = value;
  const name = (s) => typeof s === 'string' && /^[a-zA-Z0-9._-]{1,48}$/.test(s);
  const hasSubjects = Array.isArray(subjects) && subjects.length > 0;
  const hasGroupMap = groupRoleMap && typeof groupRoleMap === 'object' && !Array.isArray(groupRoleMap) && Object.keys(groupRoleMap).length > 0;
  if (
    !name(tenant) ||
    tenant === 'local' ||
    typeof audience !== 'string' ||
    !audience ||
    typeof issuer !== 'string' ||
    !issuer.startsWith('https://') ||
    new URL(issuer).hash ||
    (!hasSubjects && !hasGroupMap) ||
    (Array.isArray(subjects) &&
      (!subjects.every(
        (u) => typeof u.sub === 'string' && u.sub && name(u.name) && isValidRole(u.role),
      ) ||
        ['sub', 'name'].some((k) => new Set(subjects.map((u) => u[k])).size !== subjects.length))) ||
    (hasSubjects && !hasGroupMap && !subjects.some((u) => ['operator', 'project_admin', 'org_admin'].includes(u.role)))
  )
    throw Error('Invalid enterprise identity policy.');
  if (hasGroupMap && !Object.values(groupRoleMap).every((r) => isValidRole(r))) {
    throw Error('Invalid enterprise identity policy.');
  }
  const hasStaticJwks = Array.isArray(jwks?.keys) && jwks.keys.length > 0;
  const hasJwksUri = typeof oidc?.jwksUri === 'string' && oidc.jwksUri.length > 0;
  if (!hasStaticJwks && !hasJwksUri) {
    throw Error('Invalid enterprise identity policy.');
  }
  if (hasStaticJwks && !jwks.keys.every((k) => k.kty === 'RSA' && k.n && k.e && !k.d)) {
    throw Error('Invalid enterprise identity policy.');
  }
  if (serviceIdentities !== undefined) {
    if (
      !Array.isArray(serviceIdentities) ||
      !serviceIdentities.every(
        (s) =>
          name(s?.id) &&
          name(s?.name) &&
          isValidRole(s?.role) &&
          typeof s?.keyHash === 'string' &&
          /^[a-f0-9]{64}$/.test(s.keyHash),
      )
    ) {
      throw Error('Invalid enterprise identity policy.');
    }
  }
  if (authPolicy !== undefined && (typeof authPolicy !== 'object' || Array.isArray(authPolicy))) {
    throw Error('Invalid enterprise identity policy.');
  }
  return value;
}

export function keyFile(path) {
  const key = readFileSync(path, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw Error('Expected a 32-byte hex key.');
  return Buffer.from(key, 'hex');
}

function matchServiceIdentity(header, policy, tenant) {
  if (!/^Bearer svc:[A-Za-z0-9._-]{1,48}:[A-Za-z0-9_-]{16,128}$/.test(header)) return null;
  const parts = header.slice('Bearer svc:'.length).split(':');
  if (parts.length !== 2) return null;
  const [id, secret] = parts;
  const entry = policy.serviceIdentities?.find((s) => s.id === id);
  if (!entry || entry.revoked) return null;
  if (entry.expiresAt && Date.now() > entry.expiresAt) return null;
  if (entry.orgId && entry.orgId !== (policy.orgId || tenant)) return null;
  const candidate = Buffer.from(sha256Hex(secret), 'hex');
  const expected = Buffer.from(entry.keyHash, 'hex');
  if (!timingSafeEqual(candidate, expected)) return null;
  return {
    name: entry.name,
    role: entry.role,
    tenant,
    orgId: policy.orgId || tenant,
    projectIds: Array.isArray(entry.projectIds) ? entry.projectIds : null,
    serviceIdentity: true,
    provider: 'service-identity',
  };
}

export function enterprise(file, sealFile, { fetchImpl, allowLoopbackHttp = false } = {}) {
  const initial = config(file);
  const { tenant, issuer, audience } = initial;
  const secret = keyFile(sealFile);
  const binding = JSON.stringify([tenant, issuer, audience]);
  const jwksResolver = initial.oidc?.jwksUri
    ? createJwksResolver({
        staticJwks: initial.jwks,
        jwksUri: initial.oidc.jwksUri,
        fetchImpl,
        allowLoopbackHttp,
      })
    : null;
  const oidcClient =
    initial.oidc?.discoveryUrl || initial.oidc?.entraTenantId
      ? createOidcClient(initial.oidc, { fetchImpl, allowLoopbackHttp })
      : null;

  return {
    tenant,
    orgId: initial.orgId || tenant,
    binding,
    policyFile: file,
    oidcConfig: initial.oidc ?? null,
    oidcClient,
    sessionTtlSeconds: initial.authPolicy?.sessionTtlSeconds ?? 3600,
    seal: (data) =>
      createHmac('sha256', secret)
        .update(JSON.stringify([binding, data]))
        .digest('hex'),
    resolveRole: (payload) => resolveRoleFromClaims(payload, config(file)),
    async identify(header) {
      if (typeof header !== 'string' || header.length > 8200 || !header.startsWith('Bearer ')) return null;
      try {
        // Re-read policy per decision so revocation and key removal take effect on the next request.
        const policy = config(file);
        if (policy.tenant !== tenant || policy.issuer !== issuer || policy.audience !== audience)
          return null;
        if (header.startsWith('Bearer svc:')) {
          return matchServiceIdentity(header, policy, tenant);
        }
        const token = header.slice(7);
        const keySet = jwksResolver
          ? await jwksResolver(token)
          : createLocalJWKSet(policy.jwks);
        if (!keySet) return null;
        const maxTokenAge =
          typeof policy.authPolicy?.maxTokenAge === 'string' ? policy.authPolicy.maxTokenAge : '15m';
        const { payload } = await jwtVerify(token, keySet, {
          issuer,
          audience,
          algorithms: ['RS256'],
          typ: 'at+jwt',
          requiredClaims: ['exp', 'iat', 'sub', 'tid'],
          maxTokenAge,
        });
        if (payload.tid !== tenant) return null;
        const resolved = resolveRoleFromClaims(payload, policy);
        return resolved
          ? {
              name: resolved.name,
              role: resolved.role,
              tenant,
              orgId: policy.orgId || tenant,
              sub: payload.sub,
              provider: 'jwt',
            }
          : null;
      } catch {
        return null;
      }
    },
  };
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

// Seal the retained workspace records in the same SQLite transaction.
// Forward signed checkpoints to the service log for retention outside this host.
export function integrity(db, access, mirror, { upgradedFromV1 = false } = {}) {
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

  const enterpriseTables = SEALED_ENTERPRISE_TABLES.filter((t) => tableExists(db, t));
  const legacyPayload = () => [read.all(), domains.all(), reports.all(), active.all()];
  const enterprisePayload = () => enterpriseTables.map((t) => [t, db.prepare('SELECT * FROM ' + t).all()]);
  const legacyMac = () => access.seal(legacyPayload());
  const fullMac = () => {
    const extra = enterprisePayload();
    const hasExtraRows = extra.some(([, rows]) => rows.length > 0);
    return hasExtraRows ? access.seal([...legacyPayload(), ...extra]) : legacyMac();
  };

  if (meta) {
    if (meta.binding !== binding) throw Error('Database belongs to a different tenant or identity policy.');
    if (access) {
      const current = fullMac();
      if (meta.mac !== current) {
        // Allow seamless one-time upgrade of a sealed v2.2.0 DB whose new enterprise tables are empty.
        if (upgradedFromV1 && meta.mac === legacyMac()) {
          db.prepare('UPDATE workspace SET mac=? WHERE slot=1').run(current);
        } else {
          throw Error('Stored workspace integrity check failed.');
        }
      }
    }
  } else {
    if (
      access &&
      ['audit', 'reports', 'active', 'domains'].some((table) =>
        db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get(),
      )
    )
      throw Error('Corporate tenant requires a new database.');
    db.prepare('INSERT INTO workspace VALUES (1,?,?)').run(binding, access ? fullMac() : null);
  }
  let last = latest.get().id ?? 0;
  return {
    seal() {
      if (!access) return;
      db.prepare('UPDATE workspace SET mac=? WHERE slot=1').run(fullMac());
    },
    emit() {
      if (!access || !mirror) return;
      for (const row of db.prepare('SELECT * FROM audit WHERE id>? ORDER BY id').all(last)) {
        mirror({ tenant: access.tenant, event: row, signature: access.seal(row) });
        last = row.id;
      }
    },
    verifyIntegrity() {
      const checkedTables = ['audit', 'domains', 'reports', 'active', ...enterpriseTables];
      const auditCount = db.prepare('SELECT COUNT(*) AS count FROM audit').get().count;
      const stored = db.prepare('SELECT * FROM workspace WHERE slot=1').get();
      if (!stored || stored.binding !== binding) {
        return { ok: false, binding, reason: 'Workspace binding mismatch.', checkedTables, auditCount };
      }
      if (!access) {
        return {
          ok: true,
          sealed: false,
          binding,
          checkedTables,
          auditCount,
          note: 'Local mode stores plaintext SQLite without an HMAC seal.',
        };
      }
      const ok = stored.mac === fullMac();
      return {
        ok,
        sealed: true,
        binding,
        checkedTables,
        auditCount,
        ...(ok ? {} : { reason: 'HMAC workspace integrity check failed.' }),
      };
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

export async function verifySnapshot(source, key) {
  if (!existsSync(source)) throw Error('Snapshot file not found.');
  const { plaintext, protectedHeader } = await compactDecrypt(readFileSync(source, 'utf8'), key, {
    keyManagementAlgorithms: ['dir'],
    contentEncryptionAlgorithms: ['A256GCM'],
  });
  if (
    protectedHeader.typ !== 'load-lab-db' ||
    Buffer.from(plaintext.subarray(0, 16)).toString() !== 'SQLite format 3\0'
  ) {
    throw Error('Invalid snapshot.');
  }
  const dir = mkdtempSync(join(dirname(resolve(source)), '.verify-'));
  try {
    const tmp = join(dir, 'check.sqlite');
    writeFileSync(tmp, plaintext, { mode: 0o600 });
    const db = new DatabaseSync(tmp, { readOnly: true });
    try {
      const check = db.prepare('PRAGMA integrity_check').get().integrity_check;
      const workspace = db.prepare('SELECT binding, mac FROM workspace WHERE slot=1').get();
      if (check !== 'ok' || !workspace) throw Error('Snapshot database integrity check failed.');
      const reports = tableExists(db, 'reports') ? db.prepare('SELECT COUNT(*) AS c FROM reports').get().c : 0;
      const audit = tableExists(db, 'audit') ? db.prepare('SELECT COUNT(*) AS c FROM audit').get().c : 0;
      const domains = tableExists(db, 'domains') ? db.prepare('SELECT COUNT(*) AS c FROM domains').get().c : 0;
      return {
        ok: true,
        integrity: check,
        binding: workspace.binding,
        sealed: Boolean(workspace.mac),
        schemaVersion: getSchemaVersion(db),
        counts: { reports, audit, domains },
      };
    } finally {
      db.close();
    }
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
  else if (operation === 'verify' && destination) {
    const result = await verifySnapshot(source, keyFile(destination));
    console.log(JSON.stringify(result, null, 2));
  } else throw Error('Use keygen FILE, verify ARCHIVE KEYFILE, or backup|restore SOURCE DESTINATION KEYFILE.');
}

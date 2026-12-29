import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { enterprise, snapshot } from '../enterprise.js';
import { serve } from '../proxy-server.js';
import { supervise } from '../supervisor.js';
import { defaults } from '../model.js';

const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'enterprise-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
};
test('tenant-bound signed access, offline revocation, sealed database, backup and recovery', async (t) => {
  const dir = folder(t),
    file = join(dir, 'policy.json'),
    seal = join(dir, 'secret'),
    db = join(dir, 'reports.sqlite');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const policy = {
    issuer: 'https://identity.example.org',
    audience: 'load-lab',
    tenant: 'north',
    subjects: [
      { sub: 'A', name: 'admin', role: 'operator' },
      { sub: 'B', name: 'reader', role: 'viewer' },
    ],
    jwks: { keys: [await exportJWK(publicKey)] },
  };
  function configure(overrides = {}) {
    writeFileSync(file, JSON.stringify({ ...policy, ...overrides }));
  }
  configure();
  writeFileSync(seal, randomBytes(32).toString('hex'));
  const access = enterprise(file, seal);
  const token = (overrides = {}, typ = 'at+jwt') =>
    new SignJWT({
      iss: policy.issuer,
      aud: policy.audience,
      sub: 'A',
      tid: 'north',
      exp: Math.floor(Date.now() / 1000) + 180,
      ...overrides,
    })
      .setProtectedHeader({ alg: 'RS256', typ })
      .setIssuedAt()
      .sign(privateKey);
  const owner = await token(),
    viewer = await token({ sub: 'B', role: 'operator' }),
    events = [];
  let app = await serve({ access, db, mirror: (r) => events.push(r), dns: { lookup: async () => [] } });
  async function request(path, key = owner, body) {
    const { origin } = app;
    return fetch(origin + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        origin,
        authorization: 'Bearer ' + key,
        'content-type': 'application/json',
        'x-load-lab': 'dashboard',
      },
      body: body && JSON.stringify(body),
    });
  }
  try {
    for (const bad of [
      owner.slice(0, -7) + 'invalid',
      await token({ tid: 'south' }),
      await token({ aud: 'a' }),
      await token({ iss: 'https://wrong.example.org' }),
      await token({ exp: 1 }),
      await token({}, 'JWT'),
      await token({ sub: 'C' }),
    ])
      assert.equal((await request('history', bad)).status, 401);
    assert.equal((await request('domains', viewer, { action: 'issue' })).status, 403);
    assert.equal((await request('metrics', viewer)).status, 403);
    assert.equal((await (await request('metrics')).json()).deniedCredentials, 7);
    const pending = await (
      await request('domains', owner, { action: 'issue', kind: 'owner', host: 'example.org' })
    ).json();
    assert.equal(pending.state, 'pending');
    const active = await (await request('runs', owner, defaults)).json();
    assert.equal((await request('runs/' + active.id + '/stop', owner, {})).status, 200);
    assert.equal((await (await request('domains', viewer)).json())[0].value, undefined);
    configure({ subjects: [policy.subjects[0]] });
    assert.equal((await request('history', viewer)).status, 401);
    assert.equal((await request('history')).status, 200);
    assert.ok(
      events.some((r) => r.signature === access.seal(r.event) && r.event.action.includes('domain.issued')),
    );
  } finally {
    await app.close();
  }
  configure({ tenant: 'south' });
  await assert.rejects(serve({ db, access: enterprise(file, seal) }), /different tenant/);
  await assert.rejects(serve({ db }), /different tenant/);
  configure();
  const key = randomBytes(32),
    copy = join(dir, 'reports.jwe'),
    restored = join(dir, 'restored.sqlite');
  await snapshot(db, copy, key);
  assert.ok(!readFileSync(copy, 'utf8').includes('example.org'));
  await assert.rejects(snapshot(copy, restored, randomBytes(32), true));
  await snapshot(copy, restored, key, true);
  await assert.rejects(snapshot(copy, restored, key, true), /EEXIST/);
  app = await serve({ db: restored, access });
  try {
    assert.equal((await (await request('domains')).json())[0].host, 'example.org');
  } finally {
    await app.close();
  }
  const changedReport = new DatabaseSync(db);
  changedReport.exec("UPDATE reports SET body='{}'");
  changedReport.close();
  await assert.rejects(
    serve({ db, access }).then((service) => service.close()),
    /integrity/,
  );
  const altered = new DatabaseSync(restored);
  altered.exec("UPDATE audit SET actor='altered'");
  altered.close();
  await assert.rejects(
    serve({ db: restored, access }).then((service) => service.close()),
    /integrity/,
  );
});

test(
  'supervisor replaces a failed process and never resumes interrupted traffic',
  { timeout: 25000 },
  async (t) => {
    const dir = folder(t);
    const env = { ...process.env, LAB_DATA_DIR: dir, PORT: '0', LAB_APP_PORT: '' };
    delete env.LAB_POLICY;
    delete env.LAB_SEAL_KEY;
    let ready;
    const next = () =>
      new Promise((resolve) => {
        ready = resolve;
      });
    const first = next();
    const stop = supervise({ env, onReady: (child) => ready(child) });
    try {
      const worker = await first;
      const [account] = JSON.parse(readFileSync(join(dir, 'accounts.json')));
      const access = 'Bearer ' + account.key;
      const origin = worker.loadLabOrigin;
      const start = await fetch(origin + '/api/runs', {
        method: 'POST',
        headers: {
          origin,
          authorization: access,
          'content-type': 'application/json',
          'x-load-lab': 'dashboard',
        },
        body: JSON.stringify({ ...defaults, duration: 30 }),
      });
      assert.equal(start.status, 201);
      const { id } = await start.json();
      const second = next(),
        interrupted = performance.now();
      worker.kill('SIGKILL');
      const replacement = await second;
      assert.ok(performance.now() - interrupted >= 490);
      const get = (path) =>
        fetch(replacement.loadLabOrigin + '/api/' + path, { headers: { authorization: access } }).then(
          (r) => r.json(),
        );
      assert.equal((await get('status')).run, null);
      assert.ok((await get('audit')).some((r) => r.runId === id && r.action === 'interrupted'));
    } finally {
      await stop();
    }
  },
);

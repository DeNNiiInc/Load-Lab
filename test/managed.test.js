import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { serve } from '../proxy-server.js';
import { defaults } from '../model.js';

const key = () => randomBytes(32).toString('hex');
const users = [
  { name: 'qa', role: 'operator', key: key() },
  { name: 'analyst', role: 'viewer', key: key() },
];
const [owner, viewer] = users;
async function call(app, path, actor, body) {
  const { origin } = app;
  return fetch(origin + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      origin,
      'Content-Type': 'application/json',
      'X-Load-Lab': 'dashboard',
      ...(actor ? { Authorization: 'Bearer ' + actor.key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
test('roles fail closed and completed history and audit survive restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'loadlab-'));
  const db = join(dir, 'test.db');
  let app = await serve({ users, db });
  t.after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });
  for (const path of ['status', 'history', 'audit']) assert.equal((await call(app, path)).status, 401);
  assert.equal((await call(app, 'status', { key: key() })).status, 401);
  assert.equal((await call(app, 'audit', viewer)).status, 403);
  assert.equal((await call(app, 'runs', viewer, defaults)).status, 403);
  const start = await call(app, 'runs', owner, { ...defaults, target: 'slow' });
  assert.equal(start.status, 201);
  const { id } = await start.json();
  for (const action of ['pause', 'resume', 'stop'])
    assert.equal((await call(app, 'runs/' + id + '/' + action, viewer, {})).status, 403);
  assert.equal((await (await call(app, 'status', viewer)).json()).run.state, 'running');
  for (const action of ['pause', 'resume', 'stop'])
    assert.equal((await call(app, 'runs/' + id + '/' + action, owner, {})).status, 200);
  await app.close();
  app = null;
  app = await serve({ users, db });
  const history = await (await call(app, 'history', viewer)).json();
  assert.equal(history.length, 1);
  assert.equal(history[0].id, id);
  assert.equal(history[0].state, 'stopped');
  assert.equal(history[0].actor, 'qa');
  const log = await (await call(app, 'audit', owner)).json();
  assert.ok(log.some((e) => e.actor === 'analyst' && e.action === 'denied'));
  assert.deepEqual(
    log
      .filter((e) => e.runId === id && e.actor === 'qa')
      .map((e) => e.action)
      .reverse(),
    ['start', 'pause', 'resume', 'stop', 'stopped'],
  );
  for (const u of users) assert.ok(!JSON.stringify({ log, history }).includes(u.key));
});
test('startup refuses weak, ambiguous or operatorless account lists', async () => {
  for (const list of [
    [],
    [viewer],
    [owner, owner],
    [{ ...owner, key: 'weak' }],
    [owner, { ...viewer, key: owner.key }],
    [owner, { ...viewer, role: 'super' }],
  ])
    await assert.rejects(serve({ users: list }), /account/i);
});
test('only one writer owns the database and unfinished runs become interruption events', async (t) => {
  const { openStore } = await import('../store.js');
  const dir = await mkdtemp(join(tmpdir(), 'lab-recovery-'));
  const path = join(dir, 'test.sqlite');
  let storage = openStore(path);
  t.after(async () => {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  storage.record('qa', 'start', 'interrupted-case');
  assert.throws(() => openStore(path), /exclusively/);
  storage.close();
  storage = openStore(path);
  assert.equal(storage.history().length, 0);
  assert.ok(storage.audit().some((e) => e.runId === 'interrupted-case' && e.action === 'interrupted'));
});
test('the emergency stop works if the report store fails', async (t) => {
  const { createLab } = await import('../engine.js');
  let writable = true;
  const store = {
    record() {
      if (!writable) throw Error('full');
    },
    finish() {
      throw Error('full');
    },
  };
  const lab = await createLab(undefined, store);
  t.after(() => lab.close());
  const run = lab.start({ ...defaults, target: 'slow' }, 'operator');
  writable = false;
  assert.throws(() => lab.control(run.id, 'pause', 'operator'), /full/);
  await lab.control(run.id, 'stop', 'operator');
  const final = lab.snapshot();
  assert.equal(final.pending, 0);
  assert.equal(final.state, 'failed');
  assert.match(final.reason, /could not be saved/);
  assert.equal(final.metrics.pass, null);
  assert.throws(() => lab.start(defaults, 'operator'), /full/);
});

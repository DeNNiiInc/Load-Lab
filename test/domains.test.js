import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../store.js';
import { registry, hostname } from '../domains.js';

test('exact host and delegated reference are validated before issuing a DNS challenge', async (t) => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  const reg = registry(db);
  for (const s of [
    'foo',
    '*.example.org',
    '127.0.0.1',
    'host.local',
    'a..com',
    'https://example.org',
    'host:80',
    'foo.org/x',
    'u@x.co',
    'x'.repeat(64) + '.org',
    'evil.org.',
  ])
    assert.throws(() => hostname(s));
  assert.equal(hostname('Sub.Example.ORG'), 'sub.example.org');
  for (const bad of [
    { kind: 'delegate' },
    { kind: 'delegated', reference: '' },
    { kind: 'owner', reference: 'private data' },
    { kind: 'owner', url: 'x' },
  ])
    await assert.rejects(reg.change('a', { action: 'issue', host: 'example.org', ...bad }));
});
test('only exact active DNS proof verifies and revocation wins a race', async (t) => {
  let now = 10000,
    records = [],
    resolve,
    wait = false;
  const db = openStore(':memory:');
  t.after(() => db.close());
  const reg = registry(db, {
    clock: () => now,
    lookup: async (name) => {
      assert.equal(name, '_load-lab.example.org.');
      if (wait) return new Promise((r) => (resolve = r));
      return records;
    },
  });
  const issue = () =>
    reg.change('a', { action: 'issue', host: 'example.org', kind: 'delegated', reference: 'OPS-12' });
  let a = await issue();
  const act = (action, id = a.id) => reg.change('a', { action, id });
  records = [[a.value + 'x']];
  assert.equal((await act('check')).state, 'pending');
  await assert.rejects(act('check'), /wait/i);
  now += 11000;
  records = [[a.value.slice(0, 12), a.value.slice(12)]];
  assert.equal((await act('check')).state, 'verified');
  assert.equal(reg.list(false)[0].value, undefined);
  now += 86400001;
  assert.equal(reg.list(true)[0].state, 'expired');
  await assert.rejects(act('check'), /expired/);
  const old = a;
  a = await issue();
  assert.notEqual(old.value, a.value);
  await assert.rejects(act('check', old.id));
  wait = true;
  const checking = act('check');
  await act('revoke');
  resolve([[a.value]]);
  await assert.rejects(checking);
  assert.equal(reg.list(true)[0].state, 'revoked');
  assert.ok(!JSON.stringify(db.audit()).includes(a.value));
});
test('a full registry retains active records and reclaims the oldest inactive slot', async (t) => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  let now = 100;
  const reg = registry(db, { clock: () => now++ });
  const issue = (i) =>
    reg.change('operator', { action: 'issue', host: 'customer' + i + '.example.org', kind: 'owner' });
  const rows = [];
  for (let i = 0; i < 100; i++) rows.push(await issue(i));
  await assert.rejects(issue(100), /limit/);
  for (const { id } of rows) await reg.change('operator', { action: 'revoke', id });
  await issue(100);
  assert.equal(reg.list().length, 100);
  assert.ok(!reg.list().some((r) => r.id === rows[0].id));
  assert.ok(db.audit().some((r) => r.runId === rows[0].id && r.action.startsWith('domain.revoked')));
  now += 3600001;
  await issue(101);
  assert.equal(reg.list().length, 100);
});
test('a failed recheck revokes the observation and requires a new challenge', async (t) => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  let now = 500,
    value;
  const reg = registry(db, { clock: () => now, lookup: async () => [[value]] });
  const issue = () => reg.change('operator', { action: 'issue', host: 'example.org', kind: 'owner' });
  const row = await issue();
  value = row.value;
  const check = () => reg.change('operator', { action: 'check', id: row.id });
  assert.equal((await check()).state, 'verified');
  now += 11000;
  value = 'removed';
  assert.equal((await check()).state, 'revoked');
  await assert.rejects(check(), /revoked/);
  assert.notEqual((await issue()).value, row.value);
});

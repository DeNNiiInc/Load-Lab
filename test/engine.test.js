import test from 'node:test';
import assert from 'node:assert/strict';
import { patterns, validate, defaults, usersAt, summarize } from '../model.js';
import { createLab } from '../engine.js';
import { setTimeout as wait } from 'node:timers/promises';

test('closed schema, routes and workload limits', () => {
  assert.deepEqual(validate(defaults), defaults);
  for (const [key, max] of Object.entries({
    users: 12,
    duration: 60,
    think: 3000,
    budget: 2000,
    tolerance: 100,
  })) {
    for (const value of [-1, 0.1, null, '5', max + 1, Infinity, ...(key === 'tolerance' ? [] : [0])])
      assert.throws(() => validate({ ...defaults, [key]: value }));
    assert.equal(validate({ ...defaults, [key]: max })[key], max);
  }
  for (const patch of [
    { target: 'https://invalid.example' },
    { url: '/' },
    { method: 'TRACE' },
    { assets: 1 },
    { pattern: 'missing' },
    { target: 'app', method: 'POST' },
    { method: 'POST', browse: true },
    { users: undefined },
  ])
    assert.throws(() => validate({ ...defaults, ...patch }));
  assert.throws(() => validate(null));
});

test('the preview and scheduler share deterministic integer users', () => {
  assert.deepEqual(patterns, { steady: 'Steady', ramp: 'Ramp up', burst: 'Burst', random: 'Random' });
  for (const pattern of ['steady', 'burst', 'ramp', 'random']) {
    const c = { ...defaults, pattern, users: 12 };
    const values = Array.from({ length: 100 }, (_, i) => usersAt(c, i / 100));
    assert.ok(values.every((n) => Number.isInteger(n) && n >= 1 && n <= 12));
    assert.equal(new Set(values).size === 1, pattern === 'steady');
    if (pattern === 'ramp') assert.ok(values.every((n, i) => i === 0 || n >= values[i - 1]));
    assert.equal(Math.max(...values), 12);
  }
});

test('nearest ranks, bytes, errors and cancellations reconcile', () => {
  const data = [200, 204, 404, 503, 'timeout', 'network', 'cancelled'].map((status, i) => ({
    status,
    ms: i + 1,
    bytes: 5,
  }));
  const m = summarize(data, 2000, defaults);
  assert.deepEqual(
    [m.pages, m.pageAvg, m.errors['4xx'], m.errors['5xx'], m.errors.timeout, m.errors.network],
    [0, null, 1, 1, 1, 1],
  );
  assert.deepEqual(
    [m.total, m.ok, m.failed, m.cancelled, m.bytes, m.p50, m.p95, m.p99, m.rps, m.pass],
    [6, 2, 4, 1, 30, 3, 6, 6, 3, false],
  );
  assert.equal(summarize([], 0, defaults).pass, null);
  assert.equal(summarize(data.slice(0, 2), 1000, defaults).pass, true);
});

test('pause freezes time, stop drains once and rejects stale commands', async (t) => {
  const lab = await createLab();
  t.after(() => lab.close());
  const run = lab.start({ ...defaults, target: 'slow' });
  assert.throws(() => lab.start(defaults));
  await wait(110);
  lab.control(run.id, 'pause');
  const held = lab.snapshot();
  assert.throws(() => lab.control(run.id, 'pause'));
  await wait(100);
  assert.equal(lab.snapshot().elapsed, held.elapsed);
  lab.control(run.id, 'resume');
  await lab.control(run.id, 'stop');
  const done = lab.snapshot();
  assert.equal(done.state, 'stopped');
  assert.ok(done.metrics.cancelled > 0);
  assert.equal(done.pending, 0);
  assert.equal(done.metrics.pass, null);
  assert.throws(() => lab.control(run.id, 'resume'));
  const next = lab.start(defaults);
  assert.throws(() => lab.control(run.id, 'stop'));
  await lab.control(next.id, 'stop');
  assert.equal(lab.history.length, 2);
});

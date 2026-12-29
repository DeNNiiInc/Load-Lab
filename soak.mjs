import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { defaults } from './model.js';
import { serve } from './proxy-server.js';

const app = await serve();
try {
  const config = { ...defaults, pattern: 'steady', duration: 60, users: 12, think: 100, assets: true };
  const { origin } = app;
  const headers = { authorization: 'Bearer ' + app.accessKey };
  const start = await fetch(origin + '/api/runs', {
    method: 'POST',
    body: JSON.stringify(config),
    headers: { ...headers, origin, 'Content-Type': 'application/json', 'X-Load-Lab': 'dashboard' },
  });
  assert.equal(start.status, 201);
  const initial = await start.json();
  let previous = 0;
  for (let i = 0; i < 66; i++) {
    await wait(1000);
    const response = await fetch(origin + '/api/status', { headers, signal: AbortSignal.timeout(3000) });
    const { run: r } = await response.json();
    assert.equal(r.id, initial.id);
    assert.ok(r.pending <= 12);
    assert.ok(r.metrics.total >= previous);
    previous = r.metrics.total;
    assert.equal(r.metrics.total + r.metrics.cancelled, r.samples.length);
    if (r.state === 'running') continue;
    assert.equal(r.state, 'completed');
    assert.equal(r.elapsed, 60000);
    assert.equal(r.pending, 0);
    assert.equal(r.metrics.failed, 0);
    assert.ok(r.samples.length <= 1200 && r.metrics.total > 0);
    assert.equal(new Set(r.samples.map((s) => s.seq)).size, r.samples.length);
    assert.equal(r.metrics.assets, r.samples.filter((s) => s.asset && s.status === 200).length);
    assert.equal(r.metrics.pass, true);
    await mkdir('test-results', { recursive: true });
    await writeFile('test-results/soak.json', JSON.stringify(r, null, 2));
    console.log(JSON.stringify(r.metrics));
    break;
  }
  assert.ok(previous > 0);
  assert.equal((await (await fetch(origin + '/api/history', { headers })).json())[0]?.state, 'completed');
} finally {
  await app.close();
}

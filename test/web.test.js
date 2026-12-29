import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { serve } from '../proxy-server.js';
import { createLab } from '../engine.js';
import { defaults } from '../model.js';

async function boot(t) {
  const app = await serve();
  t.after(() => app.close());
  const { origin } = app;
  const auth = { authorization: 'Bearer ' + app.accessKey };
  const headers = { ...auth, 'content-type': 'application/json', 'x-load-lab': 'dashboard', origin };
  const get = (path) => fetch(origin + path, { headers: auth, signal: AbortSignal.timeout(3000) });
  const post = (path, body, extra = {}) =>
    fetch(origin + '/api/' + path, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
  return { origin, get, post };
}

test('only UI assets are served, errors terminate, origin and body checks precede dispatch', async (t) => {
  const { get, post, origin } = await boot(t);
  for (const path of ['/', '/styles.css', '/mark.svg', '/script.js', '/model.js', '/health']) {
    const res = await get(path);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  }
  for (const path of [
    '/missing',
    '/deploy-config.json',
    '/.git/config',
    '/package.json',
    '/worker.js',
    '/engine.js',
    '/api/other',
  ])
    assert.equal((await get(path)).status, 404);
  const host = await new Promise((resolve, reject) =>
    http
      .get(origin, { headers: { host: 'invalid.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
      .on('error', reject),
  );
  assert.equal(host, 403);
  assert.equal((await post('runs', defaults, { origin: 'https://invalid.example' })).status, 403);
  assert.equal((await post('runs', defaults, { 'x-load-lab': '' })).status, 403);
  assert.equal((await post('runs', defaults, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post('runs', 'x'.repeat(3000))).status, 413);
  assert.equal((await post('runs', '{')).status, 400);
  assert.equal((await post('runs', { ...defaults, target: 'app', browse: false })).status, 400);
  assert.equal((await post('runs', { ...defaults, targetUrl: 'https://invalid.example' })).status, 400);
  assert.equal((await (await get('/api/status')).json()).run, null);
});

test('start races, overlapping controls and history retain only settled runs', async (t) => {
  const { get, post } = await boot(t);
  const result = await Promise.all([post('runs', defaults), post('runs', defaults)]);
  assert.deepEqual(result.map((r) => r.status).sort(), [201, 409]);
  const run = await result.find((r) => r.status === 201).json();
  const route = 'runs/' + run.id + '/';
  assert.equal((await post(route + 'resume', {})).status, 409);
  const paused = await (await post(route + 'pause', {})).json();
  assert.equal(paused.state, 'paused');
  assert.equal((await post(route + 'pause', {})).status, 409);
  await post(route + 'resume', {});
  const stopped = await (await post(route + 'stop', {})).json();
  assert.equal(stopped.pending, 0);
  assert.deepEqual(await (await get('/api/history')).json(), [stopped]);
  for (let i = 0; i < 21; i++) {
    const r = await (await post('runs', defaults)).json();
    await post('runs/' + r.id + '/stop', {});
  }
  const h = await (await get('/api/history')).json();
  assert.equal(h.length, 20);
  assert.ok(!h.some((r) => r.id === run.id));
});

async function settled(lab) {
  for (let i = 0; i < 100; i++) {
    if (lab.history.length) return lab.history[0];
    await wait(50);
  }
  assert.fail('run missed its deadline');
}

test('all fixture visits and assets count within the same request ceiling', async (t) => {
  const lab = await createLab();
  t.after(() => lab.close());
  lab.start({ ...defaults, users: 12, think: 100, duration: 2, assets: true, pattern: 'steady' });
  const r = await settled(lab);
  assert.equal(r.state, 'completed');
  assert.equal(r.elapsed, 2000);
  assert.ok(r.samples.length > 12 && r.samples.length <= 40);
  assert.ok(r.metrics.assets > 0);
  assert.ok(r.metrics.pages > 0 && r.metrics.pageAvg > 0);
  assert.equal(r.metrics.total + r.metrics.cancelled, r.samples.length);
  assert.equal(r.metrics.ok, r.metrics.total);
  assert.equal(r.pending, 0);
});

test('the real HTTP fixture accepts the four non-GET methods with no browsing', async (t) => {
  const lab = await createLab();
  t.after(() => lab.close());
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const { id } = lab.start({ ...defaults, method, browse: false });
    for (let i = 0; i < 50 && !lab.snapshot().metrics.ok; i++) await wait(20);
    await lab.control(id, 'stop');
    assert.ok(lab.snapshot().metrics.ok);
    assert.ok(lab.snapshot().samples.every((s) => s.path === '/'));
  }
});

async function local(t, handler) {
  const app = http.createServer(handler).listen(0, '127.0.0.1');
  await once(app, 'listening');
  const lab = await createLab(app.address().port);
  t.after(async () => {
    await lab.close();
    app.closeAllConnections();
    app.close();
  });
  lab.start({ ...defaults, target: 'app', browse: false, users: 1, duration: 2, think: 100 });
  return lab;
}
test('missing opt-in stops after one HEAD', async (t) => {
  const seen = [];
  const lab = await local(t, (req, res) => {
    seen.push(req.method);
    res.end();
  });
  assert.equal((await settled(lab)).state, 'failed');
  assert.deepEqual(seen, ['HEAD']);
});
test('withdrawn permission stops the run and redirects never leave the permitted path', async (t) => {
  const seen = [];
  const lab = await local(t, (req, res) => {
    seen.push(req.method + ' ' + req.url);
    if (seen.length < 4) res.setHeader('X-Load-Lab', 'allow');
    if (seen.length === 2) res.writeHead(302, { Location: '/other' });
    if (seen.length === 3) res.write('x'.repeat(300000));
    res.end();
  });
  const r = await settled(lab);
  assert.equal(r.state, 'failed');
  assert.deepEqual(seen, ['HEAD /', 'GET /', 'GET /', 'GET /']);
  assert.deepEqual(
    r.samples.map((s) => s.status),
    [302, 'oversize', 'network'],
  );
  assert.equal(r.metrics.errors['3xx'], 1);
});
test('opted-in local site completes even with socket failures', async (t) => {
  let count = 0;
  const lab = await local(t, (req, res) => {
    res.setHeader('X-Load-Lab', 'allow');
    if (++count === 3) req.socket.destroy();
    else res.end('hello');
  });
  const r = await settled(lab);
  assert.equal(r.state, 'completed');
  assert.equal(r.metrics.errors.network, 1);
  assert.ok(r.metrics.ok > 0);
  assert.equal(r.metrics.bytes, r.metrics.ok * 5);
});
test('shutdown drains outstanding work and prevents new starts', async () => {
  const lab = await createLab();
  lab.start({ ...defaults, target: 'slow' });
  await lab.close();
  assert.equal(lab.snapshot().pending, 0);
  assert.throws(() => lab.start(defaults));
});

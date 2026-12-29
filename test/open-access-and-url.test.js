import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../proxy-server.js';
import { openStore } from '../store.js';

test('openAccess serves /api/status without Authorization and hides domain verification', async (t) => {
  const app = await serve({ openAccess: true });
  t.after(() => app.close());

  const res = await fetch(app.origin + '/api/status');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.openAccess, true);
  assert.equal(body.domainVerificationEnabled, false);
  assert.equal(body.version, '2.3.2');
  assert.equal(body.identity.role, 'org_admin');
});

test('two non-exclusive WAL stores open and write the same SQLite file concurrently', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loadlab-wal-'));
  const dbPath = join(dir, 'reports.sqlite');
  const s1 = openStore(dbPath, null, null, { exclusive: false });
  const s2 = openStore(dbPath, null, null, { exclusive: false });
  t.after(() => {
    try { s1.close(); } catch {}
    try { s2.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });

  s1.record('actor-one', 'note-1');
  s2.record('actor-two', 'note-2');

  const actions = s1.audit({ limit: 50 }).map((r) => r.action);
  assert.ok(actions.includes('note-1'));
  assert.ok(actions.includes('note-2'));
});

test('POST /api/analyze-url follows redirects, measures single visit, and validates schemes', async (t) => {
  const target = http.createServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { Location: '/final' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      Server: 'TestServer/1.0',
      'Cache-Control': 'no-cache',
    });
    res.end('<html><body>Hello Load Lab</body></html>');
  });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  const targetPort = target.address().port;

  const app = await serve({ openAccess: true });
  t.after(async () => {
    await app.close();
    target.close();
  });

  const headers = {
    origin: app.origin,
    'x-load-lab': 'dashboard',
    'content-type': 'application/json',
  };

  // Valid redirect chain
  const okRes = await fetch(app.origin + '/api/analyze-url', {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: `http://127.0.0.1:${targetPort}/start` }),
  });
  assert.equal(okRes.status, 200);
  const probe = await okRes.json();
  assert.equal(probe.status, 200);
  assert.equal(probe.redirects, 1);
  assert.equal(probe.origin, `http://127.0.0.1:${targetPort}`);
  assert.equal(probe.finalUrl, `http://127.0.0.1:${targetPort}/final`);
  assert.equal(probe.contentType, 'text/html');
  assert.equal(probe.server, 'TestServer/1.0');
  assert.ok(probe.ttfbMs >= 1);
  assert.ok(probe.loadMs >= probe.ttfbMs);
  assert.ok(probe.bytes > 0);
  assert.equal(probe.provenance, 'single_visit_probe');
  assert.equal(probe.truncated, false);

  // Reject invalid schemes
  for (const badUrl of ['file:///etc/passwd', 'ftp://example.com', 'http://user:pass@example.com']) {
    const badRes = await fetch(app.origin + '/api/analyze-url', {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: badUrl }),
    });
    assert.equal(badRes.status, 400, `expected 400 for ${badUrl}`);
  }
});

test('POST /api/local-app connects opted-in loopback app, rejects public URLs and missing opt-in, and disconnects', async (t) => {
  const optedIn = http.createServer((req, res) => {
    res.writeHead(200, { 'X-Load-Lab': 'allow' });
    res.end('ok');
  });
  const noHeader = http.createServer((req, res) => {
    res.writeHead(200);
    res.end('nope');
  });
  optedIn.listen(0, '127.0.0.1');
  noHeader.listen(0, '127.0.0.1');
  await Promise.all([once(optedIn, 'listening'), once(noHeader, 'listening')]);
  const okPort = optedIn.address().port;
  const denyPort = noHeader.address().port;

  const app = await serve({ openAccess: true });
  t.after(async () => {
    await app.close();
    optedIn.close();
    noHeader.close();
  });

  const headers = {
    origin: app.origin,
    'x-load-lab': 'dashboard',
    'content-type': 'application/json',
  };

  // Reject public hosts
  for (const pub of ['https://example.com', 'http://example.com:8080', 'http://10.0.0.1:8080']) {
    const r = await fetch(app.origin + '/api/local-app', {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: pub }),
    });
    assert.equal(r.status, 400, `expected 400 for ${pub}`);
  }

  // Reject loopback without X-Load-Lab: allow
  const denied = await fetch(app.origin + '/api/local-app', {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: `http://127.0.0.1:${denyPort}` }),
  });
  assert.equal(denied.status, 400);

  // Connect opted-in loopback server
  const conn = await fetch(app.origin + '/api/local-app', {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: `http://localhost:${okPort}` }),
  });
  assert.equal(conn.status, 200);
  const connJson = await conn.json();
  assert.equal(connJson.appPort, okPort);
  assert.equal(connJson.optInVerified, true);

  const st1 = await (await fetch(app.origin + '/api/status')).json();
  assert.equal(st1.appPort, okPort);

  // Disconnect
  const disc = await fetch(app.origin + '/api/local-app', {
    method: 'POST',
    headers,
    body: JSON.stringify({ url: '' }),
  });
  assert.equal(disc.status, 200);
  assert.equal((await disc.json()).appPort, null);
  const st2 = await (await fetch(app.origin + '/api/status')).json();
  assert.equal(st2.appPort, null);
});

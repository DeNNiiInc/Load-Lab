import test from 'node:test';
import assert from 'node:assert/strict';
import { serve } from '../proxy-server.js';
import { defaults } from '../model.js';
import { redact } from '../observability.js';

test('structured logger redacts bearer tokens, hex keys, and sensitive field names', () => {
  const cleaned = redact({
    authorization: 'Bearer abcdef123456',
    note: 'key was 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    msg: 'Bearer secret-token leaked',
    nested: { password: 'pw', safe: 'ok' },
  });
  assert.equal(cleaned.authorization, '[REDACTED]');
  assert.ok(!cleaned.note.includes('0123456789abcdef'));
  assert.ok(!cleaned.msg.includes('secret-token'));
  assert.equal(cleaned.nested.password, '[REDACTED]');
  assert.equal(cleaned.nested.safe, 'ok');
});

test('/health, /ready, Prometheus metrics, traces, audit verify, and Idempotency-Key work', async (t) => {
  const logs = [];
  const app = await serve({ logStream: (line) => logs.push(JSON.parse(line)) });
  t.after(() => app.close());
  const headers = {
    origin: app.origin,
    authorization: 'Bearer ' + app.accessKey,
    'x-load-lab': 'dashboard',
    'content-type': 'application/json',
  };

  const health = await fetch(app.origin + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).version, '2.3.2');

  const ready = await fetch(app.origin + '/ready');
  assert.equal(ready.status, 200);
  const readyBody = await ready.json();
  assert.equal(readyBody.status, 'ready');
  assert.equal(readyBody.schemaVersion, 2);

  // Idempotency-Key deduplicates retried run starts
  const r1 = await fetch(app.origin + '/api/runs', {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': 'req-12345' },
    body: JSON.stringify(defaults),
  });
  assert.equal(r1.status, 201);
  const run1 = await r1.json();

  const r2 = await fetch(app.origin + '/api/runs', {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': 'req-12345' },
    body: JSON.stringify(defaults),
  });
  assert.equal(r2.status, 200);
  const run2 = await r2.json();
  assert.equal(run2.id, run1.id);

  await fetch(app.origin + `/api/runs/${run1.id}/stop`, { method: 'POST', headers, body: '{}' });

  // Enhanced metrics & Prometheus text
  const metrics = await (await fetch(app.origin + '/api/metrics', { headers })).json();
  assert.ok(metrics.runtime?.memory?.rssBytes > 0);
  assert.ok(metrics.runtime?.http?.requestsTotal >= 3);

  const promRes = await fetch(app.origin + '/api/metrics/prometheus', { headers });
  assert.equal(promRes.status, 200);
  assert.match(promRes.headers.get('content-type'), /text\/plain/);
  const promText = await promRes.text();
  assert.match(promText, /loadlab_storage_healthy 1/);
  assert.match(promText, /loadlab_http_requests_total/);

  // Traces ring buffer
  const traces = await (await fetch(app.origin + '/api/telemetry/traces?limit=10', { headers })).json();
  assert.ok(Array.isArray(traces) && traces.length > 0);
  assert.ok(traces[0].traceId && traces[0].name);

  // Audit verify endpoint
  const verify = await (await fetch(app.origin + '/api/audit/verify', { headers })).json();
  assert.equal(verify.ok, true);
  assert.ok(verify.auditCount >= 1);

  assert.ok(logs.some((l) => l.msg === 'server_ready'));
});

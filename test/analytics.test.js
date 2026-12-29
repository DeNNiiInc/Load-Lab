import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availabilitySummary,
  buildTrend,
  classifyProvenance,
  compareRuns,
  correlateTelemetry,
  generateRecommendations,
  latencyHistogram,
  pathBreakdown,
  parseServerTelemetry,
  renderExecutiveReport,
} from '../analytics.js';
import { analyzeObservationBottlenecks, readObservation, readWaterfall } from '../insights.js';

const baseRun = {
  id: '00000000-0000-0000-0000-000000000001',
  actor: 'operator',
  state: 'completed',
  started: '2026-12-29T00:00:00.000Z',
  config: { target: 'store', pattern: 'steady', users: 4, duration: 10, budget: 200, tolerance: 1 },
  metrics: {
    total: 100,
    ok: 100,
    failed: 0,
    cancelled: 1,
    bytes: 50000,
    p50: 80,
    p95: 120,
    p99: 150,
    avg: 85,
    rps: 10,
    errors: { '3xx': 0, '4xx': 0, '5xx': 0, timeout: 0, network: 0, oversize: 0 },
    pass: true,
  },
  samples: [
    { path: '/', status: 200, ms: 40, bytes: 500 },
    { path: '/catalog', status: 200, ms: 90, bytes: 500 },
    { path: '/cart', status: 200, ms: 120, bytes: 500 },
    { path: '/cart', status: 'cancelled', ms: 10, bytes: 0 },
  ],
};

const regressRun = {
  ...baseRun,
  id: '00000000-0000-0000-0000-000000000002',
  started: '2026-12-29T01:00:00.000Z',
  metrics: {
    ...baseRun.metrics,
    ok: 95,
    failed: 5,
    p50: 150,
    p95: 260,
    p99: 600,
    avg: 180,
    errors: { '3xx': 0, '4xx': 0, '5xx': 3, timeout: 2, network: 0, oversize: 0 },
    pass: false,
  },
};

test('provenance, histogram, path breakdown, availability, and trends compute accurately', () => {
  assert.equal(classifyProvenance(baseRun).code, 'synthetic_fixture');
  assert.equal(classifyProvenance({ config: { target: 'app' } }).code, 'opted_in_local_app');

  const hist = latencyHistogram(baseRun.samples);
  assert.equal(hist[0].count, 1); // 40ms
  assert.equal(hist[1].count, 1); // 90ms
  assert.equal(hist[2].count, 1); // 120ms
  assert.equal(hist.reduce((a, b) => a + b.count, 0), 3); // cancelled excluded

  const paths = pathBreakdown(baseRun.samples);
  assert.equal(paths.length, 3);
  assert.equal(paths.find((p) => p.path === '/cart').count, 1);

  assert.deepEqual(availabilitySummary(regressRun.metrics), {
    availabilityPct: 95,
    errorRatePct: 5,
    sloPass: false,
  });

  const trend = buildTrend([regressRun, baseRun]);
  assert.deepEqual(
    trend.map((t) => t.id),
    [baseRun.id, regressRun.id],
  );
});

test('comparison detects regressions and improvements and generates recommendations', () => {
  const reg = compareRuns(baseRun, regressRun);
  assert.equal(reg.verdict, 'regression');
  assert.ok(reg.metrics.p95.delta === 140);
  assert.ok(reg.reasons.length >= 2);

  const imp = compareRuns(regressRun, baseRun);
  assert.equal(imp.verdict, 'improved');

  const recs = generateRecommendations(regressRun, reg, { maxCpuPct: 92, maxMemoryPct: 88, maxEventLoopMs: 120 });
  assert.ok(recs.some((r) => r.title.includes('P95')));
  assert.ok(recs.some((r) => r.title.includes('CPU')));
  assert.ok(recs.some((r) => r.title.includes('Event-loop')));
});

test('telemetry parsing supports JSON/CSV and correlates cleanly', () => {
  const jsonSamples = parseServerTelemetry([
    { timestamp: '2026-12-29T00:00:02Z', cpuPct: 84, memoryPct: 60, dbLatencyMs: 140 },
    { timestamp: '2026-12-29T00:00:01Z', cpuPct: 45, memoryPct: 58, eventLoopMs: 70 },
  ]);
  assert.equal(jsonSamples.length, 2);
  assert.ok(Date.parse(jsonSamples[0].timestamp) < Date.parse(jsonSamples[1].timestamp));

  const csvSamples = parseServerTelemetry(
    'timestamp,cpuPct,memoryPct\n2026-12-29T00:00:01Z,72,50\n2026-12-29T00:00:02Z,88,61',
    'csv',
  );
  assert.equal(csvSamples.length, 2);
  const corr = correlateTelemetry(regressRun, jsonSamples);
  assert.equal(corr.maxCpuPct, 84);
  assert.ok(corr.findings.length >= 2);
});

test('executive HTML report escapes untrusted input and keeps zero external resources', () => {
  const html = renderExecutiveReport(baseRun, {
    meta: { releaseTag: 'v2.3.0', notes: '<script>alert(1)</script>', isBaseline: true },
    branding: { displayName: 'Acme & Co <Perf>', primaryColor: '#123456', footerNote: 'Internal use' },
  });
  assert.ok(html.includes('Acme &amp; Co &lt;Perf&gt;'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('Synthetic local fixture'));
  assert.ok(!/https?:\/\//i.test(html));
});

test('sanitized HAR waterfall strips URLs/secrets and flags TTFB bottlenecks', () => {
  const har = {
    log: {
      pages: [{ id: 'p1', startedDateTime: '2026-12-29T00:00:00Z', pageTimings: { onLoad: 2000 } }],
      entries: [
        {
          pageref: 'p1',
          _resourceType: 'document',
          startedDateTime: '2026-12-29T00:00:00Z',
          time: 1000,
          request: { url: 'https://secret.example/private?token=TOPSECRET' },
          response: { status: 200, _transferSize: 5000, content: { mimeType: 'text/html' } },
        },
        {
          pageref: 'p1',
          _resourceType: 'script',
          startedDateTime: '2026-12-29T00:00:01Z',
          time: 600,
          request: { url: 'https://secret.example/app.js?key=ABC' },
          response: { status: 200, _transferSize: 150000, content: { mimeType: 'text/javascript' } },
        },
      ],
    },
  };
  const obs = readObservation(har);
  assert.equal(JSON.stringify(obs).includes('TOPSECRET'), false);
  const wf = readWaterfall(har);
  assert.equal(wf.length, 2);
  assert.equal(JSON.stringify(wf).includes('TOPSECRET'), false);
  assert.equal(JSON.stringify(wf).includes('secret.example'), false);

  const bottlenecks = analyzeObservationBottlenecks({
    loadMs: 5000,
    ttfbMs: 3200,
    resourceP95: 700,
    knownBytes: 2 * 1024 * 1024,
    knownSizes: 10,
  });
  assert.ok(bottlenecks.some((b) => b.title.includes('TTFB')));
  assert.ok(bottlenecks.some((b) => b.title.includes('Slow tail')));
  assert.ok(bottlenecks.some((b) => b.title.includes('Heavy page')));
});

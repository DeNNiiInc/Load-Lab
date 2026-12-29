// Isomorphic analytics & reporting helpers shared by Node server and browser dashboard.

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function classifyProvenance(run) {
  if (!run) {
    return {
      code: 'offline_mathematical_estimate',
      label: 'Offline estimate',
      warning: 'Arithmetic estimate only; cannot establish production capacity.',
    };
  }
  if (run.config?.target === 'app') {
    return {
      code: 'opted_in_local_app',
      label: 'Measured · local opted-in app',
      warning: 'Measured against an opted-in loopback HTTP application. Does not establish public-site capacity.',
    };
  }
  return {
    code: 'synthetic_fixture',
    label: 'Synthetic local fixture',
    warning: 'Measured against Load Lab’s built-in loopback fixture. Does not reflect production infrastructure.',
  };
}

const BUCKETS = [
  { id: '0-50', label: '0–50 ms', min: 0, max: 50 },
  { id: '50-100', label: '50–100 ms', min: 50, max: 100 },
  { id: '100-250', label: '100–250 ms', min: 100, max: 250 },
  { id: '250-500', label: '250–500 ms', min: 250, max: 500 },
  { id: '500-1000', label: '500–1000 ms', min: 500, max: 1000 },
  { id: '1000+', label: '>1000 ms', min: 1000, max: Infinity },
];

export function latencyHistogram(samples = []) {
  const completed = samples.filter((s) => s && s.status !== 'cancelled' && Number.isFinite(s.ms));
  const counts = BUCKETS.map((b) => ({ id: b.id, label: b.label, count: 0, pct: 0 }));
  for (const s of completed) {
    const ms = s.ms;
    const idx =
      ms <= 50 ? 0 : ms <= 100 ? 1 : ms <= 250 ? 2 : ms <= 500 ? 3 : ms <= 1000 ? 4 : 5;
    counts[idx].count++;
  }
  const total = completed.length;
  for (const c of counts) {
    c.pct = total ? +((c.count * 100) / total).toFixed(1) : 0;
  }
  return counts;
}

export function pathBreakdown(samples = []) {
  const groups = new Map();
  for (const s of samples) {
    if (!s || s.status === 'cancelled') continue;
    const key = String(s.path || '/');
    let group = groups.get(key);
    if (!group) {
      group = { path: key, count: 0, ok: 0, failed: 0, bytes: 0, times: [] };
      groups.set(key, group);
    }
    group.count++;
    group.bytes += Number(s.bytes) || 0;
    if (Number.isFinite(s.ms)) group.times.push(s.ms);
    if (typeof s.status === 'number' && s.status >= 200 && s.status < 300) group.ok++;
    else group.failed++;
  }
  return [...groups.values()]
    .map((g) => {
      g.times.sort((a, b) => a - b);
      const n = g.times.length;
      return {
        path: g.path,
        count: g.count,
        ok: g.ok,
        failed: g.failed,
        bytes: g.bytes,
        avg: n ? Math.round(g.times.reduce((a, b) => a + b, 0) / n) : null,
        p95: n ? g.times[Math.ceil(n * 0.95) - 1] : null,
      };
    })
    .sort((a, b) => b.count - a.count);
}

export function availabilitySummary(metrics = {}) {
  const total = Number(metrics.total) || 0;
  const ok = Number(metrics.ok) || 0;
  const failed = Number(metrics.failed) || 0;
  if (!total) {
    return { availabilityPct: null, errorRatePct: null, sloPass: metrics.pass ?? null };
  }
  return {
    availabilityPct: +((ok * 100) / total).toFixed(3),
    errorRatePct: +((failed * 100) / total).toFixed(2),
    sloPass: metrics.pass ?? null,
  };
}

function metricDelta(base, cand) {
  if (base == null || cand == null) return { baseline: base ?? null, candidate: cand ?? null, delta: null, pct: null };
  const delta = +(cand - base).toFixed(3);
  const pct = base !== 0 ? +(((cand - base) * 100) / Math.abs(base)).toFixed(1) : cand === 0 ? 0 : null;
  return { baseline: base, candidate: cand, delta, pct };
}

export function compareRuns(baseline, candidate, thresholds = {}) {
  if (!baseline?.metrics || !candidate?.metrics) {
    throw Error('Both baseline and candidate runs must contain metrics.');
  }
  const p95WarnPct = thresholds.p95WarnPct ?? 10;
  const p95RegressPct = thresholds.p95RegressPct ?? 20;
  const errWarnPts = thresholds.errWarnPts ?? 1;
  const errRegressPts = thresholds.errRegressPts ?? 2;

  const baseAvail = availabilitySummary(baseline.metrics);
  const candAvail = availabilitySummary(candidate.metrics);
  const metrics = {
    p50: metricDelta(baseline.metrics.p50, candidate.metrics.p50),
    p95: metricDelta(baseline.metrics.p95, candidate.metrics.p95),
    p99: metricDelta(baseline.metrics.p99, candidate.metrics.p99),
    avg: metricDelta(baseline.metrics.avg, candidate.metrics.avg),
    rps: metricDelta(baseline.metrics.rps, candidate.metrics.rps),
    errorRatePct: metricDelta(baseAvail.errorRatePct, candAvail.errorRatePct),
    availabilityPct: metricDelta(baseAvail.availabilityPct, candAvail.availabilityPct),
    bytes: metricDelta(baseline.metrics.bytes, candidate.metrics.bytes),
    cancelled: metricDelta(baseline.metrics.cancelled, candidate.metrics.cancelled),
  };

  const reasons = [];
  let severity = 0; // -1 improved, 0 stable, 1 warning, 2 regression
  if (metrics.p95.pct != null) {
    if (metrics.p95.pct >= p95RegressPct) {
      severity = Math.max(severity, 2);
      reasons.push(`P95 latency increased by ${metrics.p95.pct}% (${metrics.p95.baseline} ms → ${metrics.p95.candidate} ms).`);
    } else if (metrics.p95.pct >= p95WarnPct) {
      severity = Math.max(severity, 1);
      reasons.push(`P95 latency rose by ${metrics.p95.pct}% (${metrics.p95.baseline} ms → ${metrics.p95.candidate} ms).`);
    } else if (metrics.p95.pct <= -p95WarnPct) {
      if (severity === 0) severity = -1;
      reasons.push(`P95 latency improved by ${Math.abs(metrics.p95.pct)}% (${metrics.p95.baseline} ms → ${metrics.p95.candidate} ms).`);
    }
  }
  if (metrics.errorRatePct.delta != null) {
    if (metrics.errorRatePct.delta >= errRegressPts) {
      severity = Math.max(severity, 2);
      reasons.push(`Error rate increased by ${metrics.errorRatePct.delta} percentage points.`);
    } else if (metrics.errorRatePct.delta >= errWarnPts) {
      severity = Math.max(severity, 1);
      reasons.push(`Error rate rose by ${metrics.errorRatePct.delta} percentage points.`);
    } else if (metrics.errorRatePct.delta <= -errWarnPts) {
      if (severity === 0) severity = -1;
      reasons.push(`Error rate improved by ${Math.abs(metrics.errorRatePct.delta)} percentage points.`);
    }
  }
  if (candidate.metrics.pass === false && baseline.metrics.pass === true) {
    severity = 2;
    reasons.push('Candidate failed configured pass criteria while baseline passed.');
  }

  const verdict =
    severity === 2 ? 'regression' : severity === 1 ? 'warning' : severity === -1 ? 'improved' : 'stable';
  if (!reasons.length) reasons.push('Latency and error metrics remained within configured tolerances.');

  return {
    baselineId: baseline.id,
    candidateId: candidate.id,
    verdict,
    metrics,
    reasons,
    baselineHistogram: latencyHistogram(baseline.samples),
    candidateHistogram: latencyHistogram(candidate.samples),
  };
}

export function buildTrend(items = []) {
  return items
    .map((entry) => {
      const report = entry.report ?? entry;
      const meta = entry.meta ?? {};
      const avail = availabilitySummary(report.metrics);
      return {
        id: report.id,
        started: report.started,
        target: report.config?.target ?? 'store',
        pattern: report.config?.pattern ?? 'steady',
        releaseTag: meta.releaseTag || '',
        isBaseline: Boolean(meta.isBaseline),
        p50: report.metrics?.p50 ?? null,
        p95: report.metrics?.p95 ?? null,
        p99: report.metrics?.p99 ?? null,
        rps: report.metrics?.rps ?? 0,
        errorRatePct: avail.errorRatePct ?? 0,
        pass: report.metrics?.pass ?? null,
      };
    })
    .sort((a, b) => Date.parse(a.started || 0) - Date.parse(b.started || 0));
}

export function generateRecommendations(run, comparison = null, telemetrySummary = null) {
  const recs = [];
  const m = run?.metrics;
  const c = run?.config;
  if (!m || !c) return recs;

  if (m.total === 0) {
    recs.push({
      severity: 'warn',
      title: 'No completed samples recorded',
      evidence: `State: ${run.state}; cancelled: ${m.cancelled}.`,
      action: 'Run for a longer duration or reduce think time / timeout contention.',
    });
    return recs;
  }

  if (m.p95 != null && m.p95 > c.budget) {
    recs.push({
      severity: 'critical',
      title: 'P95 latency exceeded budget',
      evidence: `Observed P95 ${m.p95} ms vs budget ${c.budget} ms.`,
      action: 'Inspect slowest paths in the breakdown table and review application/database latency.',
    });
  }
  const errorRate = (m.failed * 100) / m.total;
  if (errorRate > c.tolerance) {
    recs.push({
      severity: 'critical',
      title: 'Error rate exceeded threshold',
      evidence: `${m.failed} of ${m.total} requests failed (${errorRate.toFixed(2)}% vs ${c.tolerance}%).`,
      action: 'Check status breakdowns (4xx/5xx/timeout/network) and correlate with server logs.',
    });
  }
  if (m.errors?.timeout > 0) {
    recs.push({
      severity: 'warn',
      title: 'Requests hit the 1,000 ms timeout',
      evidence: `${m.errors.timeout} timeout responses recorded.`,
      action: 'Profile slow upstream dependencies or blocking server work.',
    });
  }
  if (m.p50 && m.p99 && m.p99 > m.p50 * 3) {
    recs.push({
      severity: 'info',
      title: 'Wide tail latency spread',
      evidence: `P99 (${m.p99} ms) is ${(m.p99 / m.p50).toFixed(1)}× median (${m.p50} ms).`,
      action: 'Check for GC pauses, event-loop stalls, or resource contention during peak bursts.',
    });
  }
  if (m.cancelled > 0) {
    recs.push({
      severity: 'info',
      title: 'In-flight requests cancelled at deadline',
      evidence: `${m.cancelled} request(s) were excluded from latency percentiles.`,
      action: 'Account for cancellations separately when interpreting throughput near end-of-run.',
    });
  }
  if (comparison?.verdict === 'regression') {
    recs.push({
      severity: 'critical',
      title: 'Regression detected against baseline',
      evidence: comparison.reasons.join(' '),
      action: 'Compare changed routes, deployment configuration, and resource metrics before releasing.',
    });
  }
  if (telemetrySummary?.maxCpuPct >= 85) {
    recs.push({
      severity: 'warn',
      title: 'High server CPU during imported window',
      evidence: `Peak CPU reached ${telemetrySummary.maxCpuPct}%.`,
      action: 'Evaluate CPU saturation, profiling hot paths, or horizontal capacity.',
    });
  }
  if (telemetrySummary?.maxMemoryPct >= 85) {
    recs.push({
      severity: 'warn',
      title: 'High memory utilisation during imported window',
      evidence: `Peak memory reached ${telemetrySummary.maxMemoryPct}%.`,
      action: 'Inspect heap growth, caching limits, and connection pool bounds.',
    });
  }
  if (telemetrySummary?.maxEventLoopMs >= 100) {
    recs.push({
      severity: 'warn',
      title: 'Event-loop stall observed in telemetry',
      evidence: `Peak event-loop delay reached ${telemetrySummary.maxEventLoopMs} ms.`,
      action: 'Audit synchronous CPU work and large JSON serialization inside request handlers.',
    });
  }
  if (!recs.length) {
    recs.push({
      severity: 'info',
      title: 'All configured criteria satisfied',
      evidence: `P95 ${m.p95} ms · Error rate ${errorRate.toFixed(2)}% · ${m.total} completed requests.`,
      action: 'Tag this run as a baseline for future release comparisons.',
    });
  }
  return recs;
}

function clampMetric(value, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > max) return null;
  return +n.toFixed(2);
}

export function parseServerTelemetry(input, format = 'json') {
  let rows;
  if (format === 'csv') {
    if (typeof input !== 'string' || !input.trim()) throw Error('Telemetry CSV is empty.');
    const lines = input.trim().split(/\r?\n/);
    if (lines.length < 2) throw Error('Telemetry CSV must contain a header row and at least one data row.');
    const headers = lines[0].split(',').map((h) => h.trim());
    rows = lines.slice(1).map((line) => {
      const cols = line.split(',').map((c) => c.trim());
      const obj = {};
      headers.forEach((h, i) => {
        obj[h] = cols[i];
      });
      return obj;
    });
  } else {
    const parsed = typeof input === 'string' ? JSON.parse(input) : input;
    rows = Array.isArray(parsed) ? parsed : parsed?.samples;
  }
  if (!Array.isArray(rows) || !rows.length || rows.length > 500) {
    throw Error('Telemetry must provide 1–500 sample records.');
  }
  const samples = rows.map((r, i) => {
    const ts = r?.timestamp || r?.at || r?.time;
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms)) throw Error(`Invalid timestamp at telemetry row ${i + 1}.`);
    return {
      timestamp: new Date(ms).toISOString(),
      cpuPct: clampMetric(r.cpuPct ?? r.cpu, 100),
      memoryPct: clampMetric(r.memoryPct ?? r.memory, 100),
      eventLoopMs: clampMetric(r.eventLoopMs ?? r.eventLoop, 60000),
      dbLatencyMs: clampMetric(r.dbLatencyMs ?? r.dbLatency, 60000),
      errorRatePct: clampMetric(r.errorRatePct ?? r.errorRate, 100),
    };
  });
  return samples.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
}

export function correlateTelemetry(run, samples = []) {
  const maxOf = (key) => {
    const vals = samples.map((s) => s[key]).filter((v) => v != null);
    return vals.length ? Math.max(...vals) : null;
  };
  const avgOf = (key) => {
    const vals = samples.map((s) => s[key]).filter((v) => v != null);
    return vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2) : null;
  };
  const summary = {
    count: samples.length,
    avgCpuPct: avgOf('cpuPct'),
    maxCpuPct: maxOf('cpuPct'),
    avgMemoryPct: avgOf('memoryPct'),
    maxMemoryPct: maxOf('memoryPct'),
    maxEventLoopMs: maxOf('eventLoopMs'),
    maxDbLatencyMs: maxOf('dbLatencyMs'),
    maxErrorRatePct: maxOf('errorRatePct'),
    findings: [],
  };
  if (summary.maxCpuPct != null && summary.maxCpuPct >= 80 && run?.metrics?.p95 > 200) {
    summary.findings.push('Elevated server CPU coincided with high P95 response latency.');
  }
  if (summary.maxDbLatencyMs != null && summary.maxDbLatencyMs >= 100) {
    summary.findings.push(`Database latency peaked at ${summary.maxDbLatencyMs} ms.`);
  }
  if (summary.maxEventLoopMs != null && summary.maxEventLoopMs >= 50) {
    summary.findings.push(`Event-loop delay peaked at ${summary.maxEventLoopMs} ms.`);
  }
  if (!summary.findings.length) {
    summary.findings.push('No acute resource saturation detected in imported server telemetry.');
  }
  return summary;
}

export function renderExecutiveReport(run, { meta = {}, comparison = null, telemetry = null, branding = {} } = {}) {
  const prov = classifyProvenance(run);
  const avail = availabilitySummary(run.metrics);
  const hist = latencyHistogram(run.samples);
  const paths = pathBreakdown(run.samples);
  const recs = generateRecommendations(run, comparison, telemetry?.summary ?? null);
  const brandName = branding.displayName || 'Beyond Cloud Technology · Load Lab';
  const accent = /^#[0-9a-fA-F]{6}$/.test(branding.primaryColor || '') ? branding.primaryColor : '#006c56';
  const footerNote = branding.footerNote || 'Generated locally by Load Lab v2.3.2. Do not cite synthetic fixture runs as production capacity.';
  const maxBucket = Math.max(1, ...hist.map((b) => b.count));

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Load Lab Executive Report — ${escapeHtml(run.id)}</title>
<style>
  :root { --accent: ${accent}; --ink: #152527; --muted: #526468; --line: #d6dfe0; --bg: #f4f6f7; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 'Segoe UI', system-ui, sans-serif; color: var(--ink); background: var(--bg); padding: 28px; }
  .sheet { max-width: 960px; margin: auto; background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: 32px; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid var(--accent); padding-bottom: 16px; gap: 16px; }
  .brand { color: var(--accent); font-weight: 700; text-transform: uppercase; letter-spacing: 1px; font-size: 12px; }
  h1 { margin: 4px 0; font-size: 26px; }
  h2 { margin: 26px 0 10px; font-size: 16px; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; background: #e4f7ee; color: #005b48; }
  .badge.fail { background: #fdeaea; color: #9c2b25; }
  .notice { margin-top: 14px; padding: 10px 14px; border-left: 4px solid var(--accent); background: #f2f8f6; font-size: 13px; color: var(--muted); }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-top: 18px; }
  .kpi { border: 1px solid var(--line); border-radius: 10px; padding: 12px; }
  .kpi span { display: block; font-size: 12px; color: var(--muted); }
  .kpi strong { display: block; font-size: 22px; margin-top: 2px; font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 13px; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); }
  th { background: #f7f9f9; font-weight: 600; }
  .bar-row { display: grid; grid-template-columns: 95px 1fr 78px; align-items: center; gap: 10px; margin: 6px 0; font-size: 13px; }
  .bar-track { background: #edf2f2; height: 14px; border-radius: 4px; overflow: hidden; }
  .bar-fill { background: var(--accent); height: 100%; }
  ul.recs { margin: 8px 0 0; padding-left: 18px; }
  ul.recs li { margin-bottom: 6px; }
  footer { margin-top: 28px; padding-top: 12px; border-top: 1px solid var(--line); font-size: 12px; color: var(--muted); }
  @media print {
    body { background: #fff; padding: 0; }
    .sheet { border: 0; padding: 0; }
    .no-print { display: none; }
  }
</style>
</head>
<body>
<div class="sheet">
  <div class="head">
    <div>
      <div class="brand">${escapeHtml(brandName)}</div>
      <h1>Performance Test Executive Report</h1>
      <div>Run <code>${escapeHtml(run.id)}</code> · Started ${escapeHtml(new Date(run.started).toISOString())} · Actor ${escapeHtml(run.actor)}</div>
      ${meta.releaseTag ? `<div>Release tag: <strong>${escapeHtml(meta.releaseTag)}</strong>${meta.isBaseline ? ' (Baseline)' : ''}</div>` : ''}
    </div>
    <div style="text-align:right">
      <span class="badge ${run.metrics?.pass === false ? 'fail' : ''}">${
        run.metrics?.pass == null ? escapeHtml(run.state) : run.metrics.pass ? 'Passed' : 'Failed'
      }</span>
      <div style="margin-top:6px;font-size:12px;color:var(--muted)">${escapeHtml(prov.label)}</div>
    </div>
  </div>
  <div class="notice"><strong>Provenance:</strong> ${escapeHtml(prov.warning)}</div>
  ${meta.notes ? `<p><strong>Notes:</strong> ${escapeHtml(meta.notes)}</p>` : ''}

  <div class="kpis">
    <div class="kpi"><span>Completed requests</span><strong>${escapeHtml(run.metrics.total)}</strong></div>
    <div class="kpi"><span>P95 / P99 latency</span><strong>${escapeHtml(run.metrics.p95 ?? '—')} / ${escapeHtml(run.metrics.p99 ?? '—')} ms</strong></div>
    <div class="kpi"><span>Availability</span><strong>${escapeHtml(avail.availabilityPct != null ? avail.availabilityPct + '%' : '—')}</strong></div>
    <div class="kpi"><span>Avg. throughput</span><strong>${escapeHtml(run.metrics.rps)} req/s</strong></div>
  </div>

  <h2>Scenario &amp; Thresholds</h2>
  <table>
    <tbody>
      <tr><th>Target</th><td>${escapeHtml(run.config.target)}</td><th>Pattern</th><td>${escapeHtml(run.config.pattern)}</td></tr>
      <tr><th>Virtual users</th><td>${escapeHtml(run.config.users)}</td><th>Duration</th><td>${escapeHtml(run.config.duration)} s</td></tr>
      <tr><th>P95 budget</th><td>${escapeHtml(run.config.budget)} ms</td><th>Error tolerance</th><td>${escapeHtml(run.config.tolerance)}%</td></tr>
      <tr><th>Cancelled (excluded)</th><td>${escapeHtml(run.metrics.cancelled)}</td><th>Failed requests</th><td>${escapeHtml(run.metrics.failed)}</td></tr>
    </tbody>
  </table>

  <h2>Response Time Distribution</h2>
  ${hist
    .map(
      (b) => `<div class="bar-row"><span>${escapeHtml(b.label)}</span><div class="bar-track"><div class="bar-fill" style="width:${Math.round((b.count * 100) / maxBucket)}%"></div></div><span>${escapeHtml(b.count)} (${escapeHtml(b.pct)}%)</span></div>`,
    )
    .join('\n')}

  <h2>Endpoint Breakdown</h2>
  <table>
    <thead><tr><th>Path</th><th>Count</th><th>OK</th><th>Failed</th><th>Avg (ms)</th><th>P95 (ms)</th><th>Bytes</th></tr></thead>
    <tbody>
      ${paths
        .map(
          (p) =>
            `<tr><td><code>${escapeHtml(p.path)}</code></td><td>${p.count}</td><td>${p.ok}</td><td>${p.failed}</td><td>${p.avg ?? '—'}</td><td>${p.p95 ?? '—'}</td><td>${p.bytes}</td></tr>`,
        )
        .join('\n') || '<tr><td colspan="7">No completed samples.</td></tr>'}
    </tbody>
  </table>

  ${
    comparison
      ? `<h2>Baseline Comparison (${escapeHtml(comparison.verdict)})</h2>
         <ul>${comparison.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('')}</ul>`
      : ''
  }

  <h2>Recommendations</h2>
  <ul class="recs">
    ${recs.map((r) => `<li><strong>[${escapeHtml(r.severity.toUpperCase())}] ${escapeHtml(r.title)}:</strong> ${escapeHtml(r.evidence)} ${escapeHtml(r.action)}</li>`).join('\n')}
  </ul>

  <footer>${escapeHtml(footerNote)}</footer>
</div>
</body>
</html>`;
}

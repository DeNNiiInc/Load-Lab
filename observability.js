import { monitorEventLoopDelay } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';

const REDACT_KEYS = /authorization|token|secret|password|key|cookie|credential/i;
const BEARER_RE = /Bearer\s+[^\s"']+/gi;
const HEX64_RE = /\b[a-f0-9]{64}\b/gi;

export function redact(value, depth = 0) {
  if (depth > 5) return '[truncated]';
  if (typeof value === 'string') {
    return value.replace(BEARER_RE, 'Bearer [REDACTED]').replace(HEX64_RE, '[REDACTED]');
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redact(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = REDACT_KEYS.test(k) ? '[REDACTED]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function createObservability({
  service = 'load-lab',
  version = '2.3.2',
  logStream = null,
  enableEventLoopMonitor = true,
} = {}) {
  const startedAt = Date.now();
  const loop = enableEventLoopMonitor ? monitorEventLoopDelay({ resolution: 20 }) : null;
  if (loop) loop.enable();

  let httpRequests = 0;
  let httpErrors = 0;
  const statusClasses = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
  const routeLatencies = [];
  const spans = [];

  function log(level, msg, fields = {}) {
    if (!logStream) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      service,
      version,
      msg: redact(msg),
      ...redact(fields),
    };
    logStream(JSON.stringify(entry));
  }

  function recordHttp({ method, route, status, durationMs, actor = null, orgId = null }) {
    httpRequests++;
    const cls = Math.floor(status / 100) + 'xx';
    if (Object.hasOwn(statusClasses, cls)) statusClasses[cls]++;
    if (status >= 500) httpErrors++;
    routeLatencies.push(durationMs);
    if (routeLatencies.length > 500) routeLatencies.shift();

    const span = {
      traceId: randomBytes(16).toString('hex'),
      spanId: randomBytes(8).toString('hex'),
      name: `${method} ${route}`,
      startTimeUnixNano: String(Math.round((Date.now() - durationMs) * 1e6)),
      durationMs: +durationMs.toFixed(2),
      status: status >= 500 ? 'ERROR' : 'OK',
      attributes: {
        'http.method': method,
        'http.route': route,
        'http.status_code': status,
        ...(orgId ? { 'loadlab.org_id': orgId } : {}),
        ...(actor ? { 'enduser.id': actor } : {}),
      },
    };
    spans.unshift(span);
    if (spans.length > 200) spans.length = 200;
    return span;
  }

  function runtimeSnapshot() {
    const mem = process.memoryUsage();
    const sorted = [...routeLatencies].sort((a, b) => a - b);
    const p95 = sorted.length ? +sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2) : null;
    const avg = sorted.length
      ? +(sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)
      : null;
    return {
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      memory: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
      },
      cpu: process.cpuUsage(),
      eventLoopDelayMs: loop
        ? {
            mean: +(loop.mean / 1e6).toFixed(2),
            p99: +(loop.percentile(99) / 1e6).toFixed(2),
            max: +(loop.max / 1e6).toFixed(2),
          }
        : null,
      http: {
        requestsTotal: httpRequests,
        errorsTotal: httpErrors,
        statusClasses: { ...statusClasses },
        latencyAvgMs: avg,
        latencyP95Ms: p95,
      },
    };
  }

  function prometheusText(appMetrics) {
    const rt = runtimeSnapshot();
    const lines = [
      '# HELP loadlab_uptime_seconds Process uptime in seconds.',
      '# TYPE loadlab_uptime_seconds gauge',
      `loadlab_uptime_seconds ${rt.uptimeSeconds}`,
      '# HELP loadlab_storage_healthy Whether SQLite report storage is healthy (1=ok, 0=degraded).',
      '# TYPE loadlab_storage_healthy gauge',
      `loadlab_storage_healthy ${appMetrics.storageHealthy ? 1 : 0}`,
      '# HELP loadlab_denied_credentials_total Rejected credential attempts.',
      '# TYPE loadlab_denied_credentials_total counter',
      `loadlab_denied_credentials_total ${appMetrics.deniedCredentials ?? 0}`,
      '# HELP loadlab_reports_total Retained reports count.',
      '# TYPE loadlab_reports_total gauge',
      `loadlab_reports_total ${appMetrics.reports ?? 0}`,
      '# HELP loadlab_domains_total Registered domain records count.',
      '# TYPE loadlab_domains_total gauge',
      `loadlab_domains_total ${appMetrics.domains ?? 0}`,
      '# HELP loadlab_http_requests_total Total management API HTTP requests.',
      '# TYPE loadlab_http_requests_total counter',
      `loadlab_http_requests_total ${rt.http.requestsTotal}`,
      '# HELP loadlab_http_errors_total Total HTTP 5xx responses.',
      '# TYPE loadlab_http_errors_total counter',
      `loadlab_http_errors_total ${rt.http.errorsTotal}`,
      '# HELP loadlab_process_rss_bytes Resident set size memory in bytes.',
      '# TYPE loadlab_process_rss_bytes gauge',
      `loadlab_process_rss_bytes ${rt.memory.rssBytes}`,
      '# HELP loadlab_process_heap_used_bytes V8 heap used memory in bytes.',
      '# TYPE loadlab_process_heap_used_bytes gauge',
      `loadlab_process_heap_used_bytes ${rt.memory.heapUsedBytes}`,
    ];
    if (rt.eventLoopDelayMs) {
      lines.push(
        '# HELP loadlab_event_loop_delay_p99_ms Event loop delay P99 in milliseconds.',
        '# TYPE loadlab_event_loop_delay_p99_ms gauge',
        `loadlab_event_loop_delay_p99_ms ${rt.eventLoopDelayMs.p99}`,
      );
    }
    if (rt.http.latencyP95Ms != null) {
      lines.push(
        '# HELP loadlab_http_latency_p95_ms Management API P95 latency in milliseconds.',
        '# TYPE loadlab_http_latency_p95_ms gauge',
        `loadlab_http_latency_p95_ms ${rt.http.latencyP95Ms}`,
      );
    }
    return lines.join('\n') + '\n';
  }

  return {
    log,
    recordHttp,
    runtimeSnapshot,
    prometheusText,
    recentSpans: (limit = 50) => spans.slice(0, Math.min(200, Math.max(1, Number(limit) || 50))),
    close() {
      if (loop) loop.disable();
    },
  };
}

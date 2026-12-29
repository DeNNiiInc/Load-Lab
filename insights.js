import { usersAt, defaults, patterns } from './model.js';

function number(value, max = 3600000) {
  if (!Number.isFinite(value) || value < 0 || value > max)
    throw Error('Missing or out-of-range capture timing.');
  return Math.round(value);
}

// Keep only aggregate observations. No headers, bodies, paths, cookies or query strings.
export function readObservation(source) {
  let entry = source;
  if (source?.log) {
    const { pages, entries } = source.log;
    if (!Array.isArray(entries) || !entries.length || entries.length > 25000 || pages?.length !== 1)
      throw Error('Choose a HAR with one page and up to 25,000 requests.');
    const page = pages[0];
    const records = entries.filter((r) => !r.pageref || r.pageref === page.id);
    const start = Date.parse(page.startedDateTime);
    const end = number(page.pageTimings?.onLoad);
    const destination = (r) =>
      r.request?.headers?.find((h) => h.name?.toLowerCase() === 'sec-fetch-dest')?.value;
    const documents = records
      .filter(
        (r) =>
          !['frame', 'iframe'].includes(destination(r)) &&
          (r._resourceType === 'document' ||
            destination(r) === 'document' ||
            (!r._resourceType && r.response?.content?.mimeType?.startsWith('text/html'))),
      )
      .sort((a, b) => Date.parse(a.startedDateTime) - Date.parse(b.startedDateTime));
    const urlOf = (r) => new URL(r.request.url).href.split('#')[0];
    const ambiguous = () => {
      throw Error(
        'Cannot identify the main page. Import one navigation with a clear document start and redirect chain.',
      );
    };
    if (!documents.length || documents.some((r) => !Number.isFinite(Date.parse(r.startedDateTime))))
      ambiguous();
    let document = documents[0];
    if (
      documents[1]?.startedDateTime &&
      Date.parse(documents[1].startedDateTime) === Date.parse(document.startedDateTime)
    )
      ambiguous();
    if (
      /^https?:\/\//i.test(page.title || '') &&
      !documents.some((r) => urlOf(r) === new URL(page.title).href.split('#')[0])
    )
      ambiguous();
    const chain = new Set();
    while (document.response?.status >= 300 && document.response.status < 400) {
      if (!document.response.redirectURL || chain.has(document)) ambiguous();
      chain.add(document);
      const redirect = new URL(document.response.redirectURL, document.request.url).href.split('#')[0];
      const matches = documents.filter(
        (r) =>
          urlOf(r) === redirect && Date.parse(r.startedDateTime) >= Date.parse(document.startedDateTime),
      );
      if (matches.length !== 1) ambiguous();
      document = matches[0];
    }
    chain.add(document);
    if (
      /^https?:\/\//i.test(page.title || '') &&
      ![...chain].some((r) => urlOf(r) === new URL(page.title).href.split('#')[0])
    )
      ambiguous();
    if (Date.parse(document.startedDateTime) > start + end) ambiguous();
    if (document.response?.status !== 200)
      throw Error('The main page must have a successful HTTP 200 response.');
    const resources = records.filter(
      (r) =>
        !chain.has(r) &&
        r.time >= 0 &&
        Date.parse(r.startedDateTime) + r.time <= start + end &&
        Date.parse(r.startedDateTime) >= start,
    );
    entry = {
      origin: document.request.url,
      observed: page.startedDateTime,
      status: document.response.status,
      loadMs: end,
      domMs: page.pageTimings.onContentLoad >= 0 ? page.pageTimings.onContentLoad : null,
      ttfbMs: null,
      resources: resources.map((r) => ({
        ms: r.time,
        bytes: r.response?._transferSize > 0 ? r.response._transferSize : null,
      })),
    };
  }
  if (
    !entry ||
    typeof entry.origin !== 'string' ||
    typeof entry.observed !== 'string' ||
    !Number.isFinite(Date.parse(entry.observed)) ||
    !Array.isArray(entry.resources) ||
    entry.resources.length > 25000 ||
    entry.status !== 200
  )
    throw Error('Choose a successful Load Lab observation or a single-page browser HAR.');
  const url = new URL(entry.origin);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.host.length > 255)
    throw Error('Expected an HTTP site without credentials.');
  const loadMs = number(entry.loadMs);
  if (loadMs < 1) throw Error('The capture is missing a positive page load time.');
  const optional = (value) => (value == null ? null : number(value, loadMs));
  const durations = entry.resources.map((r) => number(r.ms)).sort((a, b) => a - b);
  const sizes = entry.resources.filter((r) => r.bytes != null).map((r) => number(r.bytes, 1e10));
  return {
    ...(entry.synthetic === true ? { synthetic: true } : {}),
    origin: url.origin,
    observed: new Date(entry.observed).toISOString(),
    status: 200,
    loadMs,
    domMs: optional(entry.domMs),
    ttfbMs: optional(entry.ttfbMs),
    resources: durations.length,
    resourceP95: durations[Math.ceil(durations.length * 0.95) - 1] ?? null,
    knownBytes: sizes.reduce((a, b) => a + b, 0),
    knownSizes: sizes.length,
  };
}

// Sanitized resource timing waterfall — never retains URLs, paths, query strings, headers or cookies.
export function readWaterfall(source) {
  if (!source) return [];
  if (source?.log?.entries && Array.isArray(source.log.pages) && source.log.pages.length === 1) {
    const page = source.log.pages[0];
    const start = Date.parse(page.startedDateTime);
    const loadMs = Math.max(1, Number(page.pageTimings?.onLoad) || 0);
    return source.log.entries
      .filter((r) => !r.pageref || r.pageref === page.id)
      .filter((r) => Number.isFinite(Date.parse(r.startedDateTime)) && Number.isFinite(r.time) && r.time >= 0)
      .slice(0, 200)
      .map((r, i) => {
        const startMs = Math.max(0, Math.round(Date.parse(r.startedDateTime) - start));
        const durationMs = Math.min(loadMs, Math.round(r.time));
        const mime = String(r.response?.content?.mimeType || '').toLowerCase();
        const kind =
          r._resourceType ||
          (mime.includes('html')
            ? 'document'
            : mime.includes('css')
              ? 'stylesheet'
              : mime.includes('javascript')
                ? 'script'
                : mime.includes('image')
                  ? 'image'
                  : mime.includes('font')
                    ? 'font'
                    : 'other');
        return {
          index: i + 1,
          kind: String(kind).replace(/[^a-z0-9_-]/gi, '').slice(0, 16) || 'other',
          startMs,
          durationMs,
          bytes: r.response?._transferSize > 0 ? Math.round(r.response._transferSize) : null,
        };
      });
  }
  if (Array.isArray(source?.resources)) {
    const base = Number.isFinite(source.ttfbMs) ? source.ttfbMs : 0;
    return source.resources.slice(0, 200).map((r, i) => ({
      index: i + 1,
      kind: 'resource',
      startMs: base + i * 25,
      durationMs: Math.round(Math.max(0, Number(r.ms) || 0)),
      bytes: r.bytes != null && Number.isFinite(r.bytes) ? Math.round(r.bytes) : null,
    }));
  }
  return [];
}

export function analyzeObservationBottlenecks(observation) {
  const insights = [];
  if (!observation?.loadMs) return insights;
  if (observation.ttfbMs != null) {
    const ttfbShare = (observation.ttfbMs * 100) / observation.loadMs;
    if (ttfbShare >= 45) {
      insights.push({
        severity: 'warn',
        title: 'Server response (TTFB) dominates page load',
        detail: `First byte accounted for ${ttfbShare.toFixed(0)}% (${observation.ttfbMs} ms of ${observation.loadMs} ms). Investigate origin processing, caching, or database queries.`,
      });
    }
  }
  if (observation.resourceP95 != null && observation.resourceP95 >= 500) {
    insights.push({
      severity: 'info',
      title: 'Slow tail resource observed',
      detail: `Resource P95 was ${observation.resourceP95} ms. Inspect large scripts, images, or uncached assets in the waterfall.`,
    });
  }
  if (observation.knownBytes >= 1024 * 1024) {
    insights.push({
      severity: 'info',
      title: 'Heavy page transfer payload',
      detail: `Known subresource transfer totalled ${(observation.knownBytes / 1048576).toFixed(2)} MB across ${observation.knownSizes} resources.`,
    });
  }
  if (!insights.length) {
    insights.push({
      severity: 'info',
      title: 'No dominant single-visit bottleneck flagged',
      detail: 'Single-visit measurements cannot establish capacity under concurrency; authorise server-side telemetry for deeper analysis.',
    });
  }
  return insights;
}

function validateOfflineSettings(settings = {}) {
  const merged = {
    pattern: settings.pattern ?? defaults.pattern,
    users: settings.users ?? defaults.users,
    duration: settings.duration ?? defaults.duration,
    think: settings.think ?? defaults.think,
  };
  if (typeof merged.pattern !== 'string' || !Object.hasOwn(patterns, merged.pattern)) {
    throw Error('Choose a supported traffic pattern.');
  }
  for (const [k, min, max] of [
    ['users', 1, 2000],
    ['duration', 2, 3600],
    ['think', 100, 3000],
  ]) {
    if (!Number.isInteger(merged[k]) || merged[k] < min || merged[k] > max) {
      throw Error(k + ' must be a whole number from ' + min + ' to ' + max + '.');
    }
  }
  return merged;
}

// Discrete 100 ms scheduling steps using exact slot grouping. Pure calculation: no I/O, no endpoint.
export function modelVisits(observation, settings = {}) {
  const { pattern, users, think, duration } = validateOfflineSettings(settings);
  const ms = number(observation.loadMs);
  if (!ms) throw Error('Page load time is required.');
  const end = duration * 1000;
  const steps = duration * 10;
  const stepTicks = Math.max(1, Math.ceil((ms + think) / 100));
  const sched = new Int32Array(steps);
  for (let k = 0; k < steps; k++) {
    sched[k] = usersAt({ pattern, users }, k / steps);
  }
  let started = 0,
    completed = 0;
  const perSecond = new Array(duration).fill(0);

  if (pattern === 'ramp') {
    let prev = 0;
    for (let k = 0; k < steps; k++) {
      if (sched[k] > prev) {
        const count = sched[k] - prev;
        prev = sched[k];
        for (let tTick = k; tTick < steps; tTick += stepTicks) {
          started += count;
          const finishMs = tTick * 100 + ms;
          if (finishMs <= end) {
            completed += count;
            perSecond[Math.min(duration - 1, Math.floor(finishMs / 1000))] += count;
          }
        }
      }
    }
  } else {
    const levels = [...new Set(sched)].filter((v) => v > 0).sort((a, b) => a - b);
    let prevU = 0;
    for (const u of levels) {
      const count = u - prevU;
      prevU = u;
      let readyTick = 0;
      for (let k = 0; k < steps; k++) {
        if (sched[k] >= u && k >= readyTick) {
          started += count;
          readyTick = k + stepTicks;
          const finishMs = k * 100 + ms;
          if (finishMs <= end) {
            completed += count;
            perSecond[Math.min(duration - 1, Math.floor(finishMs / 1000))] += count;
          }
        }
      }
    }
  }

  return {
    mode: 'Offline estimate at constant page time',
    pattern,
    users,
    think,
    duration,
    started,
    completed,
    unfinished: started - completed,
    perSecond,
  };
}

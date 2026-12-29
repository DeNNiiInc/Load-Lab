import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { validate, usersAt, summarize } from './model.js';

const HOST = '127.0.0.1';
const pages = ['/', '/catalog', '/product', '/cart'];
const assets = ['/store.css', '/product.svg'];
const active = (r) => r && ['running', 'paused', 'stopping'].includes(r.state);

// Isolated HTTP fixture. No user-provided routes, links or headers are forwarded.
function fixture(req, res) {
  req.resume();
  const n = Number(req.headers['x-sample']);
  const scenario = req.headers['x-scenario'];
  const asset = assets.includes(req.url);
  const code = scenario === 'mixed' && n % 5 === 0 ? (n % 10 ? 503 : 404) : 200;
  const delay = scenario === 'slow' ? 1500 : (asset ? 28 : 65) + ((n * 47) % 125);
  const timer = setTimeout(() => {
    res.writeHead(code, { 'Content-Type': asset ? 'text/plain' : 'text/html' });
    res.end(
      asset
        ? 'asset'.repeat(100)
        : '<link rel="stylesheet" href="/store.css"><img src="/product.svg"><a href="' +
            pages[(pages.indexOf(req.url) + 1) % pages.length] +
            '">Next</a>' +
            req.url,
    );
  }, delay);
  res.once('close', () => clearTimeout(timer));
}

// No DNS, environment proxies or redirect following. The separate application
// must opt in on every response. Only a single fixed path is used there.
function request(port, path, config, seq, signal, probe = false) {
  return new Promise((resolve) => {
    const start = performance.now();
    let bytes = 0,
      settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ status, bytes, ms: Math.round(performance.now() - start) });
    };
    const req = http.request(
      {
        hostname: HOST,
        port,
        path,
        method: probe ? 'HEAD' : config.method,
        agent: false,
        signal,
        headers: config.target === 'app' ? {} : { 'X-Scenario': config.target, 'X-Sample': seq },
      },
      (res) => {
        if (config.target === 'app' && res.headers['x-load-lab'] !== 'allow') {
          finish('denied');
          res.destroy();
          return;
        }
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 256 * 1024) {
            finish('oversize');
            res.destroy();
          }
        });
        res.on('error', () => finish(signal.aborted ? 'cancelled' : 'network'));
        res.on('end', () => finish(res.statusCode));
      },
    );
    let timeout;
    const armTimeout = (delayMs) => {
      timeout = setTimeout(() => {
        const remaining = 1000 - (performance.now() - start);
        if (remaining > 0) {
          armTimeout(Math.ceil(remaining));
          return;
        }
        finish('timeout');
        req.destroy();
      }, delayMs);
    };
    armTimeout(1000);
    req.on('error', () => finish(signal.aborted ? 'cancelled' : 'network'));
    req.end(['GET', 'DELETE'].includes(config.method) ? undefined : '{}');
  });
}

export async function createLab(appPort, store) {
  if (appPort != null && (!Number.isInteger(appPort) || appPort < 1024 || appPort > 65535))
    throw Error('LAB_APP_PORT must be a local port between 1024 and 65535.');
  let currentAppPort = appPort ?? null;
  const server = http.createServer(fixture).listen(0, HOST);
  await once(server, 'listening');
  const port = server.address().port;
  const history = [];
  let run,
    closed = false,
    nextStart = 0;
  const elapsed = (r) => Math.round(r.elapsed + (r.state === 'running' ? performance.now() - r.since : 0));
  function snapshot(r = run) {
    if (!r) return null;
    const { id, state, config, started, samples, pending, reason } = r;
    const ms = Math.min(elapsed(r), config.duration * 1000);
    const metrics = summarize(samples, ms, config);
    if (state !== 'completed') metrics.pass = null;
    return {
      id,
      actor: r.actor,
      state,
      started,
      config,
      elapsed: ms,
      metrics,
      pending: pending.size,
      reason,
      users: state === 'running' ? usersAt(config, ms / (config.duration * 1000)) : 0,
      samples: samples.slice(),
    };
  }
  function finish(r, state, reason = '') {
    if (r.done) return r.done;
    r.elapsed = elapsed(r);
    r.state = 'stopping';
    clearInterval(r.timer);
    clearTimeout(r.expiry);
    r.abort.abort();
    r.done = Promise.allSettled([...r.pending]).then(() => {
      r.state = state;
      r.reason = reason;
      try {
        store?.finish(snapshot(r));
      } catch {
        r.state = 'failed';
        r.reason = 'The report could not be saved. Export it now and check storage.';
      }
      history.unshift(snapshot(r));
      history.length = Math.min(20, history.length);
    });
    return r.done;
  }
  async function send(r, user) {
    const { config: c } = r;
    const path = user.queue[0] ?? pages[user.page];
    const asset = user.queue.length > 0;
    const seq = ++r.sent;
    if (!asset) user.begin = performance.now();
    const data = await request(c.target === 'app' ? currentAppPort : port, path, c, seq, r.abort.signal);
    if (data.status === 'denied') {
      data.status = 'network';
      finish(r, 'failed', 'Local application withdrew permission.');
    }
    const sample = { seq, path, asset, at: Math.min(elapsed(r), c.duration * 1000), ...data };
    r.samples.push(sample);
    if (asset) user.queue.shift();
    const ok = data.status >= 200 && data.status < 300;
    if (!asset && ok && c.assets) user.queue = [...assets];
    if (!user.queue.length) {
      if (data.status !== 'cancelled') sample.pageMs = Math.round(performance.now() - user.begin);
      if (c.browse) user.page = ok ? (user.page + 1) % pages.length : 0;
      user.ready = elapsed(r) + c.think;
    }
    user.busy = false;
  }
  function tick(r) {
    if (r.state !== 'running') return;
    const ms = elapsed(r);
    if (ms >= r.config.duration * 1000) return finish(r, 'completed');
    // A single dispatcher spaces all starts (pages AND assets) by at least 50ms.
    if (performance.now() < nextStart) return;
    const count = usersAt(r.config, ms / (r.config.duration * 1000));
    for (let i = 0; i < count; i++) {
      const index = (r.cursor + i) % count;
      const user = r.pool[index];
      if (user.busy || user.ready > ms) continue;
      r.cursor = index + 1;
      user.busy = true;
      nextStart = performance.now() + 50;
      const job = send(r, user).catch(() => {
        finish(r, 'failed', 'Request handling failed.');
      });
      r.pending.add(job);
      job.finally(() => r.pending.delete(job));
      break;
    }
  }
  function start(input, actor = 'test') {
    const config = validate(input);
    if (closed || active(run)) throw Error('A run is already active.');
    if (config.target === 'app' && (!currentAppPort || currentAppPort === port))
      throw Error('No local application configured.');
    const id = randomUUID();
    store?.record(actor, 'start', id);
    const r = (run = {
      id,
      actor,
      config,
      state: 'running',
      started: new Date().toISOString(),
      elapsed: 0,
      since: performance.now(),
      cursor: 0,
      sent: 0,
      pending: new Set(),
      abort: new AbortController(),
      samples: [],
      reason: '',
      pool: Array.from({ length: config.users }, () => ({ ready: 0, page: 0, queue: [] })),
    });
    r.expiry = setTimeout(() => finish(r, 'stopped', 'Two-minute wall clock limit.'), 120000);
    function begin() {
      r.timer = setInterval(() => tick(r), 10);
      tick(r);
    }
    if (config.target === 'app') {
      const probe = request(currentAppPort, '/', config, 0, r.abort.signal, true).then(({ status }) => {
        if (r.done) return;
        if (status !== 200) {
          finish(r, 'failed', 'Expected HEAD / with HTTP 200 and X-Load-Lab set to allow.');
          return;
        }
        begin();
      });
      r.pending.add(probe);
      probe.finally(() => r.pending.delete(probe));
    } else begin();
    return snapshot();
  }
  function control(id, action, actor = 'test') {
    const r = run;
    if (!r || r.id !== id || !active(r)) throw Error('Run is no longer active.');
    if (action === 'stop') {
      // Emergency stop always wins, even when audit storage is full.
      try {
        store?.record(actor, action, id);
      } catch {}
      return finish(r, 'stopped');
    }
    if (action === 'pause' && r.state === 'running') {
      store?.record(actor, action, id);
      r.elapsed = elapsed(r);
      r.state = 'paused';
    } else if (action === 'resume' && r.state === 'paused') {
      store?.record(actor, action, id);
      r.since = performance.now();
      r.state = 'running';
    } else throw Error('Invalid transition.');
  }
  function setAppPort(nextPort) {
    if (active(run)) throw Error('Stop the active test before changing the local app.');
    if (nextPort !== null && (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535 || nextPort === port)) {
      throw Error('Local app port must be between 1024 and 65535.');
    }
    currentAppPort = nextPort;
  }
  async function probeLocalApp(targetPort) {
    const controller = new AbortController();
    try {
      const res = await request(targetPort, '/', { target: 'app', method: 'GET' }, 0, controller.signal, true);
      return { ok: typeof res.status === 'number', status: res.status };
    } finally {
      controller.abort();
    }
  }
  async function close() {
    closed = true;
    if (active(run)) await finish(run, 'stopped', 'Server shutdown.');
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  return { start, control, snapshot: () => snapshot(), history, close, getAppPort: () => currentAppPort, setAppPort, probeLocalApp };
}

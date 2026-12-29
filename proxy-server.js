import http from 'node:http';
import { serviceConfig, accessControl, newOperator, openStore } from './store.js';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { createLab } from './engine.js';
import { registry } from './domains.js';
import { validate } from './model.js';

const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/script.js', ['script.js', 'text/javascript']],
  ['/model.js', ['model.js', 'text/javascript']],
  ['/insights.js', ['insights.js', 'text/javascript']],
  ['/api/example', ['examples/corporatetech-observation.json', 'application/json']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']],
]);

export async function serve({ port = 0, appPort, users, access, mirror, dns, db = ':memory:' } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || port === appPort)
    throw Error('Choose distinct, valid ports.');
  const assets = new Map();
  for (const [route, [file, type]] of files)
    assets.set(route, [type, await readFile(new URL(file, import.meta.url))]);
  const temporary = !access && users === undefined ? newOperator() : null;
  const identify = access?.identify ?? accessControl(users === undefined ? [temporary] : users);
  const storage = openStore(db, access, mirror);
  const domains = registry(storage, dns);
  const started = Date.now();
  let denied = 0;
  let lab;
  try {
    lab = await createLab(appPort, storage);
  } catch (err) {
    storage.close();
    throw err;
  }
  let origin;
  const server = http.createServer(
    { requestTimeout: 5000, headersTimeout: 5000, connectionsCheckingInterval: 1000 },
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      function reply(code, body) {
        if (code >= 400) res.setHeader('Connection', 'close');
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(typeof body === 'string' ? { error: body } : body));
      }
      try {
        if (
          'http://' + req.headers.host !== origin ||
          (req.headers.origin !== undefined && req.headers.origin !== origin) ||
          (req.headers['sec-fetch-site'] &&
            !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))
        )
          return reply(403, 'Use the local dashboard address.');
        const authenticate = () => identify(req.headers.authorization);
        const identity = req.url.startsWith('/api/') ? await authenticate() : null;
        async function stillAllowed() {
          const current = await authenticate();
          return current?.role === 'operator' && current.name === identity.name;
        }
        if (req.url.startsWith('/api/')) {
          if (!identity) {
            denied++;
            return reply(401, 'Enter a valid credential.');
          }
          if (
            identity.role !== 'operator' &&
            (req.method !== 'GET' || ['/api/audit', '/api/metrics'].includes(req.url))
          ) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
        }
        if (req.method === 'GET') {
          const asset = assets.get(req.url);
          if (asset) {
            res.writeHead(200, { 'Content-Type': asset[0] + '; charset=utf-8' });
            res.end(asset[1]);
            return;
          }
          if (req.url === '/health')
            return reply(storage.healthy() ? 200 : 503, {
              status: storage.healthy() ? 'ok' : 'degraded',
              version: '2.2.0',
            });
          if (req.url === '/api/status')
            return reply(200, {
              run: lab.snapshot(),
              appPort: appPort ?? null,
              identity,
              storage: storage.healthy(),
            });
          if (req.url === '/api/domains') return reply(200, domains.list(identity.role === 'operator'));
          if (req.url === '/api/metrics')
            return reply(200, {
              uptimeSeconds: Math.floor((Date.now() - started) / 1000),
              deniedCredentials: denied,
              storageHealthy: storage.healthy(),
              state: lab.snapshot()?.state ?? 'idle',
              reports: storage.history().length,
              domains: storage.domains().length,
            });
          if (req.url === '/api/history') return reply(200, storage.history());
          if (req.url === '/api/audit') return reply(200, storage.audit());
          return reply(404, 'Not found.');
        }
        if (req.method !== 'POST') return reply(405, 'Method not allowed.');
        if (req.headers.origin !== origin || req.headers['x-load-lab'] !== 'dashboard')
          return reply(403, 'Open the dashboard to control tests.');
        if (req.headers['content-type'] !== 'application/json') return reply(415, 'Expected JSON.');
        const match = /^\/api\/runs\/([a-f0-9-]{36})\/(pause|resume|stop)$/.exec(req.url);
        if (req.url !== '/api/runs' && req.url !== '/api/domains' && !match)
          return reply(404, 'Not found.');
        if (Number(req.headers['content-length']) > 2048) return reply(413, 'Body too large.');
        let size = 0;
        const chunks = [];
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > 2048) return reply(413, 'Body too large.');
          chunks.push(chunk);
        }
        const input = JSON.parse(Buffer.concat(chunks).toString());
        if (!(await stillAllowed())) return reply(403, 'Operator access changed.');
        if (req.url === '/api/domains')
          return reply(200, await domains.change(identity.name, input, stillAllowed));
        if (match) {
          await lab.control(match[1], match[2], identity.name);
          return reply(200, lab.snapshot());
        }
        const config = validate(input);
        return reply(201, lab.start(config, identity.name));
      } catch (err) {
        if (res.headersSent || res.destroyed) return;
        if (!storage.healthy()) return reply(503, 'Report storage unavailable. Check the data directory.');
        if (err instanceof SyntaxError) return reply(400, 'Invalid JSON.');
        reply(/active|transition/.test(err.message) ? 409 : 400, err.message);
      }
    },
  );
  server.maxConnections = 32;
  try {
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  } catch (err) {
    await lab.close();
    storage.close();
    throw err;
  }
  origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    accessKey: temporary?.key,
    async close() {
      const done = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await lab.close();
      storage.close();
      await done;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await serve({
    ...serviceConfig(process.env.LAB_DATA_DIR || '.lab-data'),
    port: Number(process.env.PORT ?? 3000),
    appPort: process.env.LAB_APP_PORT ? Number(process.env.LAB_APP_PORT) : undefined,
  });
  console.log('Load Lab is ready at ' + app.origin);
  const shutdown = async () => {
    await app.close();
    process.disconnect?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (process.send) {
    process.send({ ready: app.origin });
    process.once('message', shutdown);
    process.once('disconnect', () => process.exit(0));
    setInterval(() => process.send?.('alive'), 2000).unref();
  }
}

import http from 'node:http';
import { serviceConfig, accessControl, newOperator, openStore } from './store.js';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { createLab } from './engine.js';
import { registry } from './domains.js';
import { validate } from './model.js';
import { compareRuns, correlateTelemetry, parseServerTelemetry, renderExecutiveReport } from './analytics.js';
import { extractSessionToken, issueSessionToken } from './auth.js';
import { createObservability } from './observability.js';
import {
  DEFAULT_ORG_ID,
  DEFAULT_PROJECT_ID,
  ForbiddenError,
  assertOrgAccess,
  canDeleteReports,
  canManageMemberships,
  canManageOrg,
  canReadAudit,
  canRunTests,
  canTagReports,
  effectiveOrgId,
  validateMembershipInput,
  validateOrgInput,
  validateProjectInput,
  validateReportMetaInput,
  validateScheduleInput,
} from './tenancy.js';

const VERSION = '2.3.2';

const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/script.js', ['script.js', 'text/javascript']],
  ['/model.js', ['model.js', 'text/javascript']],
  ['/insights.js', ['insights.js', 'text/javascript']],
  ['/analytics.js', ['analytics.js', 'text/javascript']],
  ['/api/example', ['examples/example.com-observation.json', 'application/json']],
  ['/mark.svg', ['mark.svg', 'image/svg+xml']],
]);

async function readJsonBody(req, limit = 2048) {
  if (Number(req.headers['content-length']) > limit) {
    const err = Error('Body too large.');
    err.status = 413;
    throw err;
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      const err = Error('Body too large.');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export async function serve({
  port = 0,
  appPort,
  users,
  access,
  mirror,
  dns,
  db = ':memory:',
  options = {},
  logStream = null,
  openAccess = false,
  domainVerificationEnabled = !openAccess,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || port === appPort)
    throw Error('Choose distinct, valid ports.');
  const assets = new Map();
  for (const [route, [file, type]] of files)
    assets.set(route, [type, await readFile(new URL(file, import.meta.url))]);

  const temporary = !access && users === undefined ? newOperator() : null;
  const baseIdentify = access?.identify ?? accessControl(users === undefined ? [temporary] : users);
  const storage = openStore(db, access, mirror, options);
  const domains = registry(storage, dns);
  const obs = createObservability({ version: VERSION, logStream });
  const idempotency = new Map();
  const isOpenLocal = Boolean(openAccess && !access);
  let closing = false;
  let denied = 0;
  let analyzingUrl = false;

  async function identify(header) {
    if (!header && isOpenLocal) {
      return {
        name: 'local-operator',
        role: 'org_admin',
        orgId: DEFAULT_ORG_ID,
        provider: 'local',
      };
    }
    const sessionHash = extractSessionToken(header);
    if (sessionHash) {
      const s = storage.getSessionByHash(sessionHash);
      if (!s) return null;
      return {
        name: s.actor,
        role: s.role,
        orgId: s.orgId,
        tenant: s.orgId === DEFAULT_ORG_ID ? undefined : s.orgId,
        sub: s.sub,
        sessionId: s.id,
        provider: s.provider,
      };
    }
    const id = await baseIdentify(header);
    if (!id) return null;
    return {
      ...id,
      orgId: id.orgId || id.tenant || DEFAULT_ORG_ID,
    };
  }

  let lab;
  try {
    lab = await createLab(appPort, storage);
  } catch (err) {
    obs.close();
    storage.close();
    throw err;
  }
  let origin;

  const server = http.createServer(
    { requestTimeout: 5000, headersTimeout: 5000, connectionsCheckingInterval: 1000 },
    async (req, res) => {
      const reqStart = performance.now();
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

      let parsedUrl;
      try {
        parsedUrl = new URL(req.url, origin || 'http://127.0.0.1');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request URL.' }));
        return;
      }
      const pathname = parsedUrl.pathname;
      const query = parsedUrl.searchParams;
      let identity = null;

      function recordDone(code) {
        if (pathname.startsWith('/api/') || pathname === '/health' || pathname === '/ready') {
          const durationMs = performance.now() - reqStart;
          const route = pathname.replace(/[a-f0-9-]{36}/g, ':id');
          obs.recordHttp({
            method: req.method,
            route,
            status: code,
            durationMs,
            actor: identity?.name ?? null,
            orgId: identity ? effectiveOrgId(identity) : null,
          });
          if (code >= 400) {
            obs.log('warn', 'http_error', { method: req.method, route, status: code, durationMs: +durationMs.toFixed(2) });
          }
        }
      }

      function reply(code, body, contentType = 'application/json') {
        if (code >= 400) res.setHeader('Connection', 'close');
        res.writeHead(code, { 'Content-Type': contentType });
        if (contentType === 'application/json') {
          res.end(JSON.stringify(typeof body === 'string' ? { error: body } : body));
        } else {
          res.end(body);
        }
        recordDone(code);
      }

      try {
        if (
          'http://' + req.headers.host !== origin ||
          (req.headers.origin !== undefined && req.headers.origin !== origin) ||
          (req.headers['sec-fetch-site'] &&
            !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))
        )
          return reply(403, 'Use the local dashboard address.');

        // Unauthenticated health & readiness endpoints
        if (req.method === 'GET' && pathname === '/health') {
          return reply(storage.healthy() ? 200 : 503, {
            status: storage.healthy() ? 'ok' : 'degraded',
            version: VERSION,
          });
        }
        if (req.method === 'GET' && pathname === '/ready') {
          const ready = !closing && storage.healthy();
          return reply(ready ? 200 : 503, {
            status: ready ? 'ready' : 'not_ready',
            storageHealthy: storage.healthy(),
            schemaVersion: storage.schemaVersion(),
            version: VERSION,
          });
        }

        // OIDC interactive sign-in endpoints (when configured)
        if (req.method === 'GET' && pathname === '/auth/oidc/login') {
          if (!access?.oidcClient) {
            return reply(501, 'OIDC interactive login is not configured for this instance.');
          }
          const result = await access.oidcClient.beginLogin();
          return reply(200, { authorizationUrl: result.authorizationUrl, state: result.state });
        }
        if (req.method === 'GET' && pathname === '/auth/oidc/callback') {
          if (!access?.oidcClient) {
            return reply(501, 'OIDC interactive login is not configured for this instance.');
          }
          const code = query.get('code');
          const state = query.get('state');
          const exchanged = await access.oidcClient.completeCallback({ code, state });
          if (!exchanged.accessToken) return reply(401, 'Identity provider did not return an access token.');
          const verified = await baseIdentify('Bearer ' + exchanged.accessToken);
          if (!verified) return reply(401, 'OIDC token rejected by policy.');
          const issued = issueSessionToken();
          const session = storage.createSession({
            id: issued.id,
            tokenHash: issued.tokenHash,
            orgId: verified.orgId || access.orgId || DEFAULT_ORG_ID,
            actor: verified.name,
            sub: verified.sub || verified.name,
            role: verified.role,
            provider: 'oidc',
            ttlSeconds: access.sessionTtlSeconds || 3600,
          });
          return reply(200, {
            token: issued.token,
            session,
            identity: verified,
            endSessionEndpoint: exchanged.endSessionEndpoint,
          });
        }

        // Static assets allowlist
        if (req.method === 'GET') {
          const asset = assets.get(pathname);
          if (asset) {
            res.writeHead(200, { 'Content-Type': asset[0] + '; charset=utf-8' });
            res.end(asset[1]);
            recordDone(200);
            return;
          }
        }

        // Authenticate all /api/* routes
        const authenticate = () => identify(req.headers.authorization);
        identity = pathname.startsWith('/api/') ? await authenticate() : null;
        async function stillAllowed() {
          const current = await authenticate();
          return current && canRunTests(current.role) && current.name === identity.name;
        }

        if (pathname.startsWith('/api/')) {
          if (!identity) {
            denied++;
            return reply(401, 'Enter a valid credential.');
          }
        } else {
          return reply(404, 'Not found.');
        }

        const actorOrgId = effectiveOrgId(identity);

        // Enforce mutation CSRF/origin protections for POST, PUT, DELETE
        if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
          if (req.headers.origin !== origin || req.headers['x-load-lab'] !== 'dashboard')
            return reply(403, 'Open the dashboard to control tests.');
          if (req.method !== 'DELETE' && req.headers['content-type'] !== 'application/json')
            return reply(415, 'Expected JSON.');
        } else if (req.method !== 'GET') {
          return reply(405, 'Method not allowed.');
        }

        // ---------------- GET /api/* ----------------
        if (req.method === 'GET') {
          if (pathname === '/api/status') {
            return reply(200, {
              run: lab.snapshot(),
              appPort: lab.getAppPort(),
              identity,
              storage: storage.healthy(),
              version: VERSION,
              oidcEnabled: Boolean(access?.oidcClient),
              openAccess: isOpenLocal,
              domainVerificationEnabled: Boolean(domainVerificationEnabled),
            });
          }
          if (pathname === '/api/domains') {
            return reply(200, domains.list(canRunTests(identity.role)));
          }
          if (pathname === '/api/history') {
            return reply(200, storage.history());
          }
          if (pathname === '/api/metrics') {
            if (!canReadAudit(identity.role)) {
              storage.record(identity.name, 'denied');
              return reply(403, 'Operator access required.');
            }
            const rt = obs.runtimeSnapshot();
            return reply(200, {
              uptimeSeconds: rt.uptimeSeconds,
              deniedCredentials: denied,
              storageHealthy: storage.healthy(),
              state: lab.snapshot()?.state ?? 'idle',
              reports: storage.history().length,
              domains: storage.domains().length,
              runtime: rt,
              auditCount: storage.audit({ limit: 10000 }).length,
              schemaVersion: storage.schemaVersion(),
            });
          }
          if (pathname === '/api/metrics/prometheus') {
            if (!canReadAudit(identity.role)) {
              storage.record(identity.name, 'denied');
              return reply(403, 'Operator access required.');
            }
            const text = obs.prometheusText({
              storageHealthy: storage.healthy(),
              deniedCredentials: denied,
              reports: storage.history().length,
              domains: storage.domains().length,
            });
            return reply(200, text, 'text/plain; version=0.0.4; charset=utf-8');
          }
          if (pathname === '/api/telemetry/traces') {
            if (!canReadAudit(identity.role)) {
              storage.record(identity.name, 'denied');
              return reply(403, 'Operator access required.');
            }
            return reply(200, obs.recentSpans(query.get('limit')));
          }
          if (pathname === '/api/audit') {
            if (!canReadAudit(identity.role)) {
              storage.record(identity.name, 'denied');
              return reply(403, 'Operator access required.');
            }
            return reply(
              200,
              storage.audit({
                actor: query.get('actor') || undefined,
                action: query.get('action') || undefined,
                since: query.get('since') || undefined,
                limit: query.get('limit') || undefined,
              }),
            );
          }
          if (pathname === '/api/audit/verify') {
            if (!canReadAudit(identity.role)) {
              storage.record(identity.name, 'denied');
              return reply(403, 'Operator access required.');
            }
            return reply(200, storage.verifyIntegrity());
          }
          if (pathname === '/api/auth/sessions') {
            if (!canReadAudit(identity.role)) {
              storage.record(identity.name, 'denied');
              return reply(403, 'Operator access required.');
            }
            return reply(200, storage.listSessions(actorOrgId));
          }
          if (pathname === '/api/orgs') {
            return reply(200, storage.listOrgs(actorOrgId));
          }
          if (pathname === '/api/projects') {
            const reqOrg = query.get('orgId');
            if (reqOrg && reqOrg !== actorOrgId) {
              storage.record(identity.name, 'denied.cross_org');
              return reply(403, 'Cannot access resources belonging to another organisation.');
            }
            return reply(200, storage.listProjects(actorOrgId));
          }
          if (pathname === '/api/memberships') {
            if (!canManageMemberships(identity.role)) {
              storage.record(identity.name, 'denied');
              return reply(403, 'Admin or operator access required.');
            }
            return reply(200, storage.listMemberships(actorOrgId));
          }
          if (pathname === '/api/reports') {
            const reqOrg = query.get('orgId');
            if (reqOrg && reqOrg !== actorOrgId) {
              storage.record(identity.name, 'denied.cross_org');
              return reply(403, 'Cannot access resources belonging to another organisation.');
            }
            return reply(
              200,
              storage.listReportsWithMeta(actorOrgId, {
                q: query.get('q') || '',
                tag: query.get('tag') || '',
                projectId: query.get('projectId') || '',
                target: query.get('target') || '',
                pass: query.get('pass') || '',
              }),
            );
          }
          if (pathname === '/api/reports/compare') {
            const baseId = query.get('baseline');
            const candId = query.get('candidate');
            if (!baseId || !candId) return reply(400, 'Provide both baseline and candidate report IDs.');
            const base = storage.getReport(baseId, actorOrgId);
            const cand = storage.getReport(candId, actorOrgId);
            if (base?.forbidden || cand?.forbidden) {
              storage.record(identity.name, 'denied.cross_org');
              return reply(403, 'Cannot compare reports belonging to another organisation.');
            }
            if (!base || !cand) return reply(404, 'One or both reports were not found.');
            return reply(200, compareRuns(base.report, cand.report));
          }
          const execMatch = /^\/api\/reports\/([a-f0-9-]{36})\/executive$/.exec(pathname);
          if (execMatch) {
            const found = storage.getReport(execMatch[1], actorOrgId);
            if (found?.forbidden) {
              storage.record(identity.name, 'denied.cross_org');
              return reply(403, 'Cannot access report belonging to another organisation.');
            }
            if (!found) return reply(404, 'Report not found.');
            const org = storage.getOrg(actorOrgId);
            const telemetry = storage.listTelemetry(actorOrgId, execMatch[1])[0] ?? null;
            const html = renderExecutiveReport(found.report, {
              meta: found.meta,
              telemetry,
              branding: org?.branding ?? {},
            });
            return reply(200, html, 'text/html; charset=utf-8');
          }
          if (pathname === '/api/telemetry') {
            const runId = query.get('runId') || null;
            return reply(200, storage.listTelemetry(actorOrgId, runId));
          }
          if (pathname === '/api/schedules') {
            return reply(200, storage.listSchedules(actorOrgId));
          }
          return reply(404, 'Not found.');
        }

        // ---------------- POST /api/auth/logout ----------------
        if (req.method === 'POST' && pathname === '/api/auth/logout') {
          if (identity.sessionId) {
            storage.revokeSession(identity.name, actorOrgId, identity.sessionId);
          } else {
            storage.record(identity.name, 'auth.logout');
          }
          return reply(200, { signedOut: true });
        }

        // ---------------- POST /api/local-app (loopback-only live workload target) ----------------
        if (req.method === 'POST' && pathname === '/api/local-app') {
          if (!canRunTests(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          const input = await readJsonBody(req, 2048);
          const raw = typeof input?.url === 'string' ? input.url.trim() : '';
          if (!raw) {
            lab.setAppPort(null);
            storage.record(identity.name, 'local_app.disconnect');
            return reply(200, { appPort: null, origin: null });
          }
          const normalized = raw.includes('://') ? raw : 'http://' + raw;
          let parsed;
          try {
            parsed = new URL(normalized);
          } catch {
            return reply(
              400,
              'Only local loopback URLs (http://127.0.0.1:<port> or http://localhost:<port>, ports 1024–65535) are supported for live workload tests.',
            );
          }
          const targetPort = Number(parsed.port);
          if (
            parsed.protocol !== 'http:' ||
            (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
            parsed.username ||
            parsed.password ||
            !Number.isInteger(targetPort) ||
            targetPort < 1024 ||
            targetPort > 65535 ||
            targetPort === server.address().port
          ) {
            return reply(
              400,
              'Only local loopback URLs (http://127.0.0.1:<port> or http://localhost:<port>, ports 1024–65535) are supported for live workload tests.',
            );
          }
          const probe = await lab.probeLocalApp(targetPort);
          if (probe.status === 'denied') {
            return reply(
              400,
              'Local app responded, but did not send the required "X-Load-Lab: allow" opt-in header on HEAD /.',
            );
          }
          if (typeof probe.status !== 'number') {
            return reply(
              400,
              'Could not reach a local server at http://127.0.0.1:' + targetPort + '. Start your local app first.',
            );
          }
          lab.setAppPort(targetPort);
          storage.record(identity.name, 'local_app.connect');
          return reply(200, {
            appPort: targetPort,
            origin: 'http://127.0.0.1:' + targetPort,
            optInVerified: true,
          });
        }

        // ---------------- POST /api/analyze-url (single-visit probe, max 1 in-flight) ----------------
        if (req.method === 'POST' && pathname === '/api/analyze-url') {
          if (!canRunTests(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          const input = await readJsonBody(req, 4096);
          let rawUrl = typeof input?.url === 'string' ? input.url.trim() : '';
          if (!rawUrl || rawUrl.length > 2048) return reply(400, 'Enter a valid http:// or https:// URL.');
          if (!/^https?:\/\//i.test(rawUrl)) {
            if (rawUrl.includes('://')) return reply(400, 'Only http:// and https:// URLs are supported.');
            rawUrl = 'https://' + rawUrl;
          }
          let targetUrl;
          try {
            targetUrl = new URL(rawUrl);
          } catch {
            return reply(400, 'Enter a valid http:// or https:// URL.');
          }
          if (
            !['http:', 'https:'].includes(targetUrl.protocol) ||
            targetUrl.username ||
            targetUrl.password ||
            !targetUrl.hostname ||
            targetUrl.hostname.length > 255
          ) {
            return reply(400, 'Enter a valid http:// or https:// URL without credentials.');
          }
          if (analyzingUrl) return reply(409, 'Another URL analysis is already in progress.');
          analyzingUrl = true;
          try {
            let currentUrl = targetUrl;
            let redirects = 0;
            const startMs = performance.now();
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            try {
              let resProbe;
              while (true) {
                resProbe = await fetch(currentUrl.href, {
                  method: 'GET',
                  redirect: 'manual',
                  signal: controller.signal,
                  headers: {
                    'user-agent': 'LoadLab-SingleVisit/' + VERSION,
                    accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
                  },
                });
                const loc = resProbe.headers.get('location');
                if (resProbe.status >= 300 && resProbe.status < 400 && loc) {
                  await resProbe.body?.cancel().catch(() => {});
                  if (redirects >= 5) return reply(502, 'Target exceeded maximum redirect limit (5).');
                  let nextUrl;
                  try {
                    nextUrl = new URL(loc, currentUrl.href);
                  } catch {
                    return reply(502, 'Redirect target URL was invalid.');
                  }
                  if (!['http:', 'https:'].includes(nextUrl.protocol) || nextUrl.username || nextUrl.password) {
                    return reply(502, 'Redirect target used an unsupported URL scheme.');
                  }
                  currentUrl = nextUrl;
                  redirects++;
                  continue;
                }
                break;
              }
              const ttfbMs = Math.max(1, Math.round(performance.now() - startMs));
              const maxBytes = 5 * 1024 * 1024;
              let totalBytes = 0;
              let truncated = false;
              if (resProbe.body) {
                const reader = resProbe.body.getReader();
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  totalBytes += value.byteLength;
                  if (totalBytes >= maxBytes) {
                    totalBytes = maxBytes;
                    truncated = true;
                    await reader.cancel().catch(() => {});
                    break;
                  }
                }
              }
              const loadMs = Math.max(ttfbMs, Math.round(performance.now() - startMs));
              const contentType = (resProbe.headers.get('content-type') || '').split(';')[0].trim();
              const serverHdr = resProbe.headers.get('server') || '';
              const cacheControl = resProbe.headers.get('cache-control') || '';
              const contentEncoding = resProbe.headers.get('content-encoding') || '';
              storage.record(identity.name, 'analyze_url');
              return reply(200, {
                origin: currentUrl.origin,
                finalUrl: currentUrl.origin + currentUrl.pathname,
                observed: new Date().toISOString(),
                status: resProbe.status,
                ttfbMs,
                domMs: loadMs,
                loadMs,
                bytes: totalBytes,
                contentType,
                server: serverHdr,
                cacheControl,
                contentEncoding,
                redirects,
                truncated,
                provenance: 'single_visit_probe',
                resources: [{ ms: loadMs, bytes: totalBytes }],
              });
            } catch (err) {
              if (err?.name === 'AbortError') return reply(502, 'Request timed out after 15 seconds.');
              return reply(502, 'Could not fetch URL: ' + (err?.cause?.message || err?.message || 'network error'));
            } finally {
              clearTimeout(timer);
            }
          } finally {
            analyzingUrl = false;
          }
        }

        // ---------------- Legacy-strict routes (2048-byte limit, operator+) ----------------
        const runActionMatch = /^\/api\/runs\/([a-f0-9-]{36})\/(pause|resume|stop)$/.exec(pathname);
        if (req.method === 'POST' && (pathname === '/api/runs' || pathname === '/api/domains' || runActionMatch)) {
          if (!canRunTests(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          const input = await readJsonBody(req, 2048);
          if (!(await stillAllowed())) return reply(403, 'Operator access changed.');
          if (pathname === '/api/domains') {
            return reply(200, await domains.change(identity.name, input, stillAllowed));
          }
          if (runActionMatch) {
            await lab.control(runActionMatch[1], runActionMatch[2], identity.name);
            return reply(200, lab.snapshot());
          }
          // POST /api/runs with optional Idempotency-Key
          const idemKey = req.headers['idempotency-key'];
          if (typeof idemKey === 'string' && idemKey.length >= 1 && idemKey.length <= 128) {
            const scoped = actorOrgId + ':' + idemKey;
            if (idempotency.has(scoped)) {
              const existingId = idempotency.get(scoped);
              const snap = lab.snapshot();
              if (snap?.id === existingId) return reply(200, snap);
              const saved = storage.getReport(existingId, actorOrgId);
              if (saved?.report) return reply(200, saved.report);
            }
          }
          const config = validate(input);
          const started = lab.start(config, identity.name);
          if (typeof idemKey === 'string' && idemKey.length >= 1 && idemKey.length <= 128) {
            idempotency.set(actorOrgId + ':' + idemKey, started.id);
            if (idempotency.size > 100) idempotency.delete(idempotency.keys().next().value);
          }
          return reply(201, started);
        }

        // ---------------- Session revocation ----------------
        const revokeSessionMatch = /^\/api\/auth\/sessions\/([a-f0-9-]{36})\/revoke$/.exec(pathname);
        if (req.method === 'POST' && revokeSessionMatch) {
          if (!canReadAudit(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          return reply(200, storage.revokeSession(identity.name, actorOrgId, revokeSessionMatch[1]));
        }

        // ---------------- Organisations ----------------
        if (req.method === 'POST' && pathname === '/api/orgs') {
          if (!canManageOrg(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Organisation admin or operator access required.');
          }
          const input = validateOrgInput(await readJsonBody(req, 16384));
          return reply(201, storage.createOrg(identity.name, input));
        }
        const orgMatch = /^\/api\/orgs\/([A-Za-z0-9._-]{1,64})$/.exec(pathname);
        if (req.method === 'PUT' && orgMatch) {
          if (!canManageOrg(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Organisation admin or operator access required.');
          }
          assertOrgAccess(identity, orgMatch[1]);
          const patch = validateOrgInput(await readJsonBody(req, 16384), { partial: true });
          return reply(200, storage.updateOrg(identity.name, orgMatch[1], patch));
        }

        // ---------------- Projects ----------------
        if (req.method === 'POST' && pathname === '/api/projects') {
          if (!canManageOrg(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Organisation admin or operator access required.');
          }
          const raw = await readJsonBody(req, 16384);
          if (raw?.orgId && raw.orgId !== actorOrgId) {
            storage.record(identity.name, 'denied.cross_org');
            return reply(403, 'Cannot create project in another organisation.');
          }
          const input = validateProjectInput(raw);
          return reply(201, storage.createProject(identity.name, actorOrgId, input));
        }
        const projectMatch = /^\/api\/projects\/([A-Za-z0-9._-]{1,64})$/.exec(pathname);
        if (req.method === 'PUT' && projectMatch) {
          if (!canManageOrg(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Organisation admin or operator access required.');
          }
          const existing = storage.getProject(projectMatch[1]);
          if (existing) assertOrgAccess(identity, existing.orgId);
          const patch = validateProjectInput(await readJsonBody(req, 16384), { partial: true });
          return reply(200, storage.updateProject(identity.name, actorOrgId, projectMatch[1], patch));
        }

        // ---------------- Memberships ----------------
        if (req.method === 'POST' && pathname === '/api/memberships') {
          if (!canManageMemberships(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Admin or operator access required.');
          }
          const input = validateMembershipInput(await readJsonBody(req, 8192));
          return reply(201, storage.addMembership(identity.name, actorOrgId, input));
        }
        const membershipMatch = /^\/api\/memberships\/([a-f0-9-]{36})$/.exec(pathname);
        if (req.method === 'DELETE' && membershipMatch) {
          if (!canManageMemberships(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Admin or operator access required.');
          }
          return reply(200, storage.removeMembership(identity.name, actorOrgId, membershipMatch[1]));
        }

        // ---------------- Report metadata & deletion ----------------
        const metaMatch = /^\/api\/reports\/([a-f0-9-]{36})\/meta$/.exec(pathname);
        if (req.method === 'POST' && metaMatch) {
          if (!canTagReports(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Reviewer or operator access required.');
          }
          const patch = validateReportMetaInput(await readJsonBody(req, 8192));
          return reply(200, storage.upsertReportMeta(identity.name, actorOrgId, metaMatch[1], patch));
        }
        const reportDeleteMatch = /^\/api\/reports\/([a-f0-9-]{36})$/.exec(pathname);
        if (req.method === 'DELETE' && reportDeleteMatch) {
          if (!canDeleteReports(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          return reply(200, storage.deleteReport(identity.name, actorOrgId, reportDeleteMatch[1]));
        }

        // ---------------- Telemetry correlation import ----------------
        if (req.method === 'POST' && pathname === '/api/telemetry') {
          if (!canRunTests(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          const body = await readJsonBody(req, 262144);
          const format = body?.format === 'csv' ? 'csv' : 'json';
          const source = String(body?.source || 'imported-telemetry').replace(/[^A-Za-z0-9._ -]/g, '').slice(0, 64) || 'imported-telemetry';
          const runId = typeof body?.runId === 'string' && /^[a-f0-9-]{36}$/.test(body.runId) ? body.runId : null;
          let targetRun = null;
          if (runId) {
            const found = storage.getReport(runId, actorOrgId);
            if (found?.forbidden) {
              storage.record(identity.name, 'denied.cross_org');
              return reply(403, 'Cannot correlate telemetry with another organisation’s report.');
            }
            targetRun = found?.report ?? null;
          }
          const samples = parseServerTelemetry(body?.data, format);
          const summary = correlateTelemetry(targetRun, samples);
          return reply(
            201,
            storage.saveTelemetry(identity.name, actorOrgId, {
              projectId: typeof body?.projectId === 'string' ? body.projectId : DEFAULT_PROJECT_ID,
              runId,
              source,
              samples,
              summary,
            }),
          );
        }

        // ---------------- Report schedules ----------------
        if (req.method === 'POST' && pathname === '/api/schedules') {
          if (!canRunTests(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          const input = validateScheduleInput(await readJsonBody(req, 8192));
          return reply(201, storage.saveSchedule(identity.name, actorOrgId, input));
        }
        const schedRunMatch = /^\/api\/schedules\/([a-f0-9-]{36})\/run$/.exec(pathname);
        if (req.method === 'POST' && schedRunMatch) {
          if (!canRunTests(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          return reply(200, storage.markScheduleRun(identity.name, actorOrgId, schedRunMatch[1]));
        }
        const schedDelMatch = /^\/api\/schedules\/([a-f0-9-]{36})$/.exec(pathname);
        if (req.method === 'DELETE' && schedDelMatch) {
          if (!canRunTests(identity.role)) {
            storage.record(identity.name, 'denied');
            return reply(403, 'Operator access required.');
          }
          return reply(200, storage.deleteSchedule(identity.name, actorOrgId, schedDelMatch[1]));
        }

        return reply(404, 'Not found.');
      } catch (err) {
        if (res.headersSent || res.destroyed) return;
        if (err instanceof ForbiddenError) {
          try {
            if (identity) storage.record(identity.name, 'denied.cross_org');
          } catch {}
          return reply(403, err.message);
        }
        if (err?.status === 413) return reply(413, err.message);
        if (err?.status === 404) return reply(404, err.message);
        if (err?.status === 403) return reply(403, err.message);
        if (err?.code === 'SQLITE_CONSTRAINT') return reply(409, 'Resource already exists or violates constraints.');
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
    obs.close();
    await lab.close();
    storage.close();
    throw err;
  }
  origin = 'http://127.0.0.1:' + server.address().port;
  obs.log('info', 'server_ready', { origin, schemaVersion: storage.schemaVersion() });
  return {
    origin,
    accessKey: temporary?.key,
    async close() {
      closing = true;
      const done = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await lab.close();
      obs.close();
      storage.close();
      await done;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = serviceConfig(process.env.LAB_DATA_DIR || '.lab-data');
  const openAccess =
    process.env.LAB_REQUIRE_AUTH !== '1' &&
    process.env.LAB_POLICY === undefined &&
    process.env.LAB_SEAL_KEY === undefined;
  const app = await serve({
    ...cfg,
    port: Number(process.env.PORT ?? 3000),
    appPort: process.env.LAB_APP_PORT ? Number(process.env.LAB_APP_PORT) : undefined,
    openAccess,
    domainVerificationEnabled: !openAccess,
    logStream: (line) => console.log(line),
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

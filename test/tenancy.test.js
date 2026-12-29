import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { serve } from '../proxy-server.js';
import { defaults } from '../model.js';

const key = () => randomBytes(32).toString('hex');

test('multi-org data isolation and 5-role permissions matrix are strictly enforced', async (t) => {
  const users = [
    { name: 'alpha-admin', role: 'org_admin', orgId: 'org-alpha', key: key() },
    { name: 'alpha-reviewer', role: 'reviewer', orgId: 'org-alpha', key: key() },
    { name: 'alpha-viewer', role: 'viewer', orgId: 'org-alpha', key: key() },
    { name: 'beta-admin', role: 'org_admin', orgId: 'org-beta', key: key() },
  ];
  const [alphaAdmin, alphaReviewer, alphaViewer, betaAdmin] = users;
  const app = await serve({ users });
  t.after(() => app.close());

  async function req(method, path, actor, body) {
    return fetch(app.origin + '/api/' + path, {
      method,
      headers: {
        origin: app.origin,
        'x-load-lab': 'dashboard',
        authorization: 'Bearer ' + actor.key,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  // Create org-beta explicitly so org settings exist for beta
  const betaOrg = await req('POST', 'orgs', betaAdmin, { id: 'org-beta', slug: 'org-beta', name: 'Beta Corp' });
  // Note: org_admin of org-beta creates a project scoped to org-beta
  assert.ok([201, 409].includes(betaOrg.status));

  // Alpha admin creates a project in org-alpha
  const projRes = await req('POST', 'projects', alphaAdmin, {
    slug: 'alpha-web',
    name: 'Alpha Web',
    slo: { p95Ms: 250, errorRatePct: 0.5, availabilityPct: 99.5 },
  });
  assert.equal(projRes.status, 201);
  const alphaProj = await projRes.json();
  assert.equal(alphaProj.orgId, 'org-alpha');

  // Beta admin cannot read org-alpha projects via orgId override or update them
  assert.equal((await req('GET', 'projects?orgId=org-alpha', betaAdmin)).status, 403);
  assert.equal(
    (await req('PUT', 'projects/' + alphaProj.id, betaAdmin, { name: 'Hijacked' })).status,
    403,
  );
  assert.equal((await req('PUT', 'orgs/org-alpha', betaAdmin, { name: 'Hijacked' })).status, 403);

  // Beta admin cannot create project inside org-alpha
  assert.equal(
    (await req('POST', 'projects', betaAdmin, { orgId: 'org-alpha', slug: 'x', name: 'Bad' })).status,
    403,
  );

  // Reviewer can tag reports but cannot run tests, delete reports, or read audit
  const started = await (await req('POST', 'runs', alphaAdmin, defaults)).json();
  const stopped = await (await req('POST', `runs/${started.id}/stop`, alphaAdmin, {})).json();
  assert.equal(stopped.state, 'stopped');

  assert.equal((await req('POST', 'runs', alphaReviewer, defaults)).status, 403);
  assert.equal((await req('GET', 'audit', alphaReviewer)).status, 403);
  assert.equal((await req('DELETE', 'reports/' + stopped.id, alphaReviewer)).status, 403);
  assert.equal(
    (
      await req('POST', `reports/${stopped.id}/meta`, alphaReviewer, {
        releaseTag: 'v2.3.0',
        tags: ['smoke'],
        notes: 'Reviewed by QA',
        isBaseline: true,
      })
    ).status,
    200,
  );

  // Viewer cannot tag reports or create projects
  assert.equal(
    (await req('POST', `reports/${stopped.id}/meta`, alphaViewer, { releaseTag: 'bad' })).status,
    403,
  );
  assert.equal(
    (await req('POST', 'projects', alphaViewer, { slug: 'v', name: 'Nope' })).status,
    403,
  );

  // Beta admin cannot read, compare, tag, export, or delete org-alpha's report
  assert.equal((await req('GET', 'reports?orgId=org-alpha', betaAdmin)).status, 403);
  assert.equal((await req('GET', `reports/${stopped.id}/executive`, betaAdmin)).status, 403);
  assert.equal(
    (await req('GET', `reports/compare?baseline=${stopped.id}&candidate=${stopped.id}`, betaAdmin)).status,
    403,
  );
  assert.equal(
    (await req('POST', `reports/${stopped.id}/meta`, betaAdmin, { releaseTag: 'hijack' })).status,
    403,
  );
  assert.equal((await req('DELETE', `reports/${stopped.id}`, betaAdmin)).status, 403);
  assert.equal(
    (
      await req('POST', 'telemetry', betaAdmin, {
        runId: stopped.id,
        source: 'evil',
        data: [{ timestamp: '2026-12-29T00:00:00Z', cpuPct: 90 }],
      })
    ).status,
    403,
  );

  // Memberships CRUD scoped to org-alpha
  const m = await (
    await req('POST', 'memberships', alphaAdmin, { actor: 'alice', role: 'reviewer', projectId: alphaProj.id })
  ).json();
  assert.equal((await (await req('GET', 'memberships', alphaAdmin)).json()).length, 1);
  assert.equal((await (await req('GET', 'memberships', betaAdmin)).json()).length, 0);
  assert.equal((await req('DELETE', 'memberships/' + m.id, betaAdmin)).status, 404);
  assert.equal((await req('DELETE', 'memberships/' + m.id, alphaAdmin)).status, 200);

  // Cross-org denials were audited
  const audit = await (await req('GET', 'audit?action=denied.cross_org', alphaAdmin)).json();
  assert.ok(audit.length >= 4);
});

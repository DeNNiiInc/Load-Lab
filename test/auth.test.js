import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildEntraDiscoveryUrl,
  createJwksResolver,
  createOidcClient,
  generatePkce,
  issueSessionToken,
  resolveRoleFromClaims,
  sha256Hex,
} from '../auth.js';
import { enterprise } from '../enterprise.js';
import { serve } from '../proxy-server.js';

const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('PKCE generation and Microsoft Entra ID discovery URL validation', () => {
  const pkce = generatePkce();
  assert.equal(pkce.method, 'S256');
  assert.ok(pkce.codeVerifier.length >= 43);
  assert.ok(pkce.codeChallenge.length >= 43);
  assert.notEqual(pkce.codeVerifier, pkce.codeChallenge);

  const entraUrl = buildEntraDiscoveryUrl('contoso.onmicrosoft.com');
  assert.equal(
    entraUrl,
    'https://login.microsoftonline.com/contoso.onmicrosoft.com/v2.0/.well-known/openid-configuration',
  );
  assert.throws(() => buildEntraDiscoveryUrl('bad tenant/path'));
});

test('OIDC discovery, PKCE login/callback, group/role mapping, and JWKS rotation', async () => {
  const oldPair = await generateKeyPair('RS256');
  const newPair = await generateKeyPair('RS256');
  const oldJwk = { ...(await exportJWK(oldPair.publicKey)), kid: 'k1' };
  const newJwk = { ...(await exportJWK(newPair.publicKey)), kid: 'k2' };

  let servedKeys = [oldJwk];
  let tokenExchangeBody = null;
  const mockFetch = async (url, init) => {
    if (url.endsWith('.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          issuer: 'https://idp.example.org',
          authorization_endpoint: 'https://idp.example.org/authorize',
          token_endpoint: 'https://idp.example.org/token',
          jwks_uri: 'https://idp.example.org/jwks',
          end_session_endpoint: 'https://idp.example.org/logout',
        }),
        { status: 200 },
      );
    }
    if (url === 'https://idp.example.org/token') {
      tokenExchangeBody = String(init.body);
      return new Response(JSON.stringify({ access_token: 'mock-at', id_token: 'mock-id' }), { status: 200 });
    }
    if (url === 'https://idp.example.org/jwks') {
      return new Response(JSON.stringify({ keys: servedKeys }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const client = createOidcClient(
    {
      discoveryUrl: 'https://idp.example.org/.well-known/openid-configuration',
      clientId: 'load-lab-web',
      redirectUri: 'http://127.0.0.1:3000/auth/oidc/callback',
      scopes: ['openid', 'profile'],
    },
    { fetchImpl: mockFetch },
  );

  const login = await client.beginLogin();
  assert.match(login.authorizationUrl, /code_challenge_method=S256/);
  const exchanged = await client.completeCallback({ code: 'abc123', state: login.state });
  assert.equal(exchanged.accessToken, 'mock-at');
  assert.match(tokenExchangeBody, /code_verifier=/);
  await assert.rejects(() => client.completeCallback({ code: 'abc123', state: login.state }), /invalid/i);

  // Group/role claim resolution picks highest mapped role
  const roleRes = resolveRoleFromClaims(
    { sub: 'entra-u1', preferred_username: 'alice.ops', groups: ['grp-viewers', 'grp-admins'] },
    { subjects: [], groupRoleMap: { 'grp-viewers': 'viewer', 'grp-admins': 'org_admin' } },
  );
  assert.deepEqual(roleRes, { name: 'alice.ops', role: 'org_admin' });

  // JWKS resolver refreshes on unknown kid
  const resolver = createJwksResolver({
    staticJwks: { keys: [oldJwk] },
    jwksUri: 'https://idp.example.org/jwks',
    fetchImpl: mockFetch,
    cooldownMs: 0,
  });
  const tokenNew = await new SignJWT({ sub: 'u1' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k2' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(newPair.privateKey);
  servedKeys = [newJwk];
  const resolvedSet = await resolver(tokenNew);
  assert.ok(resolvedSet);
});

test('service identities, OIDC callback endpoint, sessions, and logout work end to end', async (t) => {
  const dir = folder(t);
  const policyFile = join(dir, 'policy.json');
  const sealFile = join(dir, 'seal.key');
  const db = join(dir, 'reports.sqlite');
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const svcSecret = randomBytes(24).toString('base64url');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'corp-1' };

  const policy = {
    issuer: 'https://idp.example.org',
    audience: 'load-lab',
    tenant: 'acme',
    subjects: [{ sub: 'u-admin', name: 'admin', role: 'org_admin' }],
    groupRoleMap: { 'loadlab-reviewers': 'reviewer' },
    serviceIdentities: [
      { id: 'ci-bot', name: 'ci-runner', role: 'operator', keyHash: sha256Hex(svcSecret) },
    ],
    jwks: { keys: [jwk] },
    oidc: {
      discoveryUrl: 'https://idp.example.org/.well-known/openid-configuration',
      clientId: 'load-lab-ui',
      redirectUri: 'http://127.0.0.1:3000/auth/oidc/callback',
    },
  };
  writeFileSync(policyFile, JSON.stringify(policy));
  writeFileSync(sealFile, randomBytes(32).toString('hex'));

  const validJwt = await new SignJWT({
    iss: policy.issuer,
    aud: policy.audience,
    sub: 'u-admin',
    tid: 'acme',
  })
    .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'corp-1' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);

  const reviewerJwt = await new SignJWT({
    iss: policy.issuer,
    aud: policy.audience,
    sub: 'u-group-rev',
    tid: 'acme',
    groups: ['loadlab-reviewers'],
    preferred_username: 'group-reviewer',
  })
    .setProtectedHeader({ alg: 'RS256', typ: 'at+jwt', kid: 'corp-1' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);

  const mockFetch = async (url) => {
    if (url.endsWith('.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          issuer: policy.issuer,
          authorization_endpoint: 'https://idp.example.org/auth',
          token_endpoint: 'https://idp.example.org/token',
          jwks_uri: 'https://idp.example.org/jwks',
          end_session_endpoint: 'https://idp.example.org/logout',
        }),
        { status: 200 },
      );
    }
    if (url === 'https://idp.example.org/token') {
      return new Response(JSON.stringify({ access_token: validJwt }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const access = enterprise(policyFile, sealFile, { fetchImpl: mockFetch });
  const app = await serve({ access, db });
  try {

  // Service identity works
  const svcRes = await fetch(app.origin + '/api/status', {
    headers: { authorization: `Bearer svc:ci-bot:${svcSecret}` },
  });
  assert.equal(svcRes.status, 200);
  const svcData = await svcRes.json();
  assert.equal(svcData.identity.name, 'ci-runner');
  assert.equal(svcData.identity.serviceIdentity, true);

  // Wrong service secret fails
  const badSvc = await fetch(app.origin + '/api/status', {
    headers: { authorization: 'Bearer svc:ci-bot:wrong-secret-value-12345' },
  });
  assert.equal(badSvc.status, 401);

  // Group-based reviewer JWT resolves correctly
  const revStatus = await fetch(app.origin + '/api/status', {
    headers: { authorization: 'Bearer ' + reviewerJwt },
  }).then((r) => r.json());
  assert.equal(revStatus.identity.role, 'reviewer');
  assert.equal(revStatus.identity.name, 'group-reviewer');

  // OIDC login + callback issues revocable session token
  const begin = await fetch(app.origin + '/auth/oidc/login').then((r) => r.json());
  assert.ok(begin.authorizationUrl.startsWith('https://idp.example.org/auth'));
  const cb = await fetch(
    `${app.origin}/auth/oidc/callback?code=good&state=${encodeURIComponent(begin.state)}`,
  ).then((r) => r.json());
  assert.ok(cb.token.startsWith('session:'));

  const sessStatus = await fetch(app.origin + '/api/status', {
    headers: { authorization: 'Bearer ' + cb.token },
  });
  assert.equal(sessStatus.status, 200);

  // Logout immediately revokes session
  const logout = await fetch(app.origin + '/api/auth/logout', {
    method: 'POST',
    headers: {
      origin: app.origin,
      'x-load-lab': 'dashboard',
      'content-type': 'application/json',
      authorization: 'Bearer ' + cb.token,
    },
    body: '{}',
  });
  assert.equal(logout.status, 200);

  const afterLogout = await fetch(app.origin + '/api/status', {
    headers: { authorization: 'Bearer ' + cb.token },
  });
  assert.equal(afterLogout.status, 401);
  } finally {
    await app.close();
  }
});

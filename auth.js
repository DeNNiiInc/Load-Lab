import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createLocalJWKSet, decodeProtectedHeader } from 'jose';
import { isValidRole, roleAtLeast } from './tenancy.js';

export function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function generatePkce() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge, method: 'S256' };
}

export function buildEntraDiscoveryUrl(entraTenantId) {
  if (typeof entraTenantId !== 'string' || !/^[a-zA-Z0-9.-]{2,128}$/.test(entraTenantId)) {
    throw Error('Invalid Microsoft Entra tenant ID.');
  }
  return `https://login.microsoftonline.com/${encodeURIComponent(entraTenantId)}/v2.0/.well-known/openid-configuration`;
}

function validateOidcUrl(url, allowLoopbackHttp) {
  const parsed = new URL(url);
  if (parsed.protocol === 'https:') return parsed.href;
  if (allowLoopbackHttp && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return parsed.href;
  }
  throw Error('OIDC endpoint URLs must use HTTPS.');
}

// In-memory TTL discovery cache. Pass allowLoopbackHttp=true only in isolated tests.
export function createOidcClient(oidcConfig, { fetchImpl = globalThis.fetch, allowLoopbackHttp = false, ttlMs = 300000 } = {}) {
  const pendingStates = new Map();
  let discoveryCache = null;
  let discoveryExpires = 0;

  const discoveryUrl =
    oidcConfig?.discoveryUrl ||
    (oidcConfig?.entraTenantId ? buildEntraDiscoveryUrl(oidcConfig.entraTenantId) : null);

  async function discover() {
    if (!discoveryUrl) throw Error('OIDC discovery URL is not configured.');
    validateOidcUrl(discoveryUrl, allowLoopbackHttp);
    if (discoveryCache && Date.now() < discoveryExpires) return discoveryCache;
    const res = await fetchImpl(discoveryUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw Error('OIDC discovery request failed with HTTP ' + res.status + '.');
    const doc = await res.json();
    for (const field of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
      if (typeof doc?.[field] !== 'string' || !doc[field]) {
        throw Error('OIDC discovery document missing ' + field + '.');
      }
      if (field !== 'issuer') validateOidcUrl(doc[field], allowLoopbackHttp);
    }
    discoveryCache = doc;
    discoveryExpires = Date.now() + ttlMs;
    return doc;
  }

  function prunePending() {
    const now = Date.now();
    for (const [state, entry] of pendingStates) {
      if (entry.expiresAt <= now) pendingStates.delete(state);
    }
    if (pendingStates.size > 256) {
      const oldest = pendingStates.keys().next().value;
      if (oldest) pendingStates.delete(oldest);
    }
  }

  async function beginLogin() {
    const doc = await discover();
    prunePending();
    const state = randomBytes(24).toString('base64url');
    const nonce = randomBytes(24).toString('base64url');
    const pkce = generatePkce();
    const scopes = Array.isArray(oidcConfig.scopes) && oidcConfig.scopes.length
      ? oidcConfig.scopes.join(' ')
      : 'openid profile email';
    pendingStates.set(state, {
      nonce,
      codeVerifier: pkce.codeVerifier,
      expiresAt: Date.now() + 300000,
    });
    const url = new URL(doc.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', oidcConfig.clientId);
    url.searchParams.set('redirect_uri', oidcConfig.redirectUri);
    url.searchParams.set('scope', scopes);
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge', pkce.codeChallenge);
    url.searchParams.set('code_challenge_method', pkce.method);
    return { authorizationUrl: url.href, state, nonce, codeChallenge: pkce.codeChallenge };
  }

  async function completeCallback({ code, state }) {
    prunePending();
    if (typeof code !== 'string' || !code || typeof state !== 'string' || !state) {
      throw Error('Missing authorization code or state.');
    }
    const entry = pendingStates.get(state);
    pendingStates.delete(state);
    if (!entry || entry.expiresAt <= Date.now()) {
      throw Error('OIDC login state is invalid or expired.');
    }
    const doc = await discover();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: oidcConfig.redirectUri,
      client_id: oidcConfig.clientId,
      code_verifier: entry.codeVerifier,
    });
    const res = await fetchImpl(doc.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw Error('OIDC token exchange failed with HTTP ' + res.status + '.');
    const tokens = await res.json();
    return {
      accessToken: tokens.access_token ?? null,
      idToken: tokens.id_token ?? null,
      expectedNonce: entry.nonce,
      issuer: doc.issuer,
      jwksUri: doc.jwks_uri,
      endSessionEndpoint: doc.end_session_endpoint ?? oidcConfig.endSessionEndpoint ?? null,
    };
  }

  return { discover, beginLogin, completeCallback };
}

// JWKS key resolver with rotation refresh on unknown `kid` and cooldown protection.
export function createJwksResolver({ staticJwks, jwksUri, fetchImpl = globalThis.fetch, allowLoopbackHttp = false, cooldownMs = 10000 } = {}) {
  let cachedKeys = Array.isArray(staticJwks?.keys) ? [...staticJwks.keys] : [];
  let keySet = cachedKeys.length ? createLocalJWKSet({ keys: cachedKeys }) : null;
  let lastFetch = 0;

  async function refresh() {
    if (!jwksUri) return false;
    validateOidcUrl(jwksUri, allowLoopbackHttp);
    if (Date.now() - lastFetch < cooldownMs) return false;
    lastFetch = Date.now();
    const res = await fetchImpl(jwksUri, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return false;
    const body = await res.json();
    if (!Array.isArray(body?.keys) || !body.keys.length) return false;
    const safeKeys = body.keys.filter((k) => k?.kty === 'RSA' && k.n && k.e && !k.d);
    if (!safeKeys.length) return false;
    cachedKeys = safeKeys;
    keySet = createLocalJWKSet({ keys: cachedKeys });
    return true;
  }

  return async function resolveKey(token) {
    let kid;
    try {
      kid = decodeProtectedHeader(token)?.kid;
    } catch {
      kid = undefined;
    }
    const hasKid = kid && cachedKeys.some((k) => k.kid === kid);
    if (!keySet || (kid && !hasKid)) {
      await refresh();
    }
    return keySet;
  };
}

// Resolve Load Lab role from subject policy or Entra ID / OIDC groups & roles claims.
export function resolveRoleFromClaims(payload, policy) {
  const mappedSubject = policy.subjects?.find((s) => s.sub === payload.sub);
  if (mappedSubject) {
    return { name: mappedSubject.name, role: mappedSubject.role };
  }
  const groupRoleMap = policy.groupRoleMap;
  if (!groupRoleMap || typeof groupRoleMap !== 'object') return null;
  const claims = [
    ...(Array.isArray(payload.groups) ? payload.groups : []),
    ...(Array.isArray(payload.roles) ? payload.roles : []),
  ].filter((c) => typeof c === 'string');
  let best = null;
  for (const claim of claims) {
    const mapped = groupRoleMap[claim];
    if (isValidRole(mapped) && (!best || roleAtLeast(mapped, best))) {
      best = mapped;
    }
  }
  if (!best) return null;
  const rawName = String(payload.preferred_username || payload.name || payload.sub || 'user')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 48);
  return { name: rawName || 'user', role: best };
}

export function issueSessionToken() {
  const raw = randomBytes(32).toString('hex');
  return {
    id: randomUUID(),
    token: 'session:' + raw,
    tokenHash: sha256Hex(raw),
  };
}

export function extractSessionToken(header) {
  if (typeof header !== 'string' || !/^Bearer session:[a-f0-9]{64}$/.test(header)) return null;
  return sha256Hex(header.slice('Bearer session:'.length));
}

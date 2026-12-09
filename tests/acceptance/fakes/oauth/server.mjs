// Fake Google (OIDC) and GitHub (OAuth 2.0) sign-in provider for the acceptance tests.
// Test-only: never deployed. No dependencies beyond Node's standard library.
//
// Endpoints mirror the real providers' paths under a /google or /github prefix
// (see ../README.md for the full list and the app settings that point at them).
// The login page signs in whoever's email is typed in, so every test can use a
// fresh @example.test user.

import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign as rsaSign } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 9100);
const PUBLIC_URL = required('PUBLIC_URL'); // as the browser reaches this server
const INTERNAL_URL = required('INTERNAL_URL'); // as the app reaches this server
// Comma-separated: the test Caddy (https://localhost/) and the production-Caddyfile one (https://localhost:8443/).
const REDIRECT_PREFIXES = required('ALLOWED_REDIRECT_PREFIXES').split(',').map((p) => p.trim());
const redirectAllowed = (uri) => REDIRECT_PREFIXES.some((p) => uri.startsWith(p));
const CLIENTS = {
  google: { id: required('GOOGLE_CLIENT_ID'), secret: required('GOOGLE_CLIENT_SECRET') },
  github: { id: required('GITHUB_CLIENT_ID'), secret: required('GITHUB_CLIENT_SECRET') },
};
const NAMED_USERS = ['alice@example.test', 'bob@example.test'];

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

// One RSA key per process, for Google-style ID tokens.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = randomBytes(8).toString('hex');
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: KID, use: 'sig', alg: 'RS256' };

const codes = new Map(); // code -> { provider, user, clientId, redirectUri, challenge, method, nonce, scope }
const tokens = new Map(); // access token -> { provider, user }

function userFor(provider, email) {
  const digest = createHash('sha256').update(`${provider}:${email.toLowerCase()}`).digest();
  const local = email.split('@')[0];
  if (provider === 'google') {
    // Google subject IDs are long decimal strings.
    const sub = '1' + BigInt('0x' + digest.subarray(0, 8).toString('hex')).toString().padStart(20, '0');
    return { id: sub, email, name: local };
  }
  // GitHub user IDs are integers.
  return { id: digest.readUInt32BE(0) & 0x7fffffff, email, name: local, login: local.replace(/[^A-Za-z0-9-]/g, '-') };
}

function send(res, status, body, headers = {}) {
  const isString = typeof body === 'string';
  res.writeHead(status, {
    'content-type': isString ? 'text/html; charset=utf-8' : 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(isString ? body : JSON.stringify(body));
}

function redirect(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}

async function readForm(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  const type = req.headers['content-type'] ?? '';
  if (type.includes('application/json')) return new URLSearchParams(Object.entries(JSON.parse(text || '{}')));
  return new URLSearchParams(text);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function idToken(clientId, user, nonce) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', kid: KID };
  const payload = {
    iss: `${INTERNAL_URL}/google`,
    aud: clientId,
    sub: user.id,
    email: user.email,
    email_verified: true,
    name: user.name,
    iat: now,
    exp: now + 600,
    ...(nonce ? { nonce } : {}),
  };
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  return `${input}.${rsaSign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

// --- Authorization (browser-facing) ---------------------------------------

function authorize(provider, url, res) {
  const p = url.searchParams;
  const clientId = p.get('client_id');
  const redirectUri = p.get('redirect_uri') ?? '';
  if (clientId !== CLIENTS[provider].id) return send(res, 400, `<h1>Unknown client_id</h1>`);
  if (!redirectAllowed(redirectUri)) return send(res, 400, `<h1>redirect_uri not allowed</h1>`);
  if (provider === 'google' && p.get('response_type') !== 'code') return send(res, 400, `<h1>response_type must be code</h1>`);

  const hidden = [...p.entries()]
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
    .join('\n');
  const named = NAMED_USERS.map(
    (email) => `<li><button type="submit" name="email" value="${escapeHtml(email)}">Continue as ${escapeHtml(email)}</button></li>`,
  ).join('\n');
  const title = provider === 'google' ? 'Fake Google sign-in' : 'Fake GitHub sign-in';
  send(
    res,
    200,
    `<!doctype html><html><head><title>${title}</title></head><body>
<h1>${title}</h1>
<p>Test-only provider. Synthetic @example.test users only.</p>
<form method="post" action="${PUBLIC_URL}/${provider}/login">
${hidden}
<label>Email <input name="email" type="email" autocomplete="off"></label>
<button type="submit">Sign in</button>
<button type="submit" name="deny" value="1">Cancel</button>
<ul>${named}</ul>
</form></body></html>`,
  );
}

async function login(provider, req, res) {
  const form = await readForm(req);
  const redirectUri = form.get('redirect_uri') ?? '';
  if (form.get('client_id') !== CLIENTS[provider].id || !redirectAllowed(redirectUri)) {
    return send(res, 400, '<h1>Bad sign-in request</h1>');
  }
  const back = new URL(redirectUri);
  const state = form.get('state');
  if (state !== null) back.searchParams.set('state', state);
  if (form.get('deny')) {
    back.searchParams.set('error', 'access_denied');
    return redirect(res, back.toString());
  }
  const email = (form.get('email') ?? '').trim();
  if (!/^[^@\s]+@example\.test$/i.test(email)) return send(res, 400, '<h1>Only @example.test emails</h1>');

  const code = randomBytes(24).toString('base64url');
  codes.set(code, {
    provider,
    user: userFor(provider, email),
    clientId: form.get('client_id'),
    redirectUri,
    challenge: form.get('code_challenge'),
    method: form.get('code_challenge_method') ?? 'plain',
    nonce: form.get('nonce'),
    scope: form.get('scope') ?? '',
  });
  setTimeout(() => codes.delete(code), 120_000).unref();
  back.searchParams.set('code', code);
  redirect(res, back.toString());
}

// --- Token exchange and user info (server-facing) ------------------------

async function token(provider, req, res) {
  const form = await readForm(req);
  let clientId = form.get('client_id');
  let clientSecret = form.get('client_secret');
  const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? '');
  if (basic) {
    const [id, secret] = Buffer.from(basic[1], 'base64').toString('utf8').split(':').map(decodeURIComponent);
    clientId = id;
    clientSecret = secret;
  }
  const fail = (error) => send(res, 400, { error });
  if (clientId !== CLIENTS[provider].id || clientSecret !== CLIENTS[provider].secret) return fail('invalid_client');
  if (provider === 'google' && form.get('grant_type') !== 'authorization_code') return fail('unsupported_grant_type');

  const code = form.get('code') ?? '';
  const grant = codes.get(code);
  codes.delete(code); // single use
  if (!grant || grant.provider !== provider || grant.clientId !== clientId) return fail('invalid_grant');
  if (form.has('redirect_uri') && form.get('redirect_uri') !== grant.redirectUri) return fail('invalid_grant');
  if (grant.challenge) {
    const verifier = form.get('code_verifier') ?? '';
    const computed = grant.method === 'S256' ? createHash('sha256').update(verifier).digest('base64url') : verifier;
    if (computed !== grant.challenge) return fail('invalid_grant');
  }

  const accessToken = randomBytes(24).toString('base64url');
  tokens.set(accessToken, { provider, user: grant.user });
  if (provider === 'google') {
    return send(res, 200, {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 3599,
      scope: grant.scope,
      id_token: idToken(clientId, grant.user, grant.nonce),
    });
  }
  const body = { access_token: accessToken, token_type: 'bearer', scope: grant.scope };
  if ((req.headers.accept ?? '').includes('application/json')) return send(res, 200, body);
  res.writeHead(200, { 'content-type': 'application/x-www-form-urlencoded' });
  res.end(new URLSearchParams(body).toString());
}

function bearer(provider, req) {
  const match = /^(?:Bearer|token) (.+)$/i.exec(req.headers.authorization ?? '');
  const entry = match && tokens.get(match[1]);
  return entry && entry.provider === provider ? entry.user : null;
}

// v3 (OIDC-style, "sub") and v2 ("id", what ASP.NET Core's Google handler reads), as Google serves them.
function googleUserInfo(req, res) {
  const user = bearer('google', req);
  if (!user) return send(res, 401, { error: 'invalid_token' });
  send(res, 200, { sub: user.id, email: user.email, email_verified: true, name: user.name, given_name: user.name });
}

function googleUserInfoV2(req, res) {
  const user = bearer('google', req);
  if (!user) return send(res, 401, { error: 'invalid_token' });
  send(res, 200, { id: user.id, email: user.email, verified_email: true, name: user.name, given_name: user.name });
}

function githubUser(req, res) {
  const user = bearer('github', req);
  if (!user) return send(res, 401, { message: 'Bad credentials' });
  send(res, 200, { id: user.id, login: user.login, name: user.name, email: user.email, type: 'User' });
}

function githubEmails(req, res) {
  const user = bearer('github', req);
  if (!user) return send(res, 401, { message: 'Bad credentials' });
  send(res, 200, [{ email: user.email, primary: true, verified: true, visibility: 'public' }]);
}

function discovery(res) {
  send(res, 200, {
    issuer: `${INTERNAL_URL}/google`,
    authorization_endpoint: `${PUBLIC_URL}/google/o/oauth2/v2/auth`,
    token_endpoint: `${INTERNAL_URL}/google/token`,
    userinfo_endpoint: `${INTERNAL_URL}/google/oauth2/v3/userinfo`,
    jwks_uri: `${INTERNAL_URL}/google/oauth2/v3/certs`,
    response_types_supported: ['code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: ['openid', 'email', 'profile'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['plain', 'S256'],
    claims_supported: ['sub', 'email', 'email_verified', 'name'],
  });
}

const routes = {
  'GET /health': (_req, res) => send(res, 200, { status: 'ok' }),
  'GET /google/.well-known/openid-configuration': (_req, res) => discovery(res),
  'GET /google/o/oauth2/v2/auth': (_req, res, url) => authorize('google', url, res),
  'POST /google/login': (req, res) => login('google', req, res),
  'POST /google/token': (req, res) => token('google', req, res),
  'GET /google/oauth2/v3/userinfo': googleUserInfo,
  'GET /google/oauth2/v2/userinfo': googleUserInfoV2,
  'GET /google/oauth2/v3/certs': (_req, res) => send(res, 200, { keys: [JWK] }),
  'GET /github/login/oauth/authorize': (_req, res, url) => authorize('github', url, res),
  'POST /github/login': (req, res) => login('github', req, res),
  'POST /github/login/oauth/access_token': (req, res) => token('github', req, res),
  'GET /github/api/user': githubUser,
  'GET /github/api/user/emails': githubEmails,
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', PUBLIC_URL);
  const handler = routes[`${req.method} ${url.pathname}`];
  try {
    if (handler) await handler(req, res, url);
    else send(res, 404, { error: 'not_found' });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, { error: 'server_error' });
  }
  console.log(`${req.method} ${url.pathname} -> ${res.statusCode}`);
}).listen(PORT, () => console.log(`fake sign-in provider on :${PORT}`));

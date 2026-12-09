# Acceptance and security tests

Black-box tests for `docs/verification.md`: Playwright drives the running app through Caddy (`https://localhost`), over HTTP and in Chromium. The tests check results in Postgres directly, and they never import application code. Security tests live in `../security` and share this package.

Everything here is a protected path: an implementer session must not change it.

## Run locally

Needs Docker and Node 22. Ports 80, 443, 8443, 9100, 9200 and 55432 must be free.

```sh
# .env at the repo root needs POSTGRES_PASSWORD, SITE_ADDRESS=localhost and
# API_KEY_HMAC_SECRET (any random string; the tests read it to check key hashes).
docker compose -p fm-acceptance -f docker-compose.yml -f tests/acceptance/compose.test.yml up --build --detach --wait

cd tests/acceptance
npm ci
npx playwright install chromium
npm test   # browser tests, then the production-startup tests; never both at once

docker compose -p fm-acceptance -f docker-compose.yml -f tests/acceptance/compose.test.yml down --volumes
```

Start from a fresh stack (`down --volumes`, then `up`) before rerunning. The client-IP spoofing test signs up 3 accounts through `caddy-production`, and they all come from your machine's one address. On a stack that still remembers them, that address has already used its signup allowance.

## What the stack provides

`compose.test.yml` adds two fakes, which never leave this folder:

- **`fakes/oauth`**: a fake Google (OIDC) and GitHub (OAuth 2.0) provider. Its login page signs in any `@example.test` email you type, with a stable provider user ID per email. Its **Cancel** button returns `error=access_denied`. It checks the client ID, client secret, `redirect_uri` (must start with `https://localhost/` or `https://localhost:8443/`) and PKCE, and each code works once. It passes `state` back untouched: checking it is the app's job.
- **`fakes/anthropic`**: a fake Anthropic API. `GET /v1/models` requires `anthropic-version` and answers 200 only for keys the tests register through its control endpoint. Every other key gets the real API's 401. A key registered as `server-error` gets a 500 whose body contains the key.

There are two entry points to the same app:

- **`https://localhost`** (the `caddy` service) uses `Caddyfile.test`. That's the production Caddyfile, except that the client IP the app sees comes from the `X-Test-Client-Ip` header. Each test uses its own synthetic address (198.18.0.0/15), so per-IP limits are testable and tests don't share one.
- **`https://localhost:8443`** (`caddy-production`) uses the repo's production `Caddyfile` unchanged. Only the client-IP spoofing test uses it. All its requests come from the Docker host's one real address. Caddy replaces `X-Forwarded-For` with that address, but it passes headers such as `X-Real-IP` and `Forwarded` through, so the app must not trust them.

## Contract the app must meet

These are the interfaces the tests use. Changing any of them means changing the tests, which needs the owner's approval.

### Configuration (environment variables)

| Setting | Meaning |
| --- | --- |
| `Auth__Google__ClientId`, `Auth__Google__ClientSecret` | Google OAuth client |
| `Auth__GitHub__ClientId`, `Auth__GitHub__ClientSecret` | GitHub OAuth client |
| `Auth__TestProvider__PublicUrl`, `Auth__TestProvider__InternalUrl` | The test sign-in provider. When set, Google and GitHub sign-in use the fake's endpoints: the browser is sent to `PublicUrl`, and the app calls `InternalUrl`. **In Production, the app exits non-zero with a message naming `Auth:TestProvider`.** |
| `Anthropic__BaseUrl` | Anthropic API base URL; defaults to `https://api.anthropic.com`. **In Production, any other value makes the app exit non-zero with a message naming `Anthropic:BaseUrl`.** |
| `ApiKeys__HmacSecret` | The HMAC key: `api_keys.KeyHash` = HMAC-SHA256(UTF-8 bytes of this value, the API key) |
| `ASPNETCORE_ENVIRONMENT` | `Testing` under this overlay |

Fake endpoints, relative to `PublicUrl` (browser) or `InternalUrl` (app):

| | Google | GitHub |
| --- | --- | --- |
| Authorize (browser) | `/google/o/oauth2/v2/auth` | `/github/login/oauth/authorize` |
| Token | `/google/token` | `/github/login/oauth/access_token` |
| User info | `/google/oauth2/v2/userinfo` (`id`), `/google/oauth2/v3/userinfo` (`sub`) | `/github/api/user`, `/github/api/user/emails` |
| OIDC discovery and keys | `/google/.well-known/openid-configuration`, `/google/oauth2/v3/certs` | — |

### HTTP API

| Endpoint | Behavior |
| --- | --- |
| `GET /api/auth/signin/{provider}` | `google` or `github`: redirects to the provider. After sign-in the browser returns to the app. |
| `POST /api/auth/signout` | 204. The session is ended server-side: a copy of the old cookie stops working. |
| `GET /api/me` | 200 `{ id, email, provider, activatedAt }`, where provider is `google` or `github` |
| `GET /api/accounts/{accountId}/api-key` | 200 `{ hint, validatedAt }`; 404 if there's no key |
| `PUT /api/accounts/{accountId}/api-key` | Body `{ "key": "…" }`. 200 `{ hint, validatedAt }`. 400 if the Anthropic API rejects the key, 409 if another account has it, 502 if the Anthropic API fails |
| `DELETE /api/accounts/{accountId}/api-key` | 204; cancels the account's queued generation jobs |
| `GET /api/test/endpoints` | Testing environment only: every routed endpoint, as `[{ "method": "GET", "route": "/api/health" }, …]` (`"*"` for any method) |

Anonymous calls to anything but sign-in, health and the client app get 401. Another user's `{accountId}`, or one that doesn't exist, gets 404. Every endpoint needs an entry in `../security/authorization-matrix.ts`.

Signing in is refused, with a message about the limit, for the 4th new account from one client IP in a day. Returning users aren't counted. The client IP is the address Caddy puts in `X-Forwarded-For`. Client-sent `X-Real-IP`, `Forwarded`, `X-Client-IP`, `CF-Connecting-IP`, `True-Client-IP` and `X-Test-Client-Ip` headers are ignored.

A sign-in callback works only in the browser that started that sign-in. Opened in another browser, it signs no one in and creates no account. The app checks this before redeeming the code: the same callback must still work afterwards in the browser that started it.

`GET /api/test/endpoints` must not list endpoints in Production. Serving the client's page there is fine.

### Pages

- `/` has "Sign in with Google" and "Sign in with GitHub" links or buttons.
- `/settings/api-key` shows SPEC.md's explanation ("…we treat it like a password…"), a field labelled "Anthropic API key" and a "Save key" button. After saving, it shows the hint. Every text field, the hint and any visible copy of the user's email are inside a `data-sensitive` element.

### Database

The tests read and seed the schema the app creates today (`server/FractalMultiverse.Api/Data/AppDbContext.cs`): tables `users`, `api_keys`, `trees`, `nodes` and `generation_jobs`, with quoted PascalCase columns (`"KeyHash"`, `"ActivatedAt"`, …) and enums stored as their names (`'Queued'`, `'Cancelled'`). Keep those names.

## Results

CI writes a table of results to the job summary (`scripts/summary.mjs`) and builds the evidence page (docs/verification.md, section 4). Every test gets a transcript of its API calls. Screenshots and video are recorded only for tests tagged `@ui`:

```ts
test('the home page offers sign-in with Google and with GitHub', { tag: '@ui' }, async ({ browser }) => { … });
```

Tag a test `@ui` when what it checks is something a person would want to see: a page, a message shown to the user, a flow through the UI. Don't tag tests that use the browser only to sign in or reach a state before checking the API or the database.

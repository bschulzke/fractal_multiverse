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
- **`fakes/anthropic`**: a fake Anthropic API (docs/verification.md, section 9). Every `/v1/` request needs `anthropic-version` and a key the tests registered; every other key gets the real API's 401. A key registered as `server-error` gets a 500 whose body contains the key. `GET /v1/models` lists several models per family, deliberately not in date order; the newest of each family by `created_at` is `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5`. `POST /v1/messages`:
  - checks the request against the Messages API's shape (`fakes/anthropic/shape.mjs`), and refuses a bad one with the real API's 400, or an unknown model with 404;
  - then answers with what the test scripted for that key, using `scriptMessages(key, responses, otherwise)` from `support/fake-anthropic.ts`. A step is a fixture name from `tests/fixtures/claude/`, an inline response, either one after `delayMs`, or `{ disconnect: true }`. The fake refuses fixtures and inline responses the real API couldn't send. A request with nothing scripted gets a 500 that says so.

  `messageRequestsWithKey(key)` returns what the app sent: each request's full body, header names, and any problems the fake found, with when it arrived (`at`), was answered (`answeredAt`) and ended from either side (`closedAt`), so tests can count calls in flight. Feature-specific fixtures (for example, the generation tool's output) go in `tests/fixtures/claude/` with a `description` and a `source` (see its README).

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
| `Anthropic__TimeoutSeconds` | How long the app waits for one Claude call before giving up (a whole number of seconds). `6` under this overlay; the production default is the implementer's choice, at most 120. |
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

#### Trees and nodes

Enum values in requests and responses are lower case (`fixed`, `lazy`, `sonnet`, `custom`, `ready`); the database stores them as names (`'Fixed'`). Values SPEC.md doesn't set are in `PROPOSED` in `support/trees.ts`.

| Endpoint | Behavior |
| --- | --- |
| `POST /api/trees` | Body `{ title, seed, breadth, depth, timeMode, timeStep, minJump, maxJump, tone, generationMode, model }`. `model` is optional (default `sonnet`); `timeStep` is required in fixed mode, `minJump` and `maxJump` in adaptive mode. 201 with the tree (as `GET /api/trees/{treeId}`), whose only node is the seed: `title` is the tree's title, `summary` the seed text, origin `custom`, status `ready`, depth 0. 400 for any invalid setting, with a message; 403 if the account has no key; 409 at the node cap. Generates nothing. |
| `GET /api/trees` | 200 `[{ id, title, createdAt, updatedAt }]`, the caller's trees only |
| `GET /api/trees/{treeId}` | 200 `{ id, title, breadth, depth, timeMode, timeStep, minJump, maxJump, tone, generationMode, model, createdAt, updatedAt, nodes }`; each node is `{ id, parentId, depth, title, summary, timeLabel, timeOffset, divergence, origin, status, pinned, version, sortOrder }` |
| `PATCH /api/trees/{treeId}` | Body `{ title }`. 200 with the tree; changes only the title and `updatedAt`. 400 for an invalid title |
| `DELETE /api/trees/{treeId}` | 204; removes the tree, its nodes and its jobs, and lowers `NodeCount` to match |
| `GET /api/trees/{treeId}/export` | 200 `application/json` with `Content-Disposition: attachment; filename=….json`. The tree's settings and every node (`id, parentId, title, summary, timeLabel, timeOffset, divergence, origin, pinned`, …); nothing about the account |
| `POST /api/trees/{treeId}/nodes/{nodeId}/children` | Body `{ title, summary?, timeLabel?, timeOffset?, divergence? }`. 201 with the new node (origin `custom`, status `ready`, depth = parent's + 1). 400 for invalid fields, or if the parent is already at the tree's depth; 403 if the account has no key; 409 at the node cap. No Claude calls |
| `DELETE /api/trees/{treeId}/nodes/{nodeId}` | 204; removes the node and its subtree and lowers `NodeCount` by the number removed. 400 for the seed node (delete the tree instead) |

A node addressed through a tree it isn't in, or any tree or node of another account, gets 404.

**Node cap.** 5,000 nodes per user, seed nodes included. An operation that would go over it is refused with 409 and `{ error, requested, remaining }`; the `error` message names both numbers. `users.NodeCount` always equals the user's node rows.

**Rate limit.** 60 authenticated API requests per user per minute, whatever the client IP. Over it: 429 with `Retry-After` (seconds) and a generic message.

#### Generation

Values SPEC.md doesn't set are in `GENERATION` in `support/generation.ts`. Node and job statuses in the API are lower case (`pending`, `generating`, `ready`, `error`); the database stores their names (`'Generating'`, `'Queued'`).

| Endpoint | Behavior |
| --- | --- |
| `POST /api/trees/{treeId}/generate` | Body `{ idempotencyKey? }` (any string up to 100 characters). Starts generation: in full mode the whole tree, breadth-first, level by level; in lazy mode the first two levels (one if the tree's depth is 1). **202** `{ projectedNodes, projectedCalls }`: b + … + b^d and 1 + … + b^(d−1) in full mode, b + b² and 1 + b in lazy mode. Repeating it with the same `idempotencyKey` returns the original 202 body and creates nothing, even while the first is running or after it finished. Any other start of a tree that is generating, or already has generated nodes, gets **409** `{ error }`. Over the quota: **409** `{ error, requested, remaining }`, as for the node cap, and no job, node or Claude call is created. 403 without a key. |
| `POST /api/trees/{treeId}/nodes/{nodeId}/expand` | Lazy trees only. Generates that node's children (one call, b nodes), nothing below them. **202** `{ projectedNodes: b, projectedCalls: 1 }`. **409** `{ error }` if the tree is in full mode, or the node already has generated children, or isn't `ready` (`pending` or `generating`; for `error`, use retry); **400** if the node is at the tree's depth; quota and key as above. A refused expand makes no job and no call. |
| `POST /api/trees/{treeId}/nodes/{nodeId}/retry` | For a node in status `error` only (otherwise **409**). Generates its children again: in full mode, then everything below them down to the tree's depth; in lazy mode, its children (or, for the seed, the first step's two levels). After a failed edit or reroll, it runs that regeneration again instead, as `GET …/regeneration` describes it now (see "Editing and regeneration"). **202** with the projection; quota and key as above. |
| `GET /api/trees/{treeId}/events` | Server-sent events (`text/event-stream`) for that tree. Each time a node of the tree is added or its status changes: `event: node` with `data:` the node as `GET /api/trees/{treeId}` shows it. Nothing about any other tree. Comment lines (keep-alives) are allowed. |

**Nodes during generation.** `GET /api/trees/{treeId}` nodes gain `error`: for status `error`, a short generic message for the user (no stack trace, upstream error text or model output); otherwise `null`. A node's status describes generating **its children**: `pending` while its job is queued, `generating` while the call runs, `ready` when idle or done (leaves are `ready`), `error` when its job failed. A failed job's parent is `error` and offers retry. When the key was rejected (401), the message says the API key was rejected.

**Jobs.** One `generation_jobs` row per parent call, claimed with `FOR UPDATE SKIP LOCKED`. `Attempts` is the number of Claude calls made for it; `Status` ends `Done`, `Failed` or `Cancelled`. Jobs run oldest first, so generation is breadth-first. A call's children are saved in one transaction with the `users."NodeCount"` change and their own jobs (full mode), all or nothing. No call for a deeper level starts before every call for the level above it has started.

**Calls in flight.** At most 4 Claude calls per user at once; the calls of one level run in parallel up to that limit, and one user's calls never hold back another user's.

**Quota.** Accepted generation reserves its projected nodes until they are saved or the generation ends: `remaining` = 5,000 − `NodeCount` − nodes reserved by accepted generation still under way. Simultaneous starts at the boundary let exactly one through.

**Retries.** Each job makes at most 2 calls: the first, and one automatic retry when the output is malformed (anything not described below) or the call fails transiently (timeout, dropped connection, 429, 500, 529). A retry after a 429 waits at least its `retry-after`. A 401 is never retried. After that the job is `Failed`, its parent `error`, and nothing from it is stored.

**Deleting a key** cancels every queued and running job of that user at once (they are `Cancelled` when the 204 returns). A result that arrives afterwards is discarded.

**Restarts.** After the app is killed mid-job and restarted, every job left `Running` is detected as abandoned within 60 seconds and either resumed or rolled back: no job stays `Queued` or `Running`, no node stays `pending` or `generating`, and every parent has either none of a call's children or all of them. A rolled-back parent is `error`, with retry.

**Requests to Claude** (`POST /v1/messages`, checked through the fake's log):
- `tools` is exactly one tool, named `record_children` and marked `strict: true`. `tool_choice` is `{ "type": "auto" }` or left out, and the prompt tells the model to answer by calling `record_children`. Claude Opus 5.5 and Sonnet 5.5 refuse a forced `tool_choice` with a 400, so no model gets one.
- Its `input_schema` is an object that requires `children`: an array of objects, each requiring `title`, `summary`, `timeLabel`, `timeOffset` and `divergence`. The four text fields are strings and `timeOffset` is a number. Every object sets `additionalProperties: false`. Strict schemas can't carry length limits or item counts (`maxLength`, `minItems` above 1, `maxItems`), so the number of children and SPEC.md's limits go in the prompt and descriptions, and the app checks them on every answer (Validation, below).
- `output_config` is `{ "effort": "low" }`. `max_tokens` is a whole number from 4,096 to 32,000: it covers the model's thinking as well as its answer. No `metadata`, `stream`, `thinking`, `temperature`, `top_p` or `top_k`, and the last message is the user's (no prefilled answer). The fake refuses what each model refuses (`fakes/anthropic/shape.mjs`, `MODEL_RULES`), and the weekly live smoke test checks those rules against the real API.
- `model` is the newest model of the tree's family by `created_at` in `GET /v1/models`. The app reads that list at most once a day, not once per call.
- The text (system prompt and messages) holds: the seed text; the tree's settings (tone as its number from 0 to 100; the time mode, with the time step in fixed mode, or the minimum and maximum jumps in adaptive mode, as numbers of years); the branch from the root to the parent, with the title, summary and divergence of the parent and its 3 nearest ancestors, and only one line holding the title (no summary or divergence) for each older one; the title and summary of every existing child of the parent (custom or kept); and the number of children to return. Nothing from any other branch.
- Headers: `x-api-key` is the tree owner's own key; no `Authorization`; no header outside `accept`, `accept-encoding`, `anthropic-version`, `connection`, `content-length`, `content-type`, `host`, `transfer-encoding`, `user-agent`. The body holds nothing identifying the user (no email or account ID).

**Validation.** An answer may start with `thinking` or `text` blocks; the app reads only the `record_children` call. Output is used only if `stop_reason` is `tool_use`, it calls `record_children`, and it has exactly the number of children asked for, each with all five fields: non-blank `title` up to 120 characters, `summary` up to 1,200, `timeLabel` up to 60, `divergence` up to 200, and a finite number `timeOffset`. The app never parses children out of text.

#### Editing and regeneration

The helpers, the reference model and the routes are in `support/editing.ts`. Node origins are `generated`, `edited` and `custom`.

| Endpoint | Behavior |
| --- | --- |
| `PATCH /api/trees/{treeId}/nodes/{nodeId}` | Body `{ version, title?, summary?, timeLabel?, timeOffset?, divergence? }`. `version` is required and must be the node's current version: a different whole number gets **409** `{ error }`, a missing or non-integer one **400**. At least one other field is required; limits as for custom nodes (**400** otherwise). Other fields (`origin`, `status`, `pinned`, `stale`, `parentId`, `sortOrder`, `depth`, `id`) are ignored. Saves the given fields at once; the node's `version` goes up by one; a `generated` node becomes `edited` (a `custom` node, the seed included, stays `custom`); its `stale` flag clears. Then regenerates below it (below). **202** `{ node, projectedNodes, projectedCalls, removedNodes }`, with `node` as `GET /api/trees/{treeId}` shows it. 403 without a key. Over the quota: **409** `{ error, requested, remaining }` and nothing is saved, removed or started. |
| `GET /api/trees/{treeId}/nodes/{nodeId}/regeneration` | **200** `{ projectedNodes, projectedCalls, removedNodes }`: what an edit or reroll of the node would do now. Changes nothing. |
| `POST /api/trees/{treeId}/nodes/{nodeId}/reroll` | Body `{}`. Regenerates below the node exactly as an edit would, but leaves the node's text, origin and version as they are, and marks nothing stale. **202** `{ projectedNodes, projectedCalls, removedNodes }`. **400** if the node is at the tree's depth; **409** if it isn't `ready` (for `error`, use retry) or has no generated children to replace (a lazy node never expanded: use expand); quota and key as for an edit. |
| `PUT /api/trees/{treeId}/nodes/{nodeId}/pin` | Pins a `generated` or `edited` node. **200** with the node. Repeating it is harmless. **400** for a `custom` node or the seed. Changes nothing else, generates nothing, needs no key. |
| `DELETE /api/trees/{treeId}/nodes/{nodeId}/pin` | Unpins. **200** with the node; same rules as pinning. |
| `POST /api/trees/{treeId}/nodes/{nodeId}/keep` | Body `{}`. Clears a stale node's flag and changes nothing else. **200** with the node; **409** if the node isn't stale. Needs no key. |

**Nodes.** `GET /api/trees/{treeId}` nodes gain `stale` (boolean). A node's `status` still describes generating its children; `stale` is separate.

**What a regeneration from node A does,** for an edit or a reroll (`regenerationPlan` in `support/editing.ts` is the reference):
- **Nothing below A changes until every call of the regeneration has succeeded.** Until then `GET /api/trees/{treeId}` shows exactly the nodes it showed before, with their content, status, pin and `stale` as they were, and none of the new ones; A itself shows its new text and the status of its regeneration (`pending`, `generating`). When the last call succeeds, the removals, the new nodes and the `stale` flags all take effect together, and A is `ready`.
- **Cancelled:** every queued or running job for A or any node below it, when the 202 returns. An answer that arrives later is discarded.
- **Kept:** every pinned node and every custom node below A, and every node on the path from A down to one of them. Their content stays as it was. After an edit (not a reroll) every kept node becomes `stale`.
- **Removed:** every other node below A, edited nodes included. `NodeCount` goes down to match. `removedNodes` counts them.
- **Refilled:** A and each kept node above the tree's depth that had generated children, or whose children were being generated or had failed (`pending`, `generating` or `error`), get one call for the breadth minus their kept generated children (custom children don't count toward the breadth; no call if none are missing). In full mode each new child is then generated down to the tree's depth; in lazy mode nothing deeper. `projectedNodes` and `projectedCalls` count all of it.
- A node with nothing generated to replace (a leaf at the tree's depth, a custom node, a lazy node never expanded) gets no call, and an edit of it reports `0, 0, 0`.
- **Quota:** `requested` is `projectedNodes`; `remaining` is 5,000 − `NodeCount` − nodes reserved by generation under way. The nodes it will remove don't count as room, because they stay until it succeeds.
- **Failure** (docs/verification.md, section 6, invariant 3): if any call of the regeneration fails (after its one automatic retry), A becomes `error` with a generic message and retry, and keeps its edit. Every other node is exactly as it was before the edit or reroll: nothing removed, nothing from the calls that succeeded stored, no `stale` flag changed, `NodeCount` as it was. Retry on A runs the regeneration again from the tree as it is then; after an edit, its success marks the kept nodes `stale`, and after a reroll it marks nothing.
- **Concurrency:** simultaneous edits of one node from the same version: exactly one 202, the others 409. Simultaneous rerolls of one node: exactly one 202, the others 409.

No response, event, log line or `generation_jobs."Error"` ever contains a key.

Anonymous calls to anything but sign-in, health and the client app get 401. Another user's `{accountId}`, or one that doesn't exist, gets 404. Every endpoint needs an entry in `../security/authorization-matrix.ts`.

Signing in is refused, with a message about the limit, for the 4th new account from one client IP in a day. Returning users aren't counted. The client IP is the address Caddy puts in `X-Forwarded-For`. Client-sent `X-Real-IP`, `Forwarded`, `X-Client-IP`, `CF-Connecting-IP`, `True-Client-IP` and `X-Test-Client-Ip` headers are ignored.

A sign-in callback works only in the browser that started that sign-in. Opened in another browser, it signs no one in and creates no account. The app checks this before redeeming the code: the same callback must still work afterwards in the browser that started it.

`GET /api/test/endpoints` must not list endpoints in Production. Serving the client's page there is fine.

### Pages

- `/` has "Sign in with Google" and "Sign in with GitHub" links or buttons.
- `/settings/api-key` shows SPEC.md's explanation ("…we treat it like a password…"), a field labelled "Anthropic API key" and a "Save key" button. After saving, it shows the hint. Every text field, the hint and any visible copy of the user's email are inside a `data-sensitive` element.

- `/trees/{treeId}` shows every node in its own element with `data-node-id` set to the node's ID. Node elements are not nested inside each other. Each holds the node's title and, unless the node is `ready`, its status as a word ("Pending", "Generating", "Error"). A node in `error` also shows its message and a "Retry" button. In a lazy tree, a node that can be expanded has an "Expand" button. Before generation, a "Generate" button starts it, and the page shows the projected size as text such as "6 nodes" and "3 Claude calls". A refused start shows the server's message. New nodes and status changes appear without reloading the page.
- `/trees/new` has fields labelled "Title", "Seed", "Breadth", "Depth", "Tone" and "Time step (years)", selects labelled "Time mode" (Fixed, Adaptive), "Generation mode" (Full, Lazy) and "Model" (Haiku, Sonnet, Opus), and a "Create tree" button. Before anything is generated it shows the projected size as text such as "120 nodes" and "40 Claude calls". Creating a tree opens `/trees/{treeId}`, which shows the seed text.
- On `/trees/{treeId}`, every node element has an "Edit" button. "Edit" opens a form with fields labelled "Title", "Summary", "Time label" and "Divergence", filled with the node's values, which shows the regeneration size as text such as "6 nodes", "3 Claude calls" and "6 removed", and a "Save" button. Every `generated` or `edited` node above the tree's depth has a "Reroll" button, which shows the same size and a "Confirm" button; nothing starts before Confirm. Every `generated` or `edited` node has a "Pin" button, or, once pinned, shows "Pinned" and an "Unpin" button; the seed and custom nodes have neither. A stale node shows "Stale" and a "Keep" button. The page shows the result of each without a reload. After Save or Confirm, the old nodes stay on the page until the new ones arrive; then the removed ones disappear.

### Database

The tests read and seed the schema the app creates today (`server/FractalMultiverse.Api/Data/AppDbContext.cs`): tables `users`, `api_keys`, `trees`, `nodes` and `generation_jobs`, with quoted PascalCase columns (`"KeyHash"`, `"ActivatedAt"`, …) and enums stored as their names (`'Queued'`, `'Cancelled'`). Keep those names. Editing adds one column: `nodes."Stale"`, a boolean, false by default; node origins are stored as `'Generated'`, `'Edited'` and `'Custom'`.

## Results

CI writes a table of results to the job summary (`scripts/summary.mjs`) and builds the evidence page (docs/verification.md, section 4). Every test gets a transcript of its API calls. Screenshots and video are recorded only for tests tagged `@ui`:

```ts
test('the home page offers sign-in with Google and with GitHub', { tag: '@ui' }, async ({ browser }) => { … });
```

Tag a test `@ui` when what it checks is something a person would want to see: a page, a message shown to the user, a flow through the UI. Don't tag tests that use the browser only to sign in or reach a state before checking the API or the database.

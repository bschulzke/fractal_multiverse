# Multiverse Map — Technical Spec

Last updated: 2026-12-06

## Overview

A multi-user web app that turns a seed event into a branching map of alternate timelines. Claude generates the events, and each user pays for generation with their own Anthropic API key.

- **Seed:** the root node. A real historical moment, or the opening moment of a fictional world.
- **Node:** one discrete event. Its children are alternate next events.
- **Tree:** a seed, everything below it, and its generation settings.
- **Branch:** the path from the root to any node, read as one timeline.

Branches never merge: every node except the seed has exactly one parent.

## Features (MVP)

A user can create, grow, edit and save trees; every generation step shows its size before it runs.

- Create a tree from seed text and settings: breadth, depth, time mode, and tone (plausible to speculative).
- See the projected node count and Claude call count before generating.
- Generate fully, or lazily: two levels first, then a node's children when the user expands it.
- Watch nodes appear as they finish.
- Browse the tree: radial layout, pan, zoom, collapse, and a detail panel for the selected node.
- Edit a node; the generated nodes below it regenerate.
- Add custom child nodes by hand.
- Pin a node so it survives regeneration.
- Reroll a node's children.
- Save, load and delete trees; export a tree as JSON.

## Generation

Each Claude call takes one parent node and returns all of its children together, so siblings are written to diverge from each other and a tree costs one call per non-leaf node.

### Size

For breadth b and depth d, a full tree has b + b² + … + b^d nodes and needs 1 + b + … + b^(d−1) calls. Breadth 3 at depth 4 is 120 nodes from 40 calls. The UI shows both numbers before any generation starts.

### Context sent with each call

- The seed and the tree's settings.
- The branch from the root to the parent: full text for the nearest 4 ancestors, one-line summaries for older ones.
- Any existing children of the parent (kept or custom), so new siblings differ from them.
- How many children to return.

Sibling branches never see each other, so all calls at one level can run in parallel, up to the per-user concurrency limit.

### Time modes (set per tree)

- **Fixed:** each level advances one set step, such as one year. Depth equals time.
- **Adaptive:** the model jumps to the next significant divergence, within a minimum and maximum jump the user sets.

In both modes each node stores `timeOffset`, in years since the seed, so the layout can place nodes by time as well as by depth.

### Full and lazy modes

- **Full:** generates the whole tree breadth-first, level by level.
- **Lazy:** generates two levels, then generates a node's children when the user expands it.

### Output format

Each call uses tool use with a JSON schema. Every child returns `title`, `summary`, `timeLabel`, `timeOffset` and `divergence`. The server validates the output and enforces field length limits before saving. Malformed output gets one retry; after that the parent shows an error with a retry button.

### Models

Users pick Haiku, Sonnet or Opus for each tree; Sonnet is the default. The app always uses the newest model in each family: it reads the models list once a day and maps each family to its most recent model ID, so new releases need no deploy.

## Editing and regeneration

Editing a node regenerates the generated nodes below it; custom and pinned nodes survive and are flagged stale for the user to review.

### When the user saves an edit to node A

1. A's `origin` becomes `edited` and its `version` goes up by one.
2. Every queued or running job under A is cancelled. Any result that arrives tagged with an older parent version is discarded.
3. **Kept:** pinned nodes, custom nodes, and every node on the path between A and one of them. All kept nodes below A are marked `stale`.
4. **Deleted:** every other node below A.
5. **Refilled:** A and each kept node get new generated children, up to the tree's breadth. The prompt includes kept siblings so the new ones differ from them.

Custom children don't count toward breadth; they are always additions.

### Resolving a stale node

- **Keep:** clears the flag.
- **Edit:** clears the flag and runs the edit flow above from that node.
- **Regenerate** (generated nodes only): replaces the node, using the same keep rules for its subtree.

### Other actions

- **Reroll:** regenerates a node's children, using the same keep rules.
- **Add custom child:** the new node gets generated children down to the tree's depth (full mode) or when expanded (lazy mode).
- **Pin / unpin:** toggles whether a generated node survives regeneration.

## Data model

Five Postgres tables; the tree is stored as an adjacency list, with each node pointing to its parent.

| Table | Fields |
| --- | --- |
| `users` | id, provider (google, github), providerUserId, email, createdAt, activatedAt, nodeCount |
| `api_keys` | userId (unique), keyHash (unique), encryptedKey, keyHint (last 4 chars), validatedAt |
| `trees` | id, userId, title, breadth, depth, timeMode (fixed, adaptive), timeStep, minJump, maxJump, tone, generationMode (full, lazy), model (haiku, sonnet, opus), createdAt, updatedAt |
| `nodes` | id, treeId, parentId (null for the seed), title, summary, timeLabel, timeOffset, divergence, origin (generated, edited, custom), status (pending, generating, ready, stale, error), pinned, version, sortOrder, createdAt |
| `generation_jobs` | id, treeId, parentNodeId, parentVersion, status (queued, running, done, failed, cancelled), attempts, error, createdAt |

Indexes: `nodes (treeId, parentId)`, `generation_jobs (status, createdAt)`, and a unique index on `api_keys.keyHash`. `users.nodeCount` is updated in the same transaction as node inserts and deletes, so the cap check never needs a count query.

## Architecture and stack

A Vue front end talks to an ASP.NET Core API. A background worker in the same deployment runs all Claude calls, and Postgres holds data and the job queue.

```mermaid
flowchart LR
    Browser["Vue 3 app<br/>tree view and editor"] -- requests --> API["ASP.NET Core API<br/>sign-in, rate limits"]
    API -- "SSE push" --> Browser
    API -- "writes, enqueues" --> DB[("PostgreSQL<br/>trees, nodes, job queue,<br/>encrypted keys")]
    Worker["Generation worker<br/>decrypts key per job"] <-- "jobs, nodes" --> DB
    Worker -- "user's key" --> Claude["Claude API"]
```

The browser never sees a decrypted key; the API stores it and only the worker uses it.

- **Front end:** Vue 3, TypeScript, Vite. Radial tree layout from d3-hierarchy, drawn in SVG.
- **API:** ASP.NET Core. Handles OAuth sign-in, the built-in rate-limiting middleware, and CRUD for trees, nodes and keys.
- **Database:** PostgreSQL through EF Core, on its own Docker volume.
- **Job queue:** the `generation_jobs` table. Workers claim jobs with `SELECT … FOR UPDATE SKIP LOCKED`, so no separate queue service is needed.
- **Worker:** a hosted background service. It claims a job, decrypts the user's key, calls Claude, validates the output and saves the children.
- **Live updates:** after saving nodes the worker sends a Postgres `NOTIFY`. The API listens and pushes new nodes to the open tree over server-sent events.
- **Claude API:** called over HttpClient with the user's key.
- **Deployment:** Docker Compose with three services: the app (API and worker), Postgres, and a Caddy reverse proxy for TLS.

## Accounts and API keys

Users sign in with Google or GitHub, then register a working Anthropic API key before they can create anything. Each key can belong to only one account.

### Sign-in

OAuth through Google or GitHub; there are no passwords. An account counts as activated once it has a valid key. Accounts not activated within 30 days are deleted.

### Registering a key

1. The user pastes a key. The server confirms it works with a models-list request, which uses no tokens.
2. The server computes an HMAC-SHA256 of the key with a server-side secret and looks it up in `api_keys.keyHash`. If another account already has it, registration fails.
3. The server stores the hash, the key encrypted with ASP.NET Data Protection, and the last 4 characters as a display hint.
4. Replacing a key repeats these steps and deletes the old hash and ciphertext.

The hash is keyed (HMAC) so a leaked database can't be used to confirm whether a guessed key is registered.

### Handling rules

- The key is decrypted only inside the worker, for the length of one job.
- It is never sent back to the browser; the UI shows only the hint.
- A log filter removes anything matching `sk-ant-` from logs, exceptions and telemetry.
- The Data Protection key ring lives outside the database, so a database dump alone can't decrypt keys.
- Deleting a key cancels the user's queued jobs immediately.

### Explanation shown to users

Shown on the key settings page:

> Your API key pays for the text this app generates, so we treat it like a password. When you add it, we check that it works, then store it encrypted. It's decrypted only while one of your generation jobs is running, and it's never shown back to you or written to our logs. We also keep a one-way fingerprint of it, so the same key can't be used by more than one account. You can delete your key at any time, which stops all generation right away. We recommend creating a separate key just for this app, so you can revoke it in the Anthropic Console without affecting anything else.

## Limits and abuse protection

Each user's storage is capped at about 10 MB (5,000 nodes at roughly 2 KB each). Total storage therefore grows only with the number of accounts, and the sign-in and key requirements make accounts costly to create.

### Limits (starting values)

| Limit | Value |
| --- | --- |
| Nodes per user, all origins | 5,000 |
| Title / summary / divergence / time label | 120 / 1,200 / 200 / 60 characters |
| Concurrent generation jobs per user | 4 |
| Signups per IP address | 3 per day |
| API requests per user | 60 per minute |

Custom nodes count toward the node cap: they cost the user no API calls, so the cap is the only thing that limits them. Before any generation, the server compares the projected node count with the user's remaining quota and refuses with both numbers if it would go over. Length limits apply to user input and to model output.

### When space runs low

- Postgres runs on its own Docker volume, so a full database can't fill the host disk.
- At 70% of the volume, the admin gets an alert.
- At 80%, new trees and new generation are refused with a clear message. Reading, editing and deleting keep working.
- Accounts never activated with a key are deleted after 30 days.

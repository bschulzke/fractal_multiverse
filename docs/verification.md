# Verification

How every change to Fractal Multiverse is proven to work. The owner reviews **proof, not code**: plain-language acceptance criteria, CI results and an evidence page, all readable on a phone. Code review by a person is optional; the checks below are not.

The core risk this design addresses: an AI agent writes the code, and could also write (or weaken) the tests and the report. So:

1. The owner approves the checks before implementation starts, and later changes to them are flagged.
2. CI produces the evidence. An agent's own summary counts as a claim, never as proof.
3. Mutation testing proves the tests can catch real bugs.

## 1. The review loop

Each feature is one pull request, built by three kinds of agent session. Each role's instructions live in its own skill under `.claude/skills/` (`test-writer`, `adversary`, `implementer`), so a session loads only its own role and never reads how another role was told to think. `CLAUDE.md` holds only the rules every session shares.

The loop: **test-writer, adversary report, gaps back to a test-writer, the owner's approval of the tests plus the report, implementer.**

**Phase 1: acceptance (test-writer session).**
- Writes the feature's acceptance criteria as plain sentences in the PR description, numbered `C1`, `C2`, …, e.g. “C1: A user at their node limit gets a clear error, and no node is written.”
- Writes one test per sentence under `tests/acceptance/` or `tests/security/`. Acceptance tests are **black-box**: they drive the running app over HTTP or through the browser and assert on responses and database state, never on internal classes. That way they don't depend on code the implementer will write.
- Pushes. CI runs the new tests and they fail (there is no implementation yet). The failure reasons are the first evidence: they must fail on the missing behavior, not on a setup error.

**Phase 2: adversary (adversary session).**
- A fresh session that never sees the test-writer's reasoning: it may read anything it needs except the PR's conversation, the rest of the PR description beyond the criteria, the test-writer's commit message bodies, other sessions' notes and the other roles' skills. It can't change tests.
- For each criterion, it tries to write a wrong implementation that still passes the tests. It commits its report to `docs/adversary/pr-<number>.md`, in a commit of its own. Per criterion, the report says either:
  - **Gap**: a cheat that breaks the criterion and passes every test the PR adds or changes, with the cheating code and a link to the run that shows it passing. A gap is proof, not opinion, so the owner can trust it without reading the tests behind it.
  - **Held**: every meaningfully different cheat it tried (at least one), one line each, and the test that caught each one. That shows how hard it pushed, so a clean report means something.
- Gaps go back to a test-writer session, which changes the tests to catch the cheat. That makes the report stale, and a fresh adversary session attacks the new tests. The adversary never fixes tests itself.

**Owner approval.** Once the tests fail for the right reasons and the adversary report is current with no gaps, the owner reads the sentences, the failure reasons and the report, then adds the `verification-approved` label. The verification guard (section 3) records the commit it approved, which covers the report as well as the tests.

**Phase 3: implementation (implementer session).**
- Pushes commits to the same PR. It must not touch any protected path (section 3). If it does, the guard revokes the approval and flags the PR again.
- CI must end fully green, and it publishes the evidence page (section 4).
- A fresh-context review session compares the diff against the acceptance sentences and posts its findings to the PR. It doesn't approve anything itself.

**The owner merges** after reading the evidence page and the review findings.

Bug fixes follow the same loop: the reproducing test is Phase 1, and it must fail on the old code. Any PR that changes the acceptance or security tests, fixes included, needs a current adversary report.

### The adversary report check

The `Adversary report` job in `.github/workflows/checks.yml` (`.github/adversary-report/check.mjs`) enforces Phase 2. It runs on every pull request:

- **When a report is needed.** The PR changes any file under `tests/acceptance/`, `tests/security/` or `tests/fixtures/`, compared with its merge base. Dependency manifests (`package.json`, `package-lock.json`) don't count: Renovate updates them, and the dependency checks (section 2) cover them. A PR with no test changes passes.
- **When a report is current.** Its `Tests hash` line equals the hash of the PR's own test changes now: SHA-256 over each changed test file's path and git blob SHA at the PR's head (or `deleted`), sorted by path. Like the guard's approval, it covers only the PR's own changes, so updating the branch from `master` doesn't make the report stale, but any change to the PR's tests does. Anyone can compute it with `node .github/adversary-report/check.mjs hash`.
- **When a report is real.** It has a section per criterion, numbered in order; each names test files that exist, and together they name every spec file the PR adds or changes. Held needs at least one attempt, all distinct, each in a full sentence and naming the test file that caught it. Gap needs the cheating code, what it breaks and the run that shows it. Placeholders fail. The commit that last wrote the report must change nothing else.
- **Gaps fail the check.** A criterion with a gap isn't proven. Closing it means changing the tests, which needs a new report.

**Known limit.** The check proves the report is current, complete in form and written apart from the tests. It can't prove the attempts were made in earnest. The owner's approval covers the report's content, and the report is a protected path, so only an approved report stands.

## 2. CI checks

All checks run on every pull request and on pushes to `master`. Every check listed below blocks merging once it exists (configured as required status checks).

| Check | Tool | Status |
| --- | --- | --- |
| Protected-path guard | `.github/workflows/verification-guard.yml` | Active |
| Adversary report | `.github/adversary-report/`, run by `checks.yml` (section 1) | Active |
| Secret detection | gitleaks, plus GitHub secret scanning with push protection | Active |
| SAST | CodeQL (JavaScript/TypeScript, C#, GitHub Actions) | Active; C# starts once C# code exists |
| Dependency vulnerabilities (PR diff) | `actions/dependency-review-action`, fails at moderate severity | Active |
| Dependency vulnerabilities (whole tree) | `npm audit`, `dotnet list package --vulnerable --include-transitive` | Active (.NET runs in the `server` job, and NuGet audit also fails the build) |
| License and dependency policy | `actions/dependency-review-action` license allowlist | Active |
| CI configuration security | actionlint and zizmor on every workflow | Active |
| Dependency policy | `.github/dependency-policy/`: Renovate's own extract of every dependency, checked against `policy.mjs` | Active |
| Infrastructure configuration security | hadolint (Dockerfiles), KICS (compose files; fails at low severity and above), checkov (Dockerfile rules, and secrets in the Dockerfile and compose files; checkov has no compose rules of its own) | Active (in the `CI configuration security` job) |
| Production stack starts | `docker compose up --wait` on the real `docker-compose.yml` (hardening included), then `/api/health` through Caddy | Active (in the `docker` job) |
| Type checking, compiler warnings | Frontend: `vue-tsc --noEmit` in strict mode, ESLint with `--max-warnings 0`. Backend: `dotnet build -warnaserror` with nullable reference types and `AnalysisLevel` `latest-recommended`, set in `Directory.Build.props` | Active |
| Unit, property, concurrency and failure-mode tests | xUnit + FsCheck (backend), Vitest + fast-check (frontend), real Postgres in CI | Backend active: xUnit against a Postgres service container; FsCheck installed for the first feature. Frontend (Vitest + fast-check) not yet added |
| Acceptance and security tests | Black-box HTTP and Playwright tests against the running app | Added with the first feature |
| Mutation testing | Stryker.NET and StrykerJS on the risk modules (section 8) | Added with the first risk module |

Every third-party GitHub Action is pinned to a full commit SHA, every Docker image to a digest, and every CI tool to an exact version.

**Keeping pins current.** Renovate (`.github/renovate.json5`) proposes updates for all of them, plus the app's npm, NuGet and Docker dependencies. Nothing newer than 7 days is proposed, so a hijacked release has time to be caught. Patch, minor, digest and pin updates merge on their own once every required check passes. Majors always wait for the owner. .NET stays on 10, Postgres on 17 and Node on even-numbered (long-term-support) majors until the owner moves them deliberately.

**The dependency policy check** (`.github/dependency-policy/`) is the second line behind Renovate's config. On every pull request it runs Renovate's own extract (the same Renovate version as the hosted app) and checks three things:

- **Every dependency belongs to a family** in `policy.mjs`. A dependency no family claims, such as a new kind of tool version in a workflow, fails until someone decides its rules. The list is closed, like the authorization matrix (section 5).
- **Every family's rules hold on the commit itself**, whoever opened the pull request. Every .NET piece matches the projects' target framework. The app's Node.js versions share one even (long-term-support) major. Postgres versions match. Every action is pinned to a commit SHA. If Renovate's config misses something, Renovate's own pull request fails here.
- **Renovate tracks every pin.** A separate scan of the repo's files finds every manifest, digest, action SHA, `*-version` input and pinned `*_VERSION`/`*_IMAGE` variable, and fails on any Renovate doesn't account for. Renovate can't keep current what it never reads.

## 3. Protected verification infrastructure

These paths decide whether a change is trusted, so changes to them are always flagged:

- `.github/` (workflows, the guard itself, the Renovate config, PR template)
- `CLAUDE.md`, the role skills in `.claude/`, and `docs/verification.md`
- `docs/adversary/` (adversary reports, so the implementer can't change the report the owner approved)
- `tests/acceptance/`, `tests/security/`, `tests/fixtures/` (including recorded Claude responses)
- `tools/evidence/` (evidence page builder and the publishing gate)
- Tool configuration anywhere: `Directory.Build.props`, `global.json`, `.editorconfig`, `tsconfig*.json`, `eslint.config.*`, Stryker config, `.gitleaks.toml`
- Every file Renovate could read its config from, since that config decides what merges without review

The full list lives in `.github/verification-guard/protected-paths.txt`.

**What the guard does.** It runs on every PR event using the copy of the workflow on `master`, so a PR can't edit the guard to silence it. When a PR touches a protected path, the guard:

- adds the `verification-infra` label,
- posts one sticky comment listing the protected files,
- fails the `Verification guard` check until the owner adds `verification-approved`,
- records what was approved: each protected file the PR changes, and its exact content. If any of that changes later (a file's content is edited, a protected file is added, removed or renamed), it removes the label and fails again. Updating the branch from `master`, a rebase or a force-push doesn't revoke the approval as long as the PR's own protected changes stay identical, because changes that came in from `master` were reviewed when they merged there.
- fails closed if the PR changes more than 3,000 files, since GitHub won't list them all.

**Renovate exception.** The guard passes a Renovate PR that touches protected paths without the owner's label only when all of these hold:

- Renovate opened it. `renovate[bot]` is a GitHub App identity, so an agent acting through the owner's account can't open a PR as it.
- Its branch is under `renovate/auto/`, which the Renovate config uses only for patch, minor, digest and pin updates. Majors go to other branches and still need the owner.
- Every commit was made by Renovate and signed by GitHub.
- No one else has ever pushed to the branch. The first push by anyone else, the owner included, ends the exception for that PR for good.

**Known limit.** Agents currently act through the owner's GitHub account, so GitHub can't tell an agent's label from the owner's. The guard makes protected changes impossible to miss, not impossible to make. Agents are instructed never to add `verification-approved` (see `CLAUDE.md`). The real fix is to run agents under a separate bot account. After that, a CODEOWNERS rule plus required review makes this enforceable.

## 4. Evidence page and sensitive data

CI builds one evidence page per PR from the acceptance run, and publishes it to GitHub Pages at `https://bschulzke.github.io/fractal_multiverse/pr-<number>/`. A comment on the PR links it, and the page is removed when the PR closes. Every push to `master` also publishes a permanent page at `https://bschulzke.github.io/fractal_multiverse/master/`, replaced on each merge, so the current state of `master` always has evidence to link to. It contains:

- every acceptance test with its pass/fail result and, for failures, the first lines of the error,
- for tests tagged `@ui`, a video and final screenshots of every browser page the test opened. Tag a test `@ui` when its result is something to look at (a page, a message, a flow); tests that use the browser only to sign in or reach a state get no pictures, since they would all show the same thing,
- a transcript of every API call each test made,
- the commit, and a link to the CI run with every check.

Still to come: database rows before and after each acceptance step, and mutation scores (section 8).

This repo is public, so **everything published must be safe to publish**. These protections apply, in order:

1. **Synthetic data only.** Evidence runs use seeded fixture accounts (`@example.test` emails), fixture API keys in a recognizable fake format (`sk-ant-FIXTURE-…`) and recorded Claude responses. The evidence job has no access to real secrets. The live smoke test (section 9) runs in a separate GitHub environment and produces no screenshots or transcripts.
2. **Masking.** UI elements that can show sensitive values (API keys, emails, session details) carry `data-sensitive`. Every page the suite opens gets `tests/acceptance/support/mask.css` injected (`mask.js`) as soon as the document exists, which blacks those elements out. Because it is CSS in the page, it covers videos as well as screenshots. A test fails if any key, password or email field lacks the attribute.
3. **Transcript redaction.** Transcripts keep only allowlisted headers (never `Authorization`, `x-api-key`, `Cookie` or `Set-Cookie`), and every `sk-ant-` string in a URL or body is redacted, fixtures included (`support/evidence.ts`).
4. **Publishing gate** (`tools/evidence/gate.mjs`). Before anything is uploaded, the gate scans every file the page would publish: text files directly, and screenshots and one frame per second of every video through OCR. It fails on any Anthropic key that isn't a fixture or redacted, a PEM private key or an AWS key ID (also in OCR text, tolerating OCR's stray spaces and dashes); JWTs, GitHub tokens, database connection strings with a password, and emails outside `example.test` (exact text only, so OCR noise can't block publishing); this run's real secrets from `.env` (the database password and HMAC secret), anywhere; and any file type it can't read. Any finding fails CI, and nothing is uploaded or published.
5. **The gate tests itself on every run.** Before scanning, it must pass a self-test on a canary (`tests/acceptance/scripts/gate-canary.mjs`): a freshly generated, realistic fake key, served to the browser the way the app's pages are and masked exactly as in the tests. The gate must catch the visible key in a screenshot, a video and a transcript, and catch a planted copy of a run secret. OCR must read the visible key (a control) and must read nothing of a second key inside a `data-sensitive` element. If any part fails, nothing is published.

Publishing runs in its own job (`Publish evidence`), which never runs the app's code. It rebuilds the `gh-pages` branch as a single commit each time, so evidence doesn't pile up in history. Each time, it also removes the page of every PR that is no longer open, and it skips a PR's page if that PR closed while its CI run was still going, so a late run can't bring back a page that was removed at merge.

## 5. Authorization (OWASP ASVS 5.0.0)

Target: ASVS 5.0.0 **Level 2** for chapter V8 (Authorization), plus the related business-logic, concurrency and error-handling requirements below. Requirement IDs use ASVS's own format.

**Rules (v5.0.0-8.1.1).** Every tree, node, API key and account belongs to exactly one user. Only that user may read, change or delete it. Anonymous visitors can only sign in. There are no admin endpoints; if any are added, this section must be updated first.

| ASVS 5.0.0 | Level | Requirement (paraphrased) | Test |
| --- | --- | --- | --- |
| v5.0.0-8.1.1 | 1 | Access rules are documented per function and per data item | A route-inventory test reads every endpoint from the app and fails if any endpoint has no entry in the authorization matrix. |
| v5.0.0-8.2.1 | 1 | Function-level access needs explicit permission | Every non-public endpoint, called anonymously, returns 401. |
| v5.0.0-8.2.2 | 1 | Data-level access needs explicit permission (IDOR/BOLA) | Cross-account matrix: user B calls every endpoint with user A's IDs and gets 404. User A's rows are byte-for-byte unchanged afterwards. |
| v5.0.0-8.2.3 | 2 | Field-level access needs explicit permission (BOPLA) | Requests that try to set server-owned fields (owner, node counts, timestamps, key data) are rejected or ignored. Response schemas never include key hashes or ciphertext. |
| v5.0.0-8.3.1 | 1 | Rules are enforced server-side | All of the above hit the API directly, bypassing the UI. |
| v5.0.0-8.4.1 | 2 | Operations never affect other tenants | Property test: random sequences of operations by several users. After every step, no response contains another user's data, and every row's owner is unchanged. |
| v5.0.0-2.3.2 | 2 | Business-logic limits are enforced as documented | Node-limit property and boundary tests (section 6). |
| v5.0.0-2.3.3 | 2 | Operations fully succeed or fully roll back | Failure-injection tests (sections 6 and 7). |
| v5.0.0-2.3.4 | 2 | Locking prevents limited resources from being over-allocated | Concurrent node-creation tests (section 7). |
| v5.0.0-2.4.1 | 2 | Anti-automation against garbage data and quota exhaustion | Signup and generation rate-limit tests, including the per-IP signup limit. |
| v5.0.0-15.4.2 | 3 | Check-then-act is atomic (no TOCTOU) | Forced-interleaving tests (section 7). Included despite being Level 3, because node limits depend on it. |
| v5.0.0-16.5.1 | 2 | Unexpected errors return a generic message | Every failure-mode test asserts that no stack trace, query, key or token appears in the response. |
| v5.0.0-16.5.2 | 2 | External failures degrade gracefully | Claude and database failure tests (section 7). |
| v5.0.0-16.5.3 | 2 | Failures don't fail open | Every failure-mode test asserts nothing was written. |
| v5.0.0-13.3.1 | 2 | Backend secrets live in a secrets manager, not in code | Secret detection in CI. The encryption key for stored API keys comes from configuration, never the repo. |

The cross-account matrix (endpoint × action × caller) is generated from the route inventory, so a new endpoint fails CI until it has a rule. Other users' objects return 404 rather than 403, so the API doesn't reveal that an ID exists.

## 6. Invariants: property-based and boundary tests

Property tests generate random operation sequences (create, edit, regenerate, add custom branch, delete, across several users) and check these invariants after every step. Boundary tests cover limit−1, limit and limit+1 explicitly.

1. **Node limit.** A user's node count never exceeds their limit, including through regeneration and custom branches.
2. **Tree consistency.** Every tree has one root. Every node's parent exists, is in the same tree and has the same owner. Depth equals parent depth + 1. Depth and breadth stay within the tree's settings. There are no orphans or cycles.
3. **Regeneration.** After regenerating from node N, every descendant of N belongs to the new generation, and nothing outside N's subtree changed. If regeneration fails, N's previous subtree is exactly as it was.
4. **No partial commits.** A failed operation leaves the database identical to before it started (compared row-for-row).
5. **Idempotency.** Repeating a create or regenerate with the same idempotency key returns the original result and creates no new rows.
6. **Tenant isolation.** No user ever receives data belonging to another user (v5.0.0-8.4.1 above).

## 7. Concurrency and failure modes

Concurrency tests run against real Postgres, never an in-memory substitute. Each fires N requests released by a shared barrier, then asserts on the final database state. Each runs many iterations, because races are probabilistic. Where possible, a test hook also pauses between a check and its write, to force the dangerous interleaving deterministically.

- **Concurrent creation at the limit.** With room for one more node, N simultaneous creates produce exactly one success; the others get a clear limit error.
- **Concurrent edits.** Two edits to the same node from stale copies: one succeeds and the other gets 409 Conflict. Neither edit is silently lost.
- **Rollback.** A failure injected mid-operation leaves the database unchanged (invariant 4).
- **Duplicate signup and API-key operations.** Simultaneous signups with the same identity, or the same API key, produce one account. Repeated key submissions produce one stored key, and errors don't reveal which account holds a key.

Failure-mode tests inject each fault and assert three things: the user sees a clear, generic message (v5.0.0-16.5.1), nothing invalid was written (16.5.3), and the app keeps serving other requests (16.5.2).

| Fault | How it's injected | Expected behavior |
| --- | --- | --- |
| Claude API timeout | Stub server delays past the client timeout | Operation fails cleanly; tree unchanged; user can retry |
| Database connection interruption | Toxiproxy cuts the connection mid-transaction | Transaction rolls back; request fails cleanly; next request succeeds |
| Partial regeneration failure | Stub fails on the k-th generation call | Previous subtree intact (invariant 3) |
| Expired or revoked API key | Stub returns 401 | User is told their key was rejected; nothing written |
| Malformed API response | Stub returns truncated JSON, wrong schema, or `stop_reason: max_tokens` | Rejected by validation; nothing written; no raw response shown to the user |
| Interrupted background operation | Worker process killed mid-job, then restarted | Job is detected as abandoned and rolled back or resumed; the tree is never left half-written; the job's status is visible to the user |

## 8. Mutation testing

Stryker.NET (the `mutation` job in `ci.yml`, pinned in `server/.config/dotnet-tools.json`) plants one small bug at a time in the server's code and runs the server tests against each. Every server source file is in scope by default, so new code, and logic moved into a new file, is tested automatically. Only setup and wiring are left out, listed in `server/FractalMultiverse.Tests/stryker-config.json`:

- `Program.cs` (service registration, middleware, the per-user rate limit, and mapping the test-only endpoints in the Testing environment);
- `Data/AppDbContext.cs` and `Domain/Entities.cs` (the database mapping);
- `Endpoints/TestEndpoints.cs` (served only in the Testing environment);
- EF migrations.

The acceptance and security suites cover what's in those files: the rate limit, and that Production serves no test endpoints.

The share of planted bugs the tests catch is the mutation score. Below 80% (the `break` threshold in the same file) the job fails. The evidence page links a mutation report with the score per file and every planted bug the tests missed, with the line it changed. That report passes the publishing gate before it's uploaded.

Limits:

- Exclusions live only in `stryker-config.json`, a protected path. The job fails if any server file contains a `// Stryker disable` comment, since such a comment would switch mutants off without the guard noticing.
- Only the server's own tests run against the planted bugs. Rebuilding the whole stack for each one would take hours, so the acceptance and security suites aren't part of the score. Logic that only they test, such as an endpoint's ownership check, has to get server tests as well to count.
- The client has no risk logic yet, so StrykerJS isn't set up. It's added when the client gets some.

## 9. Testing the Claude API

Three layers, from most to least frequent. The fake Anthropic API (`tests/acceptance/fakes/anthropic`) and one set of shape rules (`shape.mjs`) tie them together. The rules describe what a Messages API request and response can look like. The fake holds the app to them, they keep fixtures realistic, and the weekly smoke test holds them to the real API.

1. **Recorded-response tests** (every CI run). Every test scripts the fake's answers for its own fixture key, in order: a fixture from `tests/fixtures/claude/`, an inline response, a delay (for timeouts), or a dropped connection. The fake refuses any fixture or inline response that breaks the shape rules, so a test can't script something the real API couldn't send. Every fixture says where it came from: `recorded: <workflow run>` or `hand-written: <why it can't be recorded>`. The edge cases are hand-written because they can't be produced on demand: a refusal, a `max_tokens` cut-off, text instead of a tool call, 429 with `retry-after`, 529 overloaded, 500 and 401. Fixtures are protected paths. Recordings of the app's own requests arrive with the generation feature, through a dedicated workflow, once those requests exist.
2. **Contract tests** (every CI run). The fake checks every `POST /v1/messages` request against the shape rules and refuses a bad one with the real API's 400: unknown fields, a missing model or `max_tokens`, malformed messages, tools without an object schema, a `tool_choice` naming a missing tool, a strict tool whose schema strict mode can't honour. Some rules depend on the model, so the shape rules hold a table (`MODEL_RULES`) of what each model refuses: a forced tool call, sampling parameters, a prefilled answer. Every model the fake serves has an entry. It also refuses unknown models with 404. It logs every request in full: the body, header names, the key, and why it refused, if it did. That lets feature tests check what the app sent (the context, the model, the schema) and that requests carry the user's own key and nothing else. The fake doesn't stream; if the app needs streaming, the fake is extended first.
3. **Live smoke test** (`.github/workflows/live-smoke.yml`: weekly and on manual run; never on PRs). It calls the real API from a dedicated Anthropic Console workspace with a low monthly spend limit, using small `max_tokens` and low effort. The API key lives only in the `live-smoke` GitHub environment. The test asserts only that requests are accepted and responses parse, never what the model said. It checks the shape rules against reality for the newest model of every family (Opus, Sonnet, Haiku), not just one:
   - the model has a `MODEL_RULES` entry (a new model fails the test until someone adds one);
   - the request shape the app uses is answered with a tool call whose response passes the rules;
   - every refusal in its entry happens (a refused request costs nothing), and a forced tool call is answered where the entry says it's accepted;
   - an unknown request field is refused, as the rules assume;
   - an invalid key's 401 passes the rules.

   If the API drifts from the rules, this test fails and the rules are updated (an owner-approved change). It prints no key and no model output, and produces no screenshots or transcripts. With no key, it fails and says NOT RUN: a run that checked nothing must not look like a pass.

The harness's own unit tests (`node --test 'tests/acceptance/fakes/anthropic/*.test.mjs' '.github/live-smoke/*.test.mjs'`) run in the acceptance job. Among other things, they run the smoke test's checks against the fake, so the fake and the real API pass the same checks.

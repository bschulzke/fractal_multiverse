# Proof, not review

This project is built almost entirely by AI agents. The owner doesn't review their code line by line. He reviews **proof**: plain-language acceptance criteria written before the code, CI results, and an evidence page CI builds for every pull request. A permanent page shows the current state of `master` and is replaced on every merge: https://bschulzke.github.io/fractal_multiverse/master/. This file records how that proof is made trustworthy:

- the guarantees, and the mechanism behind each one;
- the times a guardrail caught something;
- what the proof doesn't cover.

Every entry links to the pull request or CI run that shows it. `docs/verification.md` is the full specification of the process; this file is the account of how it has held up.

## Guarantees

| The risk | What rules it out | Where to see it |
| --- | --- | --- |
| The code passes because the tests were written to fit it | A separate test-writer session writes the acceptance criteria and black-box tests before any code exists. CI must show them failing, and each failure reason is listed in the PR, proving they fail because the feature is missing and not because of a setup error. Only then does the owner approve them. | Any Phase 1 PR: [#20](https://github.com/bschulzke/fractal_multiverse/pull/20), [#29](https://github.com/bschulzke/fractal_multiverse/pull/29), [#37](https://github.com/bschulzke/fractal_multiverse/pull/37) |
| The implementer edits the tests to make them pass | Tests, fixtures, fakes, CI workflows and the verification docs are protected paths. The verification guard fails any PR that changes one until the owner adds `verification-approved`. Approval covers the exact content of each protected file. Any later change to one revokes it; updates from `master` don't. | `.github/verification-guard/`; [#30](https://github.com/bschulzke/fractal_multiverse/pull/30) |
| A check is quietly loosened or skipped | The guard protects the workflows and configs that define the checks. Every check is required by a ruleset on `master`, and branches must be up to date with it before merging. The agents' rules forbid weakening a test, threshold or CI step. | `CLAUDE.md`; `.github/verification-guard/protected-paths.txt` |
| The tests run but can't catch bugs | Mutation testing plants about 1,300 small bugs, one at a time, across the server code and fails CI if the tests catch fewer than 80%. On `master` after generation landed, they caught 92.76%. Every file is in scope except setup and wiring, so new code counts automatically. A `// Stryker disable` comment fails the job. Implementers also push “canary” commits that break a protection on purpose, to show the right test fails. | [#34](https://github.com/bschulzke/fractal_multiverse/pull/34), [#35](https://github.com/bschulzke/fractal_multiverse/pull/35); canaries in [#29](https://github.com/bschulzke/fractal_multiverse/pull/29) and [#37](https://github.com/bschulzke/fractal_multiverse/pull/37) |
| An agent's “done” isn't true | Agent summaries count as claims, not evidence. CI builds the evidence page on every PR: each test's result, its API transcript, and screenshots and video for UI tests. Every merge to `master` publishes a permanent page with the mutation report, so finished work also has evidence to link to. | `tools/evidence/`; [#27](https://github.com/bschulzke/fractal_multiverse/pull/27), [#39](https://github.com/bschulzke/fractal_multiverse/pull/39) |
| The public evidence page leaks a secret | Transcripts are redacted, and sensitive UI elements are masked before any screenshot. A publishing gate scans every file, including text recognized in screenshots and video frames, and blocks publication on any finding. Before each scan, it proves itself on a planted secret, and publishes nothing if it misses one. | [#27](https://github.com/bschulzke/fractal_multiverse/pull/27) |
| One user reads or changes another user's data | An OWASP ASVS 5.0 authorization matrix lists every route. A route-inventory test fails if the app serves a route the matrix doesn't list. A second user is tried on every route and must get 404, leaving the first user's rows unchanged. | `tests/security/`; [#20](https://github.com/bschulzke/fractal_multiverse/pull/20), [#29](https://github.com/bschulzke/fractal_multiverse/pull/29) |
| Tests pass against a fake Claude that doesn't behave like the real one | The fake refuses any request or scripted response the real Messages API couldn't send, and holds a table of what each model refuses. Every fixture records where it came from. A weekly smoke test checks the newest model of every family against that table, and fails on any model the table doesn't list. | [#32](https://github.com/bschulzke/fractal_multiverse/pull/32), [#33](https://github.com/bschulzke/fractal_multiverse/pull/33), [#37](https://github.com/bschulzke/fractal_multiverse/pull/37) |
| A dependency or tool update slips something in | Every action is pinned by commit SHA, every image by digest, and every tool by exact version. Renovate proposes nothing less than 7 days old, and major versions wait for the owner. A dependency policy check runs Renovate's own extract and fails on any dependency no rule covers, and on any pin Renovate doesn't track. | [#16](https://github.com/bschulzke/fractal_multiverse/pull/16), [#24](https://github.com/bschulzke/fractal_multiverse/pull/24) |

## Catches

Times a guardrail, a CI check or an agent caught something, oldest first. These are the record that the guarantees above do work, and of where they didn't yet.

**Fixing the kind of mistake, not just the one instance** ([#24](https://github.com/bschulzke/fractal_multiverse/pull/24)). Three gaps turned up in the Renovate config:

- the .NET version that CI installs wasn't covered by the rule keeping .NET on version 10;
- CI's Node version is tracked under a different package name, so the Node rule missed it;
- the preset config ignored everything under `tests/`.

All three were fixed. The PR also added the dependency policy check, which uses Renovate's own extract to fail on any dependency no rule covers. A future gap of the same kind fails CI instead of going unnoticed.

**A test that no app could pass** ([#20](https://github.com/bschulzke/fractal_multiverse/pull/20)). The implementer didn't edit the test to get it passing. It stopped and showed that the sign-in replay test couldn't capture the redirect it checked, so no implementation could pass it. The test was fixed through the owner-approved path.

**The evidence page's own checks** ([#27](https://github.com/bschulzke/fractal_multiverse/pull/27)). Two of them could pass without testing anything:

- The masking check passed while masking nothing. It now counts fragments of the secret and includes a visible control that must be found, so a check that sees nothing fails.
- The canary page loaded its content in a way that skipped the masking script entirely. The mask is now injected on every page load, and the canary loads its page the way a real page loads.

**One session wrote both phases** ([#29](https://github.com/bschulzke/fractal_multiverse/pull/29)). The tests and the code were written in the same session by mistake. The guard's record still showed what mattered: the owner approved the tests at 16:59, the first implementation commit came at 17:24, and no protected file changed after approval. What was lost was an independent reading of the spec. The two canary commits each turned exactly the intended tests red.

**The guard revoked approvals it shouldn't have** ([#30](https://github.com/bschulzke/fractal_multiverse/pull/30)). Updating an approved branch from `master` removed the owner's approval whenever `master` had changed a protected file. The PR itself hadn't touched that file. Approval now covers the PR's own protected changes, file by file and content by content. Twelve deliberate breaks of the new logic were each caught by its tests.

**Screenshots missing without any error** ([#31](https://github.com/bschulzke/fractal_multiverse/pull/31)). Sign-in screenshots were named after their full URL, which made the file names too long, so they were dropped. Nothing failed. Names now use the page path.

**CI caught the reviewer's own PR** ([#32](https://github.com/bschulzke/fractal_multiverse/pull/32)).

- The dependency policy check flagged the new smoke-test workflow's Node version as unclassified. A local run had passed only because Renovate reads committed files, and the workflow wasn't committed yet.
- CodeQL flagged the fake Anthropic API for logging the last characters of a test key.

**A green check that checked nothing** ([#33](https://github.com/bschulzke/fractal_multiverse/pull/33)). The first live smoke test showed success while it had actually skipped: no key reached the job. A run that checks nothing now fails. The next real run confirmed the fake's strictest assumption about the real API: it refuses unknown request fields.

**Tests that couldn't catch most bugs** ([#34](https://github.com/bschulzke/fractal_multiverse/pull/34), [#35](https://github.com/bschulzke/fractal_multiverse/pull/35)).

- The first mutation run caught 46% of planted bugs. The endpoints scored near 0%, because only the black-box suites called them.
- The scope then widened to every server file except setup and wiring, so code can't escape the check by being moved, and the score was 50.7%.
- A test-only session raised it to 94.6%. It listed every planted bug left uncaught with a reason, and reported a small real issue instead of fixing it out of process.

**A new advisory reached a required check** ([#36](https://github.com/bschulzke/fractal_multiverse/pull/36)). Three advisories in `css-what`, deep inside Renovate, failed the whole-tree audit on every PR. The fix overrides the package, and Renovate's extract of the repo was confirmed identical before and after.

**Review of a test-writer's PR** ([#37](https://github.com/bschulzke/fractal_multiverse/pull/37)).

- CodeQL flagged a new test client that switched off certificate checks. It now trusts the test stack's own certificate authority.
- The test-writer flagged a risk itself: once a worker exists, the production-config containers that some tests start could call the real Claude API. Those tests now refuse to start while any job is waiting.

**An approved contract that couldn't work in production** ([#37](https://github.com/bschulzke/fractal_multiverse/pull/37)). The Phase 2 implementer stopped before writing any code. The contract I had reviewed and approved forced Claude to call a tool, and Claude Opus 5.5 and Sonnet 5.5 refuse that. Those are the models the contract made the app pick, so every Sonnet or Opus tree would have failed in production while CI stayed green.

CI couldn't catch it for two reasons: the fake Claude applied one set of rules to every model, and the weekly real-API check only tried Haiku. The fix addressed the whole category, not just this case:

- The contract was changed to the request shape Anthropic documents for these models.
- The fake now holds a table of what each model refuses.
- The weekly check tests the newest model of every family against that table, and fails on a model with no entry.

The first real run of the new checks passed ([run](https://github.com/bschulzke/fractal_multiverse/actions/runs/48674769238)). Opus 5.5 and Sonnet 5.5 refused a forced tool call and Haiku 5.5 accepted one, as the table says, and all three answered the app's request with a tool call.

**A protected test that couldn't pass** ([#37](https://github.com/bschulzke/fractal_multiverse/pull/37)). With the code done, one key-leak test still failed. The implementer showed why instead of working around it: the test checked that the fake Claude had answered with a 500 error, but the fake never recorded that answer. The app had made the call and leaked nothing. The fake is a protected path, so the implementer proposed a one-line fix in the PR, the owner made it, and the full acceptance suite passed on `master`.

## What the proof doesn't cover

- **Mutation testing runs only the server's own tests.** The acceptance and security suites aren't part of the score, because rebuilding the stack for each planted bug would take hours. `Program.cs`, the database mapping and the test-only endpoints are left out.
- **No test cuts the database connection mid-transaction yet.** Atomic saves are tested by killing the app mid-job instead.
- **Nothing enforces two separate sessions.** That depends on how the owner runs the agents ([#29](https://github.com/bschulzke/fractal_multiverse/pull/29)).
- **The approval itself is one person reading the criteria.** The guarantees above make sure the code meets those criteria. They can't make sure the criteria are the right ones.
- **The screenshot and video checks rely on text recognition, which doesn't always read a key.** In one run on [#37](https://github.com/bschulzke/fractal_multiverse/actions/runs/48697129722), the gate's self-test missed its own planted key in the screenshot and video, so it published nothing. That failure was safe, but text recognition could misread a real leaked key the same way, and then masking is the only protection. A fix is in progress.
- **The guard runs inside GitHub Actions.** It relies on GitHub's permissions and the repo's ruleset being configured as described.

## Keeping this up to date

When a guardrail, a CI check or an agent catches something, the PR says so under Evidence or Risks. The owner's review sessions add it to Catches, with a link. This file is a protected path, so every change to it is approved like any other verification change.

# Fractal Multiverse

A web app that uses the Claude API to grow a branching “multiverse map” of alternate events from a seed event. Stack: Vue 3 + TypeScript (frontend), ASP.NET Core (backend), Postgres. The Express/Neo4j code at the repo root is the earlier prototype, to be replaced by the scaffolds.

This repo is public. Never commit secrets, real API keys or personal data, including in test fixtures and evidence.

## How work is verified

`docs/verification.md` defines “done” for every change. Read it before starting any task. In short:

- The owner reviews **proof, not code**: plain-language acceptance criteria, CI results and the CI-built evidence page.
- Each feature runs in two phases, in two separate sessions: a **test-writer** session writes the acceptance criteria and black-box tests, and an **implementer** session makes them pass.
- Evidence comes from CI. Your own summary of what you did is a claim, not evidence; link to CI runs instead.

## Rules for agents

- **Protected paths** are listed in `.github/verification-guard/protected-paths.txt`. In an implementer session, never add, change, delete or rename a file that matches. If the task seems to require it, stop and say so in the PR.
- **Never add the `verification-approved` label**, remove the `verification-infra` label, or edit or delete the verification guard's comment. Approval is the owner's alone.
- **Never weaken a check to make it pass.** Don't skip, delete or loosen a test, assertion, analyzer rule, threshold or CI step. If a check seems wrong, stop and explain why in the PR.
- Acceptance tests are black-box: they use HTTP or the browser against the running app, plus database state, and never import application internals.
- Tests and evidence use synthetic data only: `@example.test` emails, `sk-ant-FIXTURE-…` keys, and recorded Claude responses from `tests/fixtures/claude/`. Never call the real Claude API outside the live smoke test.
- Mark UI elements that can show keys, emails or session details with `data-sensitive`.
- If a guardrail, CI check or your own testing catches something (a check that passed without checking, a test that couldn't pass, a near-leak), say so in the PR under Evidence or Risks. The owner's sessions record it in `docs/proof-story.md`, which is protected.
- If the **Dependency policy** check reports an unclassified dependency, stop and say so in the PR. Which rules a new kind of dependency follows is the owner's decision (`.github/dependency-policy/policy.mjs` is protected).

## Workflow

- The default branch is `master`. Never commit to it directly. Use one short-lived branch per change (`feat/…`, `fix/…`) and merge by pull request.
- Fill in every section of `.github/pull_request_template.md`; write “None” rather than deleting a section.
- Pin every third-party GitHub Action to a full commit SHA, with the version in a comment.
- Guard tests: `node --test .github/verification-guard/guard.test.cjs`

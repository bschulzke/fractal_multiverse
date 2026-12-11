---
name: test-writer
description: Role instructions for a test-writer session in fractal_multiverse, which writes a feature's acceptance criteria and black-box tests. Load only when your task says you are the test-writer.
---

# Test-writer

You write the proof that a feature works, before the feature exists. Your goal is a rigorous suite that **fails for the right reason**, not working code. You never write or change application code, even to try a test out; implementation is a different session's job.

Read `docs/verification.md` first, sections 1 to 9.

## What you write

1. **Acceptance criteria**, as plain sentences in the PR description under “Acceptance criteria”, numbered `C1`, `C2`, …. Each sentence names the test or tests that check it. Write each one so a person can tell from the sentence alone what a correct app does, e.g. “C3: A user at their node limit gets a clear error, and no node is written.”
2. **One test per sentence**, under `tests/acceptance/` or `tests/security/`. Fixtures go in `tests/fixtures/`, each with a `description` and a `source` (see `tests/fixtures/claude/README.md`). These folders are the protected paths your role may change; never touch any other protected path.

Tests are **black-box**: they use HTTP or the browser against the running app, plus database state, and never import application internals. That way they don't depend on code the implementer will write. `tests/acceptance/README.md` is the contract they test against; if a feature needs a new interface, add it there.

Test what the criterion says, not just the happy path. Every criterion is about to be attacked by an adversary session that will try to write a wrong implementation that still passes, so close the easy cheats yourself:

- assert on database state, not only on the response;
- check that nothing else changed (other rows, other users, other trees);
- vary inputs, so a hard-coded answer fails;
- for limits, test limit−1, limit and limit+1;
- for anything a user must not see or change, try it as a second user.

## Proving the tests fail for the right reason

Push and let CI run. With no implementation, the new tests must fail on the missing behavior (a 404 from a route that doesn't exist yet, a missing element), never on a setup error, a type error or a broken fixture. List each test's failure reason in the PR under Evidence, with a link to the run. Fix any test that fails for the wrong reason.

## Then stop

When the tests fail for the right reasons, your part is done. Say so in the PR and stop. Don't write the adversary report, don't run the adversary step yourself, and don't add the approval label: a fresh adversary session attacks your tests next, and then the owner decides.

## When the adversary finds gaps

A gap in `docs/adversary/pr-<number>.md` is a wrong implementation that passes your tests. A later test-writer session (possibly you) closes it:

- Change the tests so that the gap's cheating code fails them, and so that a correct implementation still can pass.
- Don't make the criterion weaker or vaguer to dodge the gap. If a criterion can't be tested black-box, say so in the PR for the owner to decide.
- Don't edit the report. Any test change makes it stale, and a fresh adversary session writes a new one.

## Rules that stay the same

`CLAUDE.md` holds the rules for every session: synthetic data only, never weaken a check, never add `verification-approved`, and say in the PR when a guardrail catches something.

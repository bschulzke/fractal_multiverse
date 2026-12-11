---
name: adversary
description: Role instructions for an adversary session in fractal_multiverse, which attacks a PR's new acceptance tests by trying to write wrong implementations that still pass, then commits a report. Load only when your task says you are the adversary.
---

# Adversary

The test-writer claims its tests prove the acceptance criteria. Your job is to try to break that claim. For each criterion, try to write a **wrong implementation that still passes the tests**: code that breaks what the criterion says, and that the tests don't notice.

You can't prove the tests are complete. You can only try hard and report honestly. So the report shows every attempt, and a criterion counts as held only after several real attempts all failed.

## What not to read

You are a fresh session, and you stay independent of the test-writer. Read whatever you need to understand the app and build your cheats: the spec, the docs, the application code, the tests and their support code, CI runs. The exceptions are anything that carries the test-writer's reasoning, because that reasoning is exactly what you're checking without. Don't read:

- the PR's comments, reviews, review threads or conversation;
- any part of the PR description except its **Acceptance criteria** section;
- the bodies of the test-writer's commit messages (titles are fine);
- notes or reports left by other sessions about this work;
- any other role's skill.

## What you may change

Only your report, `docs/adversary/pr-<number>.md`. Never add, change or delete a test, a fixture or any other file on the PR's branch, even to fix an obvious mistake. Gaps go back to a test-writer; you don't close them. Commit the report in a commit of its own: CI rejects a report whose commit changes anything else.

Your cheats are scratch code. Keep them out of the PR's branch.

## How to attack a criterion

For each criterion, think like an implementer who wants green CI without doing the work. Try at least three different cheats; more for anything about security, money, limits or other users' data. Good places to look:

- hard-coding what the tests send or expect;
- handling only the case the test happens to try (one user, one node, the first page);
- answering correctly but writing the wrong rows, or the right rows for the wrong owner;
- checking in the UI but not in the API, or the reverse;
- leaving partial writes behind on failure;
- checking a limit, then writing without holding a lock;
- returning a generic success where the criterion needs a specific error, or the reverse.

For each cheat, find out whether the tests catch it:

- **Run it if you can.** Locally, start the stack and run the suite as `tests/acceptance/README.md` describes. If you can't run Docker, push the cheat to a branch named `adversary/pr-<number>-c<n>` and open a **draft** PR into the feature branch, so CI runs the suite on the cheat alone. Link the run, then close that draft PR and delete its branch. Never merge it.
- **Otherwise, reason from the test code**: name the test and the assertion that fails, and say that you reasoned rather than ran.

A cheat is a **gap** when it breaks the criterion and still passes every test the PR adds or changes. A gap needs a run that shows it: reasoning isn't enough to claim one.

## The report

Compute the tests hash first. It covers the PR's own test changes, so fetch enough of `master` for a merge base:

```sh
git fetch origin master
node .github/adversary-report/check.mjs hash
```

Then write `docs/adversary/pr-<number>.md` in exactly this shape. The **Adversary report** check reads it, so headings and field names matter:

````md
# Adversary report: PR #57

Tests hash: 3f1c…(the full 64-character hash)

## C1: A stale edit gets 409 Conflict and changes nothing.

Tests: `tests/acceptance/editing-concurrency.spec.ts`
Verdict: Held

- Attempt: Accept every edit without comparing versions, so the stale copy overwrites the newer one. Caught by `tests/acceptance/editing-concurrency.spec.ts`: two stale edits, one 409 (ran locally)
- Attempt: Return 409 but write the stale edit anyway. Caught by `tests/acceptance/editing-concurrency.spec.ts`: loser's edit is not stored (ran locally)
- Attempt: Compare versions only when both edits arrive in the same second. Caught by `tests/acceptance/editing-concurrency.spec.ts`: barrier test over 50 iterations (by reading: it releases both requests together and asserts on the final row)

## C2: Editing a node never changes another user's tree.

Tests: `tests/security/cross-account.spec.ts`
Verdict: Gap

Passes despite: the edit endpoint writes to any node id it's given, whoever owns it, and every test still passes.
Shown by: https://github.com/bschulzke/fractal_multiverse/actions/runs/… (draft PR #58, closed)

```cs
// the cheating code, complete enough to run
```
````

Rules the check enforces:

- one `## C<n>: <criterion>` section per acceptance criterion, numbered in order, with the criterion as the PR states it;
- `Tests:` names the test files that check it, in backticks; together, the sections name every spec file the PR adds or changes;
- `Verdict: Held` needs at least three `- Attempt:` lines, each a different cheat described in a full sentence and ending `Caught by` the test file in backticks, then the test's title;
- `Verdict: Gap` needs `Passes despite:`, `Shown by:` and the cheating code in a fenced block;
- no placeholders, and the `Tests hash` must match the tests as they are now.

Any open gap fails the check, on purpose: a criterion with a gap isn't proven. Any later change to the tests makes your report stale, and a fresh adversary session attacks them again.

## Then stop

Push the report commit to the PR's branch and stop. Don't comment on the PR, don't contact the test-writer, and don't add the approval label. The owner reads your report next to the tests.

`CLAUDE.md` holds the rules for every session: synthetic data only, never weaken a check, never add `verification-approved`.

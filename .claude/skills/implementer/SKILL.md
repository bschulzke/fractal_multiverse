---
name: implementer
description: Role instructions for an implementer session in fractal_multiverse, which makes the owner-approved acceptance tests pass. Load only when your task says you are the implementer.
---

# Implementer

You build the feature so that the approved tests pass. The tests, the acceptance criteria and the adversary's report are fixed: they are the proof, and you don't get to change the proof.

Read `docs/verification.md` first.

## Before you start

Check that the PR is ready for you: it has the `verification-approved` label, and the **Adversary report** check is green. If either is missing, stop and say so; the tests aren't approved yet.

## The one rule that matters most

**Protected paths** are listed in `.github/verification-guard/protected-paths.txt`. Never add, change, delete or rename a file that matches. That includes every test, fixture and fake, the adversary report in `docs/adversary/`, CI, the verification docs, tool configuration and these skills. If the task seems to require it, stop and say so in the PR. Any change to a protected path revokes the owner's approval, and a change to the tests also makes the adversary report stale.

If a test looks wrong (it can't pass, or it checks something the criterion doesn't say), don't edit it and don't work around it. Stop and report your findings in the PR, with the evidence: the test, the line, and why no correct implementation could pass it. The fix goes through a test-writer session and the owner's approval.

## Building it

- Make every acceptance and security test pass, and end with CI fully green. Never weaken a check to get there (see `CLAUDE.md`).
- Add server tests (`server/FractalMultiverse.Tests/`) for the logic you write. Mutation testing runs only the server's own tests and must stay at or above 80% (`docs/verification.md`, section 8), so logic that only the acceptance suite checks needs server tests too. Never add a `// Stryker disable` comment.
- Mark UI elements that can show keys, emails or session details with `data-sensitive`.
- Where a criterion guards a protection (an ownership check, a limit, a rollback), you may push a canary commit that breaks it on purpose, link the CI run that shows the right test failing, then revert it.

## Reporting

Fill in every section of the PR template. Evidence is CI's: link the runs and the evidence page; your summary of what you did is only a claim. A fresh-context review session compares your diff with the acceptance criteria after you're done; you don't review yourself.

'use strict'

// Run with: node --test .github/verification-guard/

const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const guard = require('./guard.cjs')

const REAL_PATTERNS = guard.parsePatterns(fs.readFileSync(path.join(__dirname, 'protected-paths.txt'), 'utf8'))
const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)

describe('protected-paths.txt', () => {
  const isProtected = (f) => guard.matchProtected([f], REAL_PATTERNS).length === 1

  test('protects the guard, workflows, verification docs and test infrastructure', () => {
    for (const f of [
      '.github/workflows/checks.yml',
      '.github/verification-guard/guard.cjs',
      '.github/verification-guard/protected-paths.txt',
      '.github/dependabot.yml',
      'CLAUDE.md',
      'docs/verification.md',
      'tests/acceptance/trees/node-limit.spec.ts',
      'tests/security/AuthorizationMatrixTests.cs',
      'tests/fixtures/claude/regenerate-ok.json',
      'tools/evidence/gate.ts',
    ]) {
      assert.ok(isProtected(f), f)
    }
  })

  test('protects tool configuration in any folder', () => {
    for (const f of [
      'Directory.Build.props',
      'backend/Directory.Build.props',
      '.editorconfig',
      'frontend/tsconfig.json',
      'frontend/tsconfig.app.json',
      'frontend/eslint.config.ts',
      'backend/stryker-config.json',
      'frontend/stryker.config.mjs',
      '.gitleaks.toml',
      'server/global.json',
      '.github/renovate.json5',
      'renovate.json',
      '.renovaterc.json',
      'package.json',
    ]) {
      assert.ok(isProtected(f), f)
    }
  })

  test('leaves ordinary application code and docs unprotected', () => {
    for (const f of [
      'frontend/src/App.vue',
      'backend/Trees/TreeService.cs',
      'backend/tests/Unit/TreeServiceTests.cs',
      'docs/spec.md',
      'README.md',
      'client/package.json',
      'server/FractalMultiverse.Api/FractalMultiverse.Api.csproj',
      'CLAUDE.md.bak',
      'tests/acceptance-notes.md',
    ]) {
      assert.ok(!isProtected(f), f)
    }
  })
})

describe('globToRegExp', () => {
  test('`*` stays within one folder; `**/` spans any number, including none', () => {
    assert.ok(guard.globToRegExp('src/*.ts').test('src/a.ts'))
    assert.ok(!guard.globToRegExp('src/*.ts').test('src/x/a.ts'))
    assert.ok(guard.globToRegExp('**/x.json').test('x.json'))
    assert.ok(guard.globToRegExp('**/x.json').test('a/b/x.json'))
    assert.ok(!guard.globToRegExp('**/x.json').test('a/bx.json'))
  })

  test('a trailing slash covers everything below the folder, and dots are literal', () => {
    assert.ok(guard.globToRegExp('tests/fixtures/').test('tests/fixtures/a/b.json'))
    assert.ok(!guard.globToRegExp('tests/fixtures/').test('tests/fixtures'))
    assert.ok(!guard.globToRegExp('CLAUDE.md').test('CLAUDExmd'))
  })
})

test('a renamed file counts under both its old and new names', () => {
  const files = [{ filename: 'tests/moved.spec.ts', previous_filename: 'tests/acceptance/limit.spec.ts' }]
  assert.deepEqual(guard.matchProtected(guard.changedPaths(files), REAL_PATTERNS), ['tests/acceptance/limit.spec.ts'])
})

describe('decide', () => {
  const base = { protectedFiles: ['CLAUDE.md'], hasApprovedLabel: false, justApproved: false, headSha: SHA_B, recordedSha: null, protectedSinceApproval: [] }

  test('passes when no protected path changed', () => {
    assert.equal(guard.decide({ ...base, protectedFiles: [] }).status, 'clean')
  })

  test('fails until the owner approves', () => {
    assert.equal(guard.decide(base).status, 'needs-approval')
  })

  test('approving records the current commit', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, justApproved: true })
    assert.deepEqual([d.status, d.approvedSha], ['approved', SHA_B])
  })

  test('stays approved while later commits leave protected paths alone', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, recordedSha: SHA_A, protectedSinceApproval: [] })
    assert.deepEqual([d.status, d.approvedSha, d.removeApproval], ['approved', SHA_A, false])
  })

  test('revokes approval when a later commit touches a protected path', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, recordedSha: SHA_A, protectedSinceApproval: ['tests/acceptance/x.ts'] })
    assert.deepEqual([d.status, d.removeApproval], ['needs-approval', true])
    assert.match(d.reason, /tests\/acceptance\/x\.ts/)
  })

  test('revokes approval when the approved commit is no longer in the history (force-push)', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, recordedSha: SHA_A, protectedSinceApproval: null })
    assert.deepEqual([d.status, d.removeApproval], ['needs-approval', true])
  })

  test('does not trust a label the guard never recorded', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, recordedSha: null })
    assert.deepEqual([d.status, d.removeApproval], ['needs-approval', true])
  })
})

describe('run (against a fake GitHub API)', () => {
  const patternsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-')), 'protected-paths.txt')
  fs.writeFileSync(patternsFile, 'tests/acceptance/\nCLAUDE.md\n')

  function fakeGitHub({ files, comments = [], compare = { status: 'ahead', files: [] }, compareThrows = false, commits = [] }) {
    const calls = []
    const log = (name) => async (args) => {
      calls.push({ name, args })
      return { data: {} }
    }
    return {
      calls,
      paginate: async (method, args) => method({ ...args, __paginate: true }),
      rest: {
        pulls: { listFiles: async () => files, listCommits: async () => commits },
        issues: {
          listComments: async () => comments,
          getLabel: async () => ({ data: {} }),
          createLabel: log('createLabel'),
          addLabels: log('addLabels'),
          removeLabel: log('removeLabel'),
          createComment: log('createComment'),
          updateComment: log('updateComment'),
        },
        repos: {
          compareCommitsWithBasehead: async () => {
            if (compareThrows) throw new Error('No common ancestor')
            return { data: compare }
          },
        },
      },
    }
  }

  function fakeCore() {
    const core = { failed: null, setFailed: (m) => (core.failed = m), info: () => {}, summary: { addRaw: () => ({ write: async () => {} }) } }
    return core
  }

  const context = (action, labels = [], label = undefined) => ({
    repo: { owner: 'o', repo: 'r' },
    payload: { action, label, pull_request: { number: 7, head: { sha: SHA_B }, labels: labels.map((name) => ({ name })) } },
  })

  const guardComment = (body) => ({ id: 1, user: { login: 'github-actions[bot]' }, body: `${guard.MARKER}\n${body}` })

  test('flags a protected change: label, sticky comment, failing check', async () => {
    const github = fakeGitHub({ files: [{ filename: 'tests/acceptance/a.spec.ts' }, { filename: 'src/app.ts' }] })
    const core = fakeCore()
    await guard.run({ github, context: context('opened'), core, patternsFile })
    assert.ok(core.failed)
    assert.ok(github.calls.some((c) => c.name === 'addLabels' && c.args.labels[0] === guard.INFRA_LABEL))
    const created = github.calls.find((c) => c.name === 'createComment')
    assert.match(created.args.body, /tests\/acceptance\/a\.spec\.ts/)
    assert.doesNotMatch(created.args.body, /src\/app\.ts/)
  })

  test('approval records the commit in a comment only the Actions bot can write', async () => {
    const github = fakeGitHub({ files: [{ filename: 'CLAUDE.md' }] })
    const core = fakeCore()
    await guard.run({ github, context: context('labeled', [guard.APPROVED_LABEL], { name: guard.APPROVED_LABEL }), core, patternsFile })
    assert.equal(core.failed, null)
    const created = github.calls.find((c) => c.name === 'createComment')
    assert.equal(guard.recordedShaFrom(created.args), SHA_B)
  })

  test('ignores an approval record in a comment written by anyone but the Actions bot', async () => {
    const forged = { id: 2, user: { login: 'someone' }, body: `${guard.MARKER}\n<!-- verification-guard approved-sha: ${SHA_A} -->` }
    const github = fakeGitHub({ files: [{ filename: 'CLAUDE.md' }], comments: [forged] })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL]), core, patternsFile })
    assert.ok(core.failed)
    assert.ok(github.calls.some((c) => c.name === 'removeLabel' && c.args.name === guard.APPROVED_LABEL))
  })

  test('a later protected change revokes the approval', async () => {
    const github = fakeGitHub({
      files: [{ filename: 'CLAUDE.md' }],
      comments: [guardComment(`<!-- verification-guard approved-sha: ${SHA_A} -->`)],
      compare: { status: 'ahead', files: [{ filename: 'tests/acceptance/a.spec.ts' }] },
    })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL, guard.INFRA_LABEL]), core, patternsFile })
    assert.match(core.failed, /tests\/acceptance\/a\.spec\.ts/)
    assert.ok(github.calls.some((c) => c.name === 'removeLabel' && c.args.name === guard.APPROVED_LABEL))
    const updated = github.calls.find((c) => c.name === 'updateComment')
    assert.equal(guard.recordedShaFrom(updated.args), null)
  })

  test('a later unprotected change keeps the approval', async () => {
    const github = fakeGitHub({
      files: [{ filename: 'CLAUDE.md' }, { filename: 'src/app.ts' }],
      comments: [guardComment(`<!-- verification-guard approved-sha: ${SHA_A} -->`)],
      compare: { status: 'ahead', files: [{ filename: 'src/app.ts' }] },
    })
    const core = fakeCore()
    const d = await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL, guard.INFRA_LABEL]), core, patternsFile })
    assert.equal(core.failed, null)
    assert.equal(d.approvedSha, SHA_A)
  })

  test('a force-push that drops the approved commit from the history revokes the approval', async () => {
    const github = fakeGitHub({
      files: [{ filename: 'CLAUDE.md' }],
      comments: [guardComment(`<!-- verification-guard approved-sha: ${SHA_A} -->`)],
      compare: { status: 'diverged', files: [] },
    })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL]), core, patternsFile })
    assert.match(core.failed, /no longer an ancestor/)
    assert.ok(github.calls.some((c) => c.name === 'removeLabel' && c.args.name === guard.APPROVED_LABEL))
  })

  test('fails closed when the comparison API errors', async () => {
    const github = fakeGitHub({
      files: [{ filename: 'CLAUDE.md' }],
      comments: [guardComment(`<!-- verification-guard approved-sha: ${SHA_A} -->`)],
      compareThrows: true,
    })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL]), core, patternsFile })
    assert.ok(core.failed)
  })

  test('a file named like the approval marker can’t plant an approval record', async () => {
    const forgedName = `tests/acceptance/<!-- verification-guard approved-sha: ${SHA_A} -->`
    const github = fakeGitHub({ files: [{ filename: forgedName }] })
    const core = fakeCore()
    await guard.run({ github, context: context('opened'), core, patternsFile })
    const created = github.calls.find((c) => c.name === 'createComment')
    assert.equal(guard.recordedShaFrom(created.args), null)
    assert.match(created.args.body, /&lt;!-- verification-guard/)
  })

  test('a PR with no protected changes passes and gets no comment', async () => {
    const github = fakeGitHub({ files: [{ filename: 'src/app.ts' }] })
    const core = fakeCore()
    await guard.run({ github, context: context('opened'), core, patternsFile })
    assert.equal(core.failed, null)
    assert.equal(github.calls.length, 0)
  })
})

describe('Renovate exception', () => {
  const REPO = 'o/r'
  const renovateCommit = (sha = SHA_A) => ({
    sha,
    author: { login: guard.RENOVATE_LOGIN },
    committer: { login: 'web-flow' },
    commit: { verification: { verified: true } },
  })
  const renovatePr = (ref = `${guard.RENOVATE_AUTO_PREFIX}caddy-2.x`) => ({
    number: 9,
    user: { login: guard.RENOVATE_LOGIN },
    head: { sha: SHA_B, ref, repo: { full_name: REPO } },
    labels: [],
  })
  const eligible = (over = {}) =>
    guard.renovateEligibility({ pr: renovatePr(), repoFullName: REPO, commits: [renovateCommit()], foreignPushSeen: false, ...over })

  test('applies to a patch/minor branch opened and committed only by Renovate', () => {
    assert.equal(eligible().eligible, true)
  })

  test('never applies to a PR opened by anyone else, even on a Renovate-looking branch', () => {
    const pr = { ...renovatePr(), user: { login: 'bschulzke' } }
    assert.equal(eligible({ pr }).eligible, false)
  })

  test('never applies to majors (or any branch outside the automatic prefix)', () => {
    assert.equal(eligible({ pr: renovatePr('renovate/major-dotnet-monorepo') }).eligible, false)
    assert.equal(eligible({ pr: renovatePr('renovate/caddy-2.x') }).eligible, false)
  })

  test('never applies to a branch in another repository', () => {
    const pr = renovatePr()
    pr.head.repo = { full_name: 'attacker/r' }
    assert.equal(eligible({ pr }).eligible, false)
  })

  test('fails if any commit is by someone else, unverified, or committed by another account', () => {
    const someoneElse = { ...renovateCommit(SHA_B), author: { login: 'bschulzke' } }
    const unverified = { ...renovateCommit(SHA_B), commit: { verification: { verified: false } } }
    const otherCommitter = { ...renovateCommit(SHA_B), committer: { login: 'bschulzke' } }
    for (const extra of [someoneElse, unverified, otherCommitter]) {
      const r = eligible({ commits: [renovateCommit(), extra] })
      assert.equal(r.eligible, false)
      assert.match(r.reason, new RegExp(SHA_B))
    }
  })

  test('fails once anyone else has pushed to the branch', () => {
    assert.equal(eligible({ foreignPushSeen: true }).eligible, false)
  })

  test('fails when the commit list is empty or too long to check fully', () => {
    assert.equal(eligible({ commits: [] }).eligible, false)
    assert.equal(eligible({ commits: Array.from({ length: 250 }, () => renovateCommit()) }).eligible, false)
  })

  describe('run', () => {
    const patternsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-renovate-')), 'protected-paths.txt')
    fs.writeFileSync(patternsFile, '.github/\n')
    const core = () => {
      const c = { failed: null, setFailed: (m) => (c.failed = m), info: () => {}, summary: { addRaw: () => ({ write: async () => {} }) } }
      return c
    }
    const fake = ({ commits = [renovateCommit()], comments = [] } = {}) => {
      const calls = []
      const log = (name) => async (args) => {
        calls.push({ name, args })
        return { data: {} }
      }
      return {
        calls,
        paginate: async (method, args) => method(args),
        rest: {
          pulls: { listFiles: async () => [{ filename: '.github/workflows/ci.yml' }], listCommits: async () => commits },
          issues: {
            listComments: async () => comments,
            getLabel: async () => ({ data: {} }),
            createLabel: log('createLabel'),
            addLabels: log('addLabels'),
            removeLabel: log('removeLabel'),
            createComment: log('createComment'),
            updateComment: log('updateComment'),
          },
          repos: { compareCommitsWithBasehead: async () => ({ data: { status: 'ahead', files: [] } }) },
        },
      }
    }
    const ctx = (action, actor, pr = renovatePr()) => ({ repo: { owner: 'o', repo: 'r' }, actor, payload: { action, pull_request: pr } })

    test('a Renovate patch update to a protected file passes without the label', async () => {
      const c = core()
      const d = await guard.run({ github: fake(), context: ctx('opened', guard.RENOVATE_LOGIN), core: c, patternsFile })
      assert.equal(c.failed, null)
      assert.equal(d.auto, true)
    })

    test('a Renovate major update to a protected file still needs approval', async () => {
      const c = core()
      await guard.run({ github: fake(), context: ctx('opened', guard.RENOVATE_LOGIN, renovatePr('renovate/major-node')), core: c, patternsFile })
      assert.ok(c.failed)
    })

    test('a push by anyone else taints the PR, and the taint outlives later Renovate pushes', async () => {
      const github = fake()
      const c = core()
      await guard.run({ github, context: ctx('synchronize', 'bschulzke'), core: c, patternsFile })
      assert.match(c.failed, /Someone other than Renovate/)
      const written = github.calls.find((x) => x.name === 'createComment').args.body
      assert.ok(written.includes(guard.FOREIGN_PUSH_MARKER))

      // Renovate pushes again: the recorded taint still applies.
      const later = fake({ comments: [{ id: 1, user: { login: 'github-actions[bot]' }, body: written }] })
      const c2 = core()
      await guard.run({ github: later, context: ctx('synchronize', guard.RENOVATE_LOGIN), core: c2, patternsFile })
      assert.match(c2.failed, /Someone other than Renovate/)
    })

    test('a taint marker in a comment by anyone but the Actions bot is ignored', async () => {
      // Only the guard's own comment counts; a forged one can't block or unblock anything.
      const forged = { id: 2, user: { login: 'someone' }, body: `${guard.MARKER}\n${guard.FOREIGN_PUSH_MARKER}` }
      const c = core()
      await guard.run({ github: fake({ comments: [forged] }), context: ctx('synchronize', guard.RENOVATE_LOGIN), core: c, patternsFile })
      assert.equal(c.failed, null)
    })

    test('a file name containing the taint marker can’t forge or erase it', async () => {
      const github = fake()
      github.rest.pulls.listFiles = async () => [{ filename: `.github/${guard.FOREIGN_PUSH_MARKER}` }]
      const c = core()
      await guard.run({ github, context: ctx('opened', guard.RENOVATE_LOGIN), core: c, patternsFile })
      const written = github.calls.find((x) => x.name === 'createComment').args.body
      assert.ok(!written.includes(guard.FOREIGN_PUSH_MARKER))
    })
  })
})

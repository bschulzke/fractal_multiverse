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
      '.claude/skills/implementer/SKILL.md',
      'docs/verification.md',
      'docs/adversary/pr-50.md',
      '.github/adversary-report/check.mjs',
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
  const change = (path, sha, status = 'modified') => ({ path, from: null, status, sha })
  const approvedChanges = [change('CLAUDE.md', 'c1'), change('tests/acceptance/a.spec.ts', 'a1', 'added')]
  const record = { sha: SHA_A, changes: approvedChanges }
  const base = { protectedFiles: ['CLAUDE.md'], hasApprovedLabel: false, justApproved: false, headSha: SHA_B, record: null, currentChanges: approvedChanges }

  test('passes when no protected path changed', () => {
    assert.equal(guard.decide({ ...base, protectedFiles: [] }).status, 'clean')
  })

  test('fails until the owner approves', () => {
    assert.equal(guard.decide(base).status, 'needs-approval')
  })

  test('approving records the commit and the PR’s protected changes as they are now', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, justApproved: true })
    assert.equal(d.status, 'approved')
    assert.deepEqual(d.record, { sha: SHA_B, changes: approvedChanges })
  })

  test('stays approved while the PR’s protected changes are exactly what was approved (whatever else changed)', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, record })
    assert.deepEqual([d.status, d.removeApproval], ['approved', false])
    assert.deepEqual(d.record, record)
  })

  test('revokes approval when an approved protected file’s content changes', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, record, currentChanges: [change('CLAUDE.md', 'c2'), approvedChanges[1]] })
    assert.deepEqual([d.status, d.removeApproval], ['needs-approval', true])
    assert.match(d.reason, /CLAUDE\.md/)
    assert.doesNotMatch(d.reason, /a\.spec\.ts/)
  })

  test('revokes approval when the PR starts changing another protected file, or stops changing one', () => {
    const added = guard.decide({ ...base, hasApprovedLabel: true, record, currentChanges: [...approvedChanges, change('tests/security/x.ts', 'x1', 'added')] })
    assert.match(added.reason, /tests\/security\/x\.ts/)
    const dropped = guard.decide({ ...base, hasApprovedLabel: true, record, currentChanges: [approvedChanges[0]] })
    assert.match(dropped.reason, /tests\/acceptance\/a\.spec\.ts/)
    assert.equal(added.status, 'needs-approval')
    assert.equal(dropped.status, 'needs-approval')
  })

  test('a rename or a deletion with the same file name still counts as a different change', () => {
    const renamed = guard.decide({ ...base, hasApprovedLabel: true, record, currentChanges: [{ ...approvedChanges[0], from: 'OLD.md', status: 'renamed' }, approvedChanges[1]] })
    assert.equal(renamed.status, 'needs-approval')
    const deleted = guard.decide({ ...base, hasApprovedLabel: true, record, currentChanges: [{ ...approvedChanges[0], status: 'removed' }, approvedChanges[1]] })
    assert.equal(deleted.status, 'needs-approval')
  })

  test('does not trust a label the guard never recorded (including a record from the old commit-based guard)', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, record: null })
    assert.deepEqual([d.status, d.removeApproval], ['needs-approval', true])
  })

  test('fails closed when the PR’s file list is too long to read in full', () => {
    const d = guard.decide({ ...base, hasApprovedLabel: true, record, currentChanges: null })
    assert.deepEqual([d.status, d.removeApproval], ['needs-approval', true])
  })
})

describe('run (against a fake GitHub API)', () => {
  const patternsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-test-')), 'protected-paths.txt')
  fs.writeFileSync(patternsFile, 'tests/acceptance/\nCLAUDE.md\n')

  function fakeGitHub({ files, comments = [], commits = [] }) {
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

  const recordComment = (record) => guardComment(`<!-- verification-guard approved: ${guard.encodeRecord(record)} -->`)
  const approvedClaude = { sha: SHA_A, changes: [{ path: 'CLAUDE.md', from: null, status: 'modified', sha: 'c1' }] }

  test('approval records the PR’s protected changes in a comment only the Actions bot can write', async () => {
    const github = fakeGitHub({ files: [{ filename: 'CLAUDE.md', status: 'modified', sha: 'c1' }, { filename: 'src/app.ts', status: 'modified', sha: 's1' }] })
    const core = fakeCore()
    await guard.run({ github, context: context('labeled', [guard.APPROVED_LABEL], { name: guard.APPROVED_LABEL }), core, patternsFile })
    assert.equal(core.failed, null)
    const created = github.calls.find((c) => c.name === 'createComment')
    assert.deepEqual(guard.recordFrom(created.args), { sha: SHA_B, changes: approvedClaude.changes })
  })

  test('ignores an approval record in a comment written by anyone but the Actions bot', async () => {
    const forged = { id: 2, user: { login: 'someone' }, body: `${guard.MARKER}\n<!-- verification-guard approved: ${guard.encodeRecord(approvedClaude)} -->` }
    const github = fakeGitHub({ files: [{ filename: 'CLAUDE.md', status: 'modified', sha: 'c1' }], comments: [forged] })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL]), core, patternsFile })
    assert.ok(core.failed)
    assert.ok(github.calls.some((c) => c.name === 'removeLabel' && c.args.name === guard.APPROVED_LABEL))
  })

  test('updating the branch from master keeps the approval: master’s changes are not the PR’s', async () => {
    // After merging master, the PR's own file list is unchanged: GitHub lists a
    // PR's files against its base, so master's protected changes aren't in it.
    const github = fakeGitHub({ files: [{ filename: 'CLAUDE.md', status: 'modified', sha: 'c1' }, { filename: 'src/app.ts', status: 'modified', sha: 's2' }], comments: [recordComment(approvedClaude)] })
    const core = fakeCore()
    const d = await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL, guard.INFRA_LABEL]), core, patternsFile })
    assert.equal(core.failed, null)
    assert.deepEqual(d.record, approvedClaude)
    assert.equal(guard.recordFrom(github.calls.find((c) => c.name === 'updateComment').args).sha, SHA_A)
  })

  test('a later change to an approved protected file revokes the approval', async () => {
    const github = fakeGitHub({ files: [{ filename: 'CLAUDE.md', status: 'modified', sha: 'c2' }], comments: [recordComment(approvedClaude)] })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL, guard.INFRA_LABEL]), core, patternsFile })
    assert.match(core.failed, /no longer what was approved .*CLAUDE\.md/)
    assert.ok(github.calls.some((c) => c.name === 'removeLabel' && c.args.name === guard.APPROVED_LABEL))
    assert.equal(guard.recordFrom(github.calls.find((c) => c.name === 'updateComment').args), null)
  })

  test('a later change that adds a protected file revokes the approval', async () => {
    const github = fakeGitHub({
      files: [{ filename: 'CLAUDE.md', status: 'modified', sha: 'c1' }, { filename: 'tests/acceptance/new.spec.ts', status: 'added', sha: 'n1' }],
      comments: [recordComment(approvedClaude)],
    })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL]), core, patternsFile })
    assert.match(core.failed, /tests\/acceptance\/new\.spec\.ts/)
  })

  test('a force-push or rebase that leaves the protected changes identical keeps the approval', async () => {
    const github = fakeGitHub({ files: [{ filename: 'CLAUDE.md', status: 'modified', sha: 'c1' }], comments: [recordComment(approvedClaude)] })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL]), core, patternsFile })
    assert.equal(core.failed, null)
  })

  test('fails closed when the PR changes too many files to read', async () => {
    const files = Array.from({ length: 3000 }, (_, i) => ({ filename: i === 0 ? 'CLAUDE.md' : `src/f${i}.ts`, status: 'modified', sha: 'x' }))
    const github = fakeGitHub({ files, comments: [recordComment(approvedClaude)] })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL]), core, patternsFile })
    assert.match(core.failed, /more than 3000 files/)
  })

  test('an unreadable approval record is treated as no record', async () => {
    const github = fakeGitHub({ files: [{ filename: 'CLAUDE.md', status: 'modified', sha: 'c1' }], comments: [guardComment('<!-- verification-guard approved: bm90IGpzb24= -->')] })
    const core = fakeCore()
    await guard.run({ github, context: context('synchronize', [guard.APPROVED_LABEL]), core, patternsFile })
    assert.match(core.failed, /no record of what was approved/)
  })

  test('an approval record without a commit and a list of changes is not a record', () => {
    const body = (obj) => ({ body: `<!-- verification-guard approved: ${guard.encodeRecord(obj)} -->` })
    assert.equal(guard.recordFrom(body({ changes: approvedClaude.changes })), null)
    assert.equal(guard.recordFrom(body({ sha: SHA_A, changes: 'CLAUDE.md' })), null)
    assert.equal(guard.recordFrom(body([])), null)
    assert.deepEqual(guard.recordFrom(body(approvedClaude)), approvedClaude)
  })

  test('a file named like the approval marker can’t plant an approval record', async () => {
    const forgedName = `tests/acceptance/<!-- verification-guard approved: ${guard.encodeRecord(approvedClaude)} -->`
    const github = fakeGitHub({ files: [{ filename: forgedName, status: 'added', sha: 'f1' }] })
    const core = fakeCore()
    await guard.run({ github, context: context('opened'), core, patternsFile })
    const created = github.calls.find((c) => c.name === 'createComment')
    assert.equal(guard.recordFrom(created.args), null)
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

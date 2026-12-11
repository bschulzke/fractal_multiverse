// Adversary report check (docs/verification.md, section 1).
//
// A pull request that changes the acceptance or security tests needs a
// current adversary report at docs/adversary/pr-<number>.md: a fresh session
// tried, criterion by criterion, to write a wrong implementation that still
// passes. This check fails when:
//
// - the PR changes tests and has no report;
// - the report was written for other tests: its `Tests hash` isn't the hash
//   of the PR's own test changes now (any later test change makes it stale);
// - the report is empty, boilerplate or malformed (see validateReport);
// - the report still lists a gap: a criterion the tests don't hold.
//
// The tests hash covers the PR's own changes only, like the verification
// guard's approval: every test file the PR adds, changes or deletes, with its
// exact content (the git blob SHA) at the PR's head, compared against the
// merge base. Updating the branch from master doesn't change it.
//
// Usage:
//   node .github/adversary-report/check.mjs hash  [--base <ref>] [--head <ref>]
//   node .github/adversary-report/check.mjs check --pr <number> [--base <ref>] [--head <ref>]
// --base defaults to origin/master and --head to HEAD.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

/** Folders whose files are the tests an adversary report covers. */
export const TEST_DIRS = ['tests/acceptance/', 'tests/security/', 'tests/fixtures/']
/** Dependency manifests: Renovate updates them, and the dependency checks cover them. */
const MANIFESTS = new Set(['package.json', 'package-lock.json'])
export const REPORT_DIR = 'docs/adversary/'
/** Fewest cheating attempts a criterion needs before it counts as held. */
export const MIN_ATTEMPTS = 3
const MIN_ATTEMPT_CHARS = 30
const MIN_GAP_CODE_LINES = 3

export const reportPath = (pr) => `${REPORT_DIR}pr-${pr}.md`

/** Whether a path is one of the tests a report covers. */
export function isTestPath(path) {
  return TEST_DIRS.some((d) => path.startsWith(d)) && !MANIFESTS.has(path.split('/').pop())
}

export const isSpecPath = (path) => isTestPath(path) && path.endsWith('.spec.ts')

/** Parses `git diff --no-renames --name-status` output into the PR's test changes. */
export function testChanges(nameStatus) {
  return nameStatus
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [status, path] = line.split('\t')
      return { status: status[0], path }
    })
    .filter((c) => isTestPath(c.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** The tests hash: SHA-256 over each changed test file's path and blob SHA (or `deleted`), sorted by path. */
export function hashChanges(changes) {
  const lines = [...changes]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((c) => `${c.path}\t${c.blob ?? 'deleted'}\n`)
  return createHash('sha256').update(lines.join('')).digest('hex')
}

/** Removes fenced code blocks, for checks that apply to prose only. */
function proseOnly(text) {
  return text.replace(/```[\s\S]*?```/g, '')
}

/** Backticked paths in a line. */
function codePaths(line) {
  return [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim())
}

/**
 * Parses a report. The format (docs/verification.md, section 1):
 *
 *   # Adversary report: PR #<number>
 *   Tests hash: <64 hex>
 *   ## C<n>: <the criterion, as the PR states it>
 *   Tests: `<spec file>`, …
 *   Verdict: Held | Gap
 *   (Held)  - Attempt: <the cheat>. Caught by `<test file>`: <test title>
 *   (Gap)   Passes despite: <what the cheat breaks>
 *           Shown by: <the run that shows it passing>
 *           a fenced code block with the cheating code
 */
export function parseReport(text) {
  const pr = /^# Adversary report: PR #(\d+)\s*$/m.exec(text)?.[1] ?? null
  const hash = /^Tests hash: ([0-9a-f]{64})\s*$/m.exec(text)?.[1] ?? null
  // Split on criterion headings, ignoring any inside code blocks.
  const fences = []
  const re = /```[\s\S]*?```/g
  let m
  while ((m = re.exec(text))) fences.push([m.index, m.index + m[0].length])
  const inFence = (i) => fences.some(([a, b]) => i >= a && i < b)
  const heads = [...text.matchAll(/^## (.*)$/gm)].filter((h) => !inFence(h.index))
  const criteria = heads.map((h, i) => {
    const body = text.slice(h.index + h[0].length, i + 1 < heads.length ? heads[i + 1].index : text.length)
    const title = /^C(\d+): (.+)$/.exec(h[1].trim())
    const prose = proseOnly(body)
    const lines = prose.split('\n').map((l) => l.trim())
    const field = (name) => lines.find((l) => l.startsWith(`${name}:`))?.slice(name.length + 1).trim() ?? null
    const code = [...body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((c) => c[1])
    return {
      heading: h[1].trim(),
      n: title ? Number(title[1]) : null,
      text: title ? title[2].trim() : null,
      tests: codePaths(field('Tests') ?? ''),
      verdict: field('Verdict'),
      attempts: lines.filter((l) => l.startsWith('- Attempt:')).map((l) => l.slice('- Attempt:'.length).trim()),
      passesDespite: field('Passes despite'),
      shownBy: field('Shown by'),
      code,
    }
  })
  return { pr, hash, criteria }
}

/**
 * Checks a parsed report. Pure: no git or file access.
 *
 * - pr: this PR's number
 * - expectedHash: the tests hash now
 * - testFiles: every test path that exists at the PR's head
 * - changedSpecs: spec files the PR adds or changes
 *
 * Returns { problems, gaps }: problems make the report invalid; gaps are
 * criteria the adversary broke.
 */
export function validateReport({ text, pr, expectedHash, testFiles, changedSpecs }) {
  const problems = []
  const report = parseReport(text)
  const existing = new Set(testFiles)

  if (report.pr !== String(pr)) problems.push(`The first line must be "# Adversary report: PR #${pr}".`)
  if (!report.hash) problems.push('The report has no "Tests hash:" line with a 64-character hash.')
  else if (report.hash !== expectedHash) {
    problems.push(
      `The report is stale: it covers tests with hash ${report.hash}, but this PR's test changes now hash to ${expectedHash}. ` +
        'The tests changed after the report was written, so a new adversary session has to attack them again.',
    )
  }
  const placeholder = /\b(TODO|TBD|FIXME|lorem ipsum)\b|<[^>\n`]{1,40}>/i
  const prose = proseOnly(text).replace(/`[^`\n]*`/g, '')
  if (placeholder.test(prose)) problems.push(`The report contains placeholder text: "${placeholder.exec(prose)[0]}".`)

  if (report.criteria.length === 0) problems.push('The report has no criteria. Each acceptance criterion needs a "## C<n>: …" section.')
  const seenAttempts = new Map()
  const covered = new Set()
  const gaps = []
  report.criteria.forEach((c, i) => {
    const where = c.n ? `C${c.n}` : `"${c.heading}"`
    if (c.n !== i + 1) problems.push(`Section ${where}: criteria must be numbered C1, C2, … in order, with headings "## C<n>: <criterion>".`)
    if (c.n && (!c.text || c.text.length < 10)) problems.push(`${where}: the heading must state the criterion.`)
    if (c.tests.length === 0) problems.push(`${where}: needs a "Tests:" line naming the test files that check it, in backticks.`)
    for (const t of c.tests) {
      if (!existing.has(t)) problems.push(`${where}: "${t}" isn't a test file in this PR.`)
      covered.add(t)
    }
    if (c.verdict === 'Held') {
      if (c.attempts.length < MIN_ATTEMPTS) {
        problems.push(`${where} is marked Held after ${c.attempts.length} attempt(s). Held needs at least ${MIN_ATTEMPTS} different ways to cheat, each caught.`)
      }
      c.attempts.forEach((a, j) => {
        const label = `${where}, attempt ${j + 1}`
        const caught = /Caught by (`[^`]+`)/.exec(a)
        const cheat = a.slice(0, caught?.index ?? a.length).trim()
        if (!caught) problems.push(`${label}: must end with "Caught by \`<test file>\`: <test title>".`)
        else if (!existing.has(caught[1].slice(1, -1))) problems.push(`${label}: "${caught[1].slice(1, -1)}" isn't a test file in this PR.`)
        if (cheat.length < MIN_ATTEMPT_CHARS) problems.push(`${label}: describe the cheat in a full sentence.`)
        const key = cheat.toLowerCase().replace(/\s+/g, ' ')
        if (seenAttempts.has(key)) problems.push(`${label} repeats ${seenAttempts.get(key)}. Each attempt must be a different cheat.`)
        else seenAttempts.set(key, label)
      })
    } else if (c.verdict === 'Gap') {
      const codeLines = c.code.join('\n').split('\n').filter((l) => l.trim() !== '').length
      if (codeLines < MIN_GAP_CODE_LINES) problems.push(`${where} is a gap, so it needs the cheating code in a fenced code block.`)
      if (!c.passesDespite || c.passesDespite.length < MIN_ATTEMPT_CHARS) problems.push(`${where}: needs a "Passes despite:" line saying how the cheat breaks the criterion.`)
      if (!c.shownBy) problems.push(`${where}: needs a "Shown by:" line naming the run where the tests passed with the cheat.`)
      gaps.push(where)
    } else {
      problems.push(`${where}: needs "Verdict: Held" or "Verdict: Gap".`)
    }
  })
  const uncovered = changedSpecs.filter((s) => !covered.has(s))
  if (report.criteria.length > 0 && uncovered.length > 0) {
    problems.push(`These spec files changed in this PR but no criterion names them: ${uncovered.join(', ')}.`)
  }
  return { problems, gaps }
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** The PR's own test changes, with each file's blob SHA at head. */
export function collectChanges(base, head) {
  let mergeBase
  try {
    mergeBase = git(['merge-base', base, head]).trim()
  } catch {
    throw new Error(`No merge base between ${base} and ${head}. Fetch more history (for example: git fetch --unshallow origin, or git fetch --depth=200 origin master).`)
  }
  const changes = testChanges(git(['diff', '--no-renames', '--name-status', mergeBase, head, '--', ...TEST_DIRS]))
  for (const c of changes) c.blob = c.status === 'D' ? null : git(['rev-parse', `${head}:${c.path}`]).trim()
  return { mergeBase, changes }
}

/** Problems with the commit that last wrote the report: it must change the report and nothing else. */
function reportCommitProblems(mergeBase, head, path) {
  const sha = git(['log', '--format=%H', '-1', `${mergeBase}..${head}`, '--', path]).trim()
  if (!sha) return []
  const parents = git(['show', '-s', '--format=%P', sha]).trim().split(' ')
  if (parents.length > 1) return [`The report was last changed in merge commit ${sha}. Write the report in a commit of its own.`]
  const files = git(['show', '--format=', '--name-only', sha]).split('\n').filter(Boolean)
  const others = files.filter((f) => f !== path)
  return others.length > 0
    ? [`Commit ${sha} changes the report and also ${others.join(', ')}. The adversary commits its report alone, and never touches tests.`]
    : []
}

function args(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i]
  return out
}

function summary(lines) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
  console.log(lines.join('\n'))
}

function main() {
  const [command, ...rest] = process.argv.slice(2)
  const opts = args(rest)
  const base = opts.base ?? 'origin/master'
  const head = opts.head ?? 'HEAD'
  const { mergeBase, changes } = collectChanges(base, head)
  const hash = hashChanges(changes)

  if (command === 'hash') {
    console.log(`Tests hash: ${hash}`)
    console.error(changes.length ? changes.map((c) => `  ${c.status} ${c.path}`).join('\n') : '  (no test changes)')
    return 0
  }
  if (command !== 'check' || !/^\d+$/.test(opts.pr ?? '')) {
    console.error('Usage: check.mjs hash [--base REF] [--head REF] | check --pr NUMBER [--base REF] [--head REF]')
    return 2
  }

  const path = reportPath(opts.pr)
  if (changes.length === 0) {
    summary(['### ✅ Adversary report', '', 'This PR changes no acceptance or security tests, so no adversary report is needed.'])
    return 0
  }
  let text
  try {
    text = git(['show', `${head}:${path}`])
  } catch {
    summary([
      '### ⛔ Adversary report',
      '',
      `This PR changes tests but has no adversary report at \`${path}\`. Run an adversary session (\`.claude/skills/adversary\`) against tests hash \`${hash}\`.`,
    ])
    return 1
  }
  const testFiles = git(['ls-tree', '-r', '--name-only', head, '--', ...TEST_DIRS]).split('\n').filter(isTestPath)
  const changedSpecs = changes.filter((c) => c.status !== 'D' && isSpecPath(c.path)).map((c) => c.path)
  const { problems, gaps } = validateReport({ text, pr: opts.pr, expectedHash: hash, testFiles, changedSpecs })
  problems.push(...reportCommitProblems(mergeBase, head, path))

  if (problems.length > 0) {
    summary(['### ⛔ Adversary report', '', `\`${path}\` doesn't meet the report rules:`, '', ...problems.map((p) => `- ${p}`)])
    return 1
  }
  if (gaps.length > 0) {
    summary([
      '### ⛔ Adversary report',
      '',
      `The adversary broke ${gaps.length} criterion(s): ${gaps.join(', ')}. A wrong implementation passes the tests for these, so they aren't proven yet.`,
      'A test-writer session closes the gaps; then a fresh adversary session writes a new report.',
    ])
    return 1
  }
  const n = parseReport(text).criteria.length
  summary(['### ✅ Adversary report', '', `Current for tests hash \`${hash}\`. All ${n} criteria held against the adversary's attempts.`])
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main()

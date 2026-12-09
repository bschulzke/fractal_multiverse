// Verification guard: flags pull requests that touch protected verification
// infrastructure (docs/verification.md, section 3).
//
// Runs from .github/workflows/verification-guard.yml on pull_request_target,
// always using the copy of this file on the base branch, so a pull request
// can't change the guard that judges it. It never checks out or runs the
// pull request's code; it reads file lists through the GitHub API only.

'use strict'

const fs = require('node:fs')
const path = require('node:path')

const INFRA_LABEL = 'verification-infra'
const APPROVED_LABEL = 'verification-approved'
const MARKER = '<!-- verification-guard -->'
// The approval record: base64 JSON, so file names (attacker-controlled) can't break out of the comment.
const RECORD_MARKER = /<!-- verification-guard approved: ([A-Za-z0-9+/=]+) -->/
const FOREIGN_PUSH_MARKER = '<!-- verification-guard foreign-push -->'

// Renovate exception (docs/verification.md, section 3). Renovate's patch,
// minor, digest and pin updates go to branches under RENOVATE_AUTO_PREFIX
// (set in .github/renovate.json5, a protected file); majors go elsewhere and
// still need the owner. renovate[bot] is a GitHub App identity: an agent
// acting through the owner's account can't open a PR as it.
const RENOVATE_LOGIN = 'renovate[bot]'
const RENOVATE_AUTO_PREFIX = 'renovate/auto/'
// Commits created through the API by a GitHub App are committed by
// `web-flow` (GitHub itself) and signed by GitHub.
const RENOVATE_COMMITTERS = new Set([RENOVATE_LOGIN, 'web-flow'])
// pulls.listCommits returns at most 250 commits.
const COMMIT_LIST_LIMIT = 250
// pulls.listFiles returns at most 3,000 files; past that the PR's changes can't all be checked.
const FILE_LIST_LIMIT = 3000

/** Reads protected-paths.txt into a list of globs. */
function parsePatterns(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

/** Converts one glob from protected-paths.txt to an anchored RegExp. */
function globToRegExp(glob) {
  const pattern = glob.endsWith('/') ? `${glob}**` : glob
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        out += '(?:.*/)?' // `**/`: zero or more folders
        i += 2
      } else {
        out += '.*' // `**` at the end: anything below
        i += 1
      }
    } else if (c === '*') {
      out += '[^/]*'
    } else if (c === '?') {
      out += '[^/]'
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`^${out}$`)
}

/** Returns the files that match any protected glob, sorted and de-duplicated. */
function matchProtected(files, patterns) {
  const regexes = patterns.map(globToRegExp)
  const hits = new Set(files.filter((f) => regexes.some((r) => r.test(f))))
  return [...hits].sort()
}

/** Every path a changed file touches: its name, and its old name if renamed. */
function changedPaths(files) {
  return files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean))
}

/**
 * The PR's own protected changes, which is what an approval covers: every
 * protected file the PR adds, changes, deletes or renames, with its exact
 * content at the PR's head (the blob SHA). GitHub lists a PR's files against
 * its base branch, so changes that came in from the base (a branch update)
 * aren't here: they were reviewed when they merged there.
 */
function protectedChanges(files, patterns) {
  return files
    .filter((f) => matchProtected(changedPaths([f]), patterns).length > 0)
    .map((f) => ({ path: f.filename, from: f.previous_filename ?? null, status: f.status, sha: f.sha ?? null }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** Paths whose protected change differs between the approval and now: new, gone, or different content. */
function changesSinceApproval(approved, current) {
  const key = (c) => JSON.stringify([c.path, c.from, c.status, c.sha])
  const before = new Set(approved.map(key))
  const after = new Set(current.map(key))
  const differ = [...approved.filter((c) => !after.has(key(c))), ...current.filter((c) => !before.has(key(c)))]
  return [...new Set(differ.map((c) => c.path))].sort()
}

function encodeRecord(record) {
  return Buffer.from(JSON.stringify(record)).toString('base64')
}

/** The approval recorded in the guard's own comment, or null. */
function recordFrom(comment) {
  const match = comment && RECORD_MARKER.exec(comment.body ?? '')
  if (!match) return null
  try {
    const record = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'))
    return typeof record?.sha === 'string' && Array.isArray(record.changes) ? record : null
  } catch {
    return null
  }
}

/**
 * Decides whether a PR qualifies for the Renovate exception. Pure: no API calls.
 * Every condition must hold; any doubt means the normal approval rules apply.
 *
 * - pr: the pull request payload
 * - repoFullName: owner/repo of the base repository
 * - commits: the PR's commits (pulls.listCommits)
 * - foreignPushSeen: someone other than Renovate has pushed to the branch
 */
function renovateEligibility({ pr, repoFullName, commits, foreignPushSeen }) {
  const no = (why) => ({ eligible: false, reason: why })
  if (pr.user?.login !== RENOVATE_LOGIN) return no('Not opened by Renovate.')
  if (pr.head?.repo?.full_name !== repoFullName) return no('Renovate PR from another repository.')
  if (!pr.head.ref.startsWith(RENOVATE_AUTO_PREFIX)) {
    return no('A Renovate major update (or other non-automatic update): owner approval required.')
  }
  if (foreignPushSeen) return no('Someone other than Renovate has pushed to this branch, so the Renovate exception no longer applies.')
  if (commits.length === 0 || commits.length >= COMMIT_LIST_LIMIT) return no('The commits on this PR could not all be checked.')
  const bad = commits.find(
    (c) =>
      c.author?.login !== RENOVATE_LOGIN ||
      !RENOVATE_COMMITTERS.has(c.committer?.login) ||
      c.commit?.verification?.verified !== true,
  )
  if (bad) return no(`Commit ${bad.sha} is not a verified commit by Renovate.`)
  return {
    eligible: true,
    reason:
      'Passed automatically: a Renovate patch, minor, digest or pin update. The PR was opened by Renovate, every commit is a verified Renovate commit, and no one else has pushed to the branch.',
  }
}

/**
 * Decides the guard's verdict. Pure: no API calls.
 *
 * - protectedFiles: protected paths changed by the PR as a whole
 * - hasApprovedLabel: whether `verification-approved` is on the PR now
 * - justApproved: this event is the owner adding `verification-approved`
 * - record: the approval recorded earlier ({ sha, changes }), or null
 * - currentChanges: the PR's protected changes now (protectedChanges), or
 *   null when the PR's file list is too long to read in full
 */
function decide({ protectedFiles, hasApprovedLabel, justApproved, headSha, record, currentChanges, renovate }) {
  if (protectedFiles.length === 0) {
    return { status: 'clean', record: null, removeApproval: false, reason: 'No protected paths changed.' }
  }
  if (renovate?.eligible) {
    return { status: 'approved', auto: true, record: null, removeApproval: false, reason: renovate.reason }
  }
  if (currentChanges === null) {
    return {
      status: 'needs-approval',
      record: null,
      removeApproval: hasApprovedLabel,
      reason: `This PR changes more than ${FILE_LIST_LIMIT} files, so the guard can't check them all. It can't be approved.`,
    }
  }
  if (justApproved) {
    return { status: 'approved', record: { sha: headSha, changes: currentChanges }, removeApproval: false, reason: `Approved at ${headSha}.` }
  }
  if (!hasApprovedLabel) {
    const why = renovate ? `Renovate exception not applied: ${renovate.reason} ` : ''
    return { status: 'needs-approval', record: null, removeApproval: false, reason: `${why}Protected paths changed and no approval is recorded.` }
  }
  if (!record) {
    return {
      status: 'needs-approval',
      record: null,
      removeApproval: true,
      reason: 'The approval label is present, but the guard has no record of what was approved. Add the label again to approve the PR as it is now.',
    }
  }
  const changed = changesSinceApproval(record.changes, currentChanges)
  if (changed.length > 0) {
    return {
      status: 'needs-approval',
      record: null,
      removeApproval: true,
      reason: `The PR's protected changes are no longer what was approved at ${record.sha}, so the approval was revoked: ${changed.join(', ')}.`,
    }
  }
  return {
    status: 'approved',
    record,
    removeApproval: false,
    reason: `Approved at ${record.sha}. The PR's protected changes are exactly what was approved (changes that came in from the base branch don't count).`,
  }
}

/**
 * Escapes text for the comment. File names come from the pull request, so
 * they're attacker-controlled: unescaped, a file named like the approval
 * marker could plant a fake approval record in the guard's own comment.
 */
function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Builds the sticky comment the guard keeps on the PR (or, without markers, the job summary). */
function commentBody({ decision, protectedFiles, headSha, markers = true, foreignPushSeen = false }) {
  const icon = { clean: '✅', approved: '✅', 'needs-approval': '⛔' }[decision.status]
  const title = {
    clean: 'No protected verification files are touched by this PR any more.',
    approved: decision.auto
      ? 'This PR changes protected verification infrastructure. **Passed under the Renovate exception.**'
      : 'This PR changes protected verification infrastructure. **Approved by the owner.**',
    'needs-approval': 'This PR changes protected verification infrastructure. **Owner approval required.**',
  }[decision.status]
  const lines = [...(markers ? [MARKER] : []), `### ${icon} Verification guard`, '', title, '']
  if (protectedFiles.length > 0) {
    lines.push('Protected files changed:', '', ...protectedFiles.map((f) => `- <code>${escapeHtml(f)}</code>`), '')
  }
  lines.push(escapeHtml(decision.reason), '', `Checked commit: <code>${escapeHtml(headSha)}</code>`)
  if (decision.status === 'needs-approval') {
    lines.push(
      '',
      `To approve: review the files above, then add the \`${APPROVED_LABEL}\` label. ` +
        'The approval covers the current commit only; any later change to a protected path revokes it. ' +
        'Agents must never add this label (see CLAUDE.md).',
    )
  }
  if (markers && decision.record) lines.push('', `<!-- verification-guard approved: ${encodeRecord(decision.record)} -->`)
  if (markers && foreignPushSeen) lines.push('', FOREIGN_PUSH_MARKER)
  return lines.join('\n')
}

async function findGuardComment(github, owner, repo, issueNumber) {
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: issueNumber, per_page: 100 })
  // Only trust the guard's own comment: written by the Actions bot, with the marker.
  return comments.find((c) => c.user?.login === 'github-actions[bot]' && (c.body ?? '').startsWith(MARKER)) ?? null
}

async function ensureLabel(github, owner, repo, name, color, description) {
  try {
    await github.rest.issues.getLabel({ owner, repo, name })
  } catch {
    await github.rest.issues.createLabel({ owner, repo, name, color, description })
  }
}

async function run({ github, context, core, patternsFile }) {
  const pr = context.payload.pull_request
  const { owner, repo } = context.repo
  const headSha = pr.head.sha
  const file = patternsFile ?? path.join(process.env.GITHUB_WORKSPACE ?? '.', '.github/verification-guard/protected-paths.txt')
  const patterns = parsePatterns(fs.readFileSync(file, 'utf8'))

  const files = await github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number: pr.number, per_page: 100 })
  const protectedFiles = matchProtected(changedPaths(files), patterns)
  const labels = (pr.labels ?? []).map((l) => l.name)
  const hasApprovedLabel = labels.includes(APPROVED_LABEL)
  const justApproved = context.payload.action === 'labeled' && context.payload.label?.name === APPROVED_LABEL
  const comment = await findGuardComment(github, owner, repo, pr.number)
  const record = recordFrom(comment)
  const currentChanges = files.length >= FILE_LIST_LIMIT ? null : protectedChanges(files, patterns)
  // Renovate exception inputs. A push (or reopen) by anyone but Renovate taints
  // the PR for good; the taint lives in the guard's own comment.
  const isRenovatePr = pr.user?.login === RENOVATE_LOGIN
  const foreignPushNow = ['synchronize', 'reopened'].includes(context.payload.action) && context.actor !== RENOVATE_LOGIN
  const foreignPushSeen = isRenovatePr && (foreignPushNow || (comment?.body ?? '').includes(FOREIGN_PUSH_MARKER))
  const renovate = isRenovatePr
    ? renovateEligibility({
        pr,
        repoFullName: `${owner}/${repo}`,
        commits: await github.paginate(github.rest.pulls.listCommits, { owner, repo, pull_number: pr.number, per_page: 100 }),
        foreignPushSeen,
      })
    : null

  const decision = decide({ protectedFiles, hasApprovedLabel, justApproved, headSha, record, currentChanges, renovate })

  if (protectedFiles.length > 0) {
    await ensureLabel(github, owner, repo, INFRA_LABEL, 'b60205', 'Touches protected verification infrastructure')
    if (!labels.includes(INFRA_LABEL)) {
      await github.rest.issues.addLabels({ owner, repo, issue_number: pr.number, labels: [INFRA_LABEL] })
    }
  } else if (labels.includes(INFRA_LABEL)) {
    await github.rest.issues.removeLabel({ owner, repo, issue_number: pr.number, name: INFRA_LABEL })
  }
  if (decision.removeApproval) {
    await github.rest.issues.removeLabel({ owner, repo, issue_number: pr.number, name: APPROVED_LABEL })
  }

  // Keep one sticky comment; don't create one for a PR that never touched protected paths.
  const body = commentBody({ decision, protectedFiles, headSha, foreignPushSeen })
  if (comment) {
    await github.rest.issues.updateComment({ owner, repo, comment_id: comment.id, body })
  } else if (protectedFiles.length > 0) {
    await github.rest.issues.createComment({ owner, repo, issue_number: pr.number, body })
  }

  await core.summary.addRaw(commentBody({ decision, protectedFiles, headSha, markers: false })).write()
  if (decision.status === 'needs-approval') core.setFailed(decision.reason)
  else core.info(decision.reason)
  return decision
}

module.exports = { renovateEligibility, RENOVATE_LOGIN, RENOVATE_AUTO_PREFIX, FOREIGN_PUSH_MARKER, escapeHtml, parsePatterns, globToRegExp, matchProtected, changedPaths, decide, commentBody, recordFrom, encodeRecord, protectedChanges, changesSinceApproval, run, APPROVED_LABEL, INFRA_LABEL, MARKER }

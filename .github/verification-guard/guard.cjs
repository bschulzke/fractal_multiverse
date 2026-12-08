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
const SHA_MARKER = /<!-- verification-guard approved-sha: ([0-9a-f]{40}) -->/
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
// The compare API returns at most 300 files; past that, the list may be
// incomplete, so the guard can't prove nothing protected changed.
const COMPARE_FILE_LIMIT = 300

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
 * - recordedSha: the commit approved earlier, from the guard's comment
 * - protectedSinceApproval: protected paths changed since recordedSha, or
 *   null when that can't be established (force-push, history rewritten,
 *   or too many files to list)
 */
function decide({ protectedFiles, hasApprovedLabel, justApproved, headSha, recordedSha, protectedSinceApproval, renovate }) {
  if (protectedFiles.length === 0) {
    return { status: 'clean', approvedSha: null, removeApproval: false, reason: 'No protected paths changed.' }
  }
  if (renovate?.eligible) {
    return { status: 'approved', auto: true, approvedSha: null, removeApproval: false, reason: renovate.reason }
  }
  if (justApproved) {
    return { status: 'approved', approvedSha: headSha, removeApproval: false, reason: `Approved at ${headSha}.` }
  }
  if (!hasApprovedLabel) {
    const why = renovate ? `Renovate exception not applied: ${renovate.reason} ` : ''
    return { status: 'needs-approval', approvedSha: null, removeApproval: false, reason: `${why}Protected paths changed and no approval is recorded.` }
  }
  if (!recordedSha) {
    return {
      status: 'needs-approval',
      approvedSha: null,
      removeApproval: true,
      reason: 'The approval label is present, but the guard has no record of which commit was approved. Add the label again to approve the current commit.',
    }
  }
  if (protectedSinceApproval === null) {
    return {
      status: 'needs-approval',
      approvedSha: null,
      removeApproval: true,
      reason: `The approved commit ${recordedSha} is no longer an ancestor of the branch, or the change since it is too large to check, so the approval was revoked.`,
    }
  }
  if (protectedSinceApproval.length > 0) {
    return {
      status: 'needs-approval',
      approvedSha: null,
      removeApproval: true,
      reason: `Protected paths changed after the approved commit ${recordedSha}, so the approval was revoked: ${protectedSinceApproval.join(', ')}.`,
    }
  }
  return { status: 'approved', approvedSha: recordedSha, removeApproval: false, reason: `Approved at ${recordedSha}; no protected paths changed since.` }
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
  if (markers && decision.approvedSha) lines.push('', `<!-- verification-guard approved-sha: ${decision.approvedSha} -->`)
  if (markers && foreignPushSeen) lines.push('', FOREIGN_PUSH_MARKER)
  return lines.join('\n')
}

/** Reads the approved commit recorded in the guard's own comment, if any. */
function recordedShaFrom(comment) {
  const match = comment && SHA_MARKER.exec(comment.body ?? '')
  return match ? match[1] : null
}

async function findGuardComment(github, owner, repo, issueNumber) {
  const comments = await github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: issueNumber, per_page: 100 })
  // Only trust the guard's own comment: written by the Actions bot, with the marker.
  return comments.find((c) => c.user?.login === 'github-actions[bot]' && (c.body ?? '').startsWith(MARKER)) ?? null
}

async function protectedChangesSince({ github, owner, repo, recordedSha, headSha, patterns }) {
  try {
    const { data } = await github.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${recordedSha}...${headSha}` })
    if (data.status !== 'ahead' && data.status !== 'identical') return null
    const files = data.files ?? []
    if (files.length >= COMPARE_FILE_LIMIT) return null
    return matchProtected(changedPaths(files), patterns)
  } catch {
    return null // unknown commit or API failure: fail closed
  }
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
  const recordedSha = recordedShaFrom(comment)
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

  const protectedSinceApproval =
    hasApprovedLabel && recordedSha && !justApproved
      ? await protectedChangesSince({ github, owner, repo, recordedSha, headSha, patterns })
      : []

  const decision = decide({ protectedFiles, hasApprovedLabel, justApproved, headSha, recordedSha, protectedSinceApproval, renovate })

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

module.exports = { renovateEligibility, RENOVATE_LOGIN, RENOVATE_AUTO_PREFIX, FOREIGN_PUSH_MARKER, escapeHtml, parsePatterns, globToRegExp, matchProtected, changedPaths, decide, commentBody, recordedShaFrom, run, APPROVED_LABEL, INFRA_LABEL, MARKER }

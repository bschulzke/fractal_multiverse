// Keeps gh-pages to the pages docs/verification.md (section 4) promises: master/
// plus one pr-<number>/ per OPEN pull request. Called by publish.sh on every
// publish, so a closed PR's page goes even if its removal never ran or a CI run
// that was still going when the PR closed published it again afterwards.
//
//   node tools/evidence/pages.mjs prune <pages-dir> <pr-number|master>
//
// Asks GitHub which PRs are open, deletes every pr-<n>/ folder in <pages-dir>
// whose PR isn't, and prints `open` or `closed` for the target PR (`master` for
// master). Exits non-zero, changing nothing, if the open PRs can't be listed.
// Needs GH_TOKEN (pull-requests: read) and GITHUB_REPOSITORY; GITHUB_API_URL
// defaults to https://api.github.com.
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** Every open PR's number, across all pages of the list. Throws on any API error. */
export async function openPrs({ api = 'https://api.github.com', repo, token, fetchFn = fetch }) {
  const [owner, name, ...rest] = String(repo ?? '').split('/');
  if (rest.length || !/^[\w-]+$/.test(owner) || !/^[\w.-]+$/.test(name ?? '') || /^\.+$/.test(name)) throw new Error(`bad repository: ${repo}`);
  const open = new Set();
  for (let page = 1; ; page++) {
    const res = await fetchFn(`${api}/repos/${repo}/pulls?state=open&per_page=100&page=${page}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
    });
    if (!res.ok) throw new Error(`listing open PRs failed: HTTP ${res.status}`);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error('listing open PRs failed: unexpected response');
    for (const pr of batch) {
      if (!Number.isInteger(pr?.number) || pr.state !== 'open') throw new Error('listing open PRs failed: unexpected PR entry');
      open.add(pr.number);
    }
    if (batch.length < 100) return open;
  }
}

/**
 * Which folders to delete, and whether the target PR is still open.
 * Only pr-<n> folders are ever deleted; master/ and anything else are left alone.
 */
export function plan(folders, open, target) {
  const remove = folders.filter((f) => /^pr-\d+$/.test(f) && !open.has(Number(f.slice(3))));
  const state = target === 'master' ? 'master' : open.has(Number(target)) ? 'open' : 'closed';
  return { remove, state };
}

export async function prune(dir, target, env = process.env, fetchFn = fetch) {
  if (target !== 'master' && !/^\d+$/.test(target ?? '')) throw new Error(`bad PR number: ${target}`);
  const open = await openPrs({ api: env.GITHUB_API_URL || undefined, repo: env.GITHUB_REPOSITORY, token: env.GH_TOKEN, fetchFn });
  const folders = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  const { remove, state } = plan(folders, open, target);
  for (const f of remove) {
    rmSync(join(dir, f), { recursive: true, force: true });
    console.error(`removed ${f}/: its PR isn't open`);
  }
  return state;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, dir, target] = process.argv.slice(2);
  if (cmd !== 'prune' || !dir) {
    console.error('usage: pages.mjs prune <pages-dir> <pr-number|master>');
    process.exit(2);
  }
  try {
    console.log(await prune(dir, target));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

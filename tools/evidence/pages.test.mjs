// Tests for keeping gh-pages to master plus open PRs' pages (pages.mjs, publish.sh).
// Run: node --test tools/evidence/*.test.mjs
// The publish.sh tests run the real script against a local bare repo and a fake
// GitHub API, so nothing here touches GitHub.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { openPrs, plan } from './pages.mjs';

const run = promisify(execFile);
const here = new URL('.', import.meta.url).pathname;

test('only closed PRs\' folders are removed; master and other folders never are', () => {
  const { remove } = plan(['master', 'pr-35', 'pr-37', 'pr-40', 'pr-41', 'assets', 'pr-x'], new Set([41]), '41');
  assert.deepEqual(remove, ['pr-35', 'pr-37', 'pr-40']);
});

test('the target PR is reported open or closed, and master is always master', () => {
  assert.equal(plan([], new Set([41]), '41').state, 'open');
  assert.equal(plan([], new Set([41]), '40').state, 'closed');
  assert.equal(plan([], new Set(), 'master').state, 'master');
});

// A fake GitHub API: `open` is the open PR numbers, `fail` makes every call 500.
const api = { open: [], fail: false, seen: [] };
let server;
let apiUrl;
before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    api.seen.push({ path: url.pathname, query: url.search, auth: req.headers.authorization });
    if (api.fail) return res.writeHead(500).end('{}');
    if (url.pathname !== '/repos/owner/repo/pulls' || url.searchParams.get('state') !== 'open') return res.writeHead(404).end('{}');
    const per = Number(url.searchParams.get('per_page'));
    const page = Number(url.searchParams.get('page'));
    const body = api.open.slice((page - 1) * per, page * per).map((number) => ({ number, state: 'open' }));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('open PRs are read from every page of the list, with the token', async () => {
  api.fail = false;
  api.open = Array.from({ length: 150 }, (_, i) => i + 1);
  api.seen = [];
  const open = await openPrs({ api: apiUrl, repo: 'owner/repo', token: 't0ken' });
  assert.equal(open.size, 150);
  assert.ok(open.has(150));
  assert.deepEqual(api.seen.map((s) => s.query), ['?state=open&per_page=100&page=1', '?state=open&per_page=100&page=2']);
  assert.ok(api.seen.every((s) => s.auth === 'Bearer t0ken'));
});

test('an API error is an error, never an empty list (which would remove every PR\'s page)', async () => {
  api.fail = true;
  try {
    await assert.rejects(openPrs({ api: apiUrl, repo: 'owner/repo', token: 't' }), /HTTP 500/);
  } finally {
    api.fail = false;
  }
  for (const repo of ['../evil', 'owner/..', 'owner', 'a/b/c']) {
    await assert.rejects(openPrs({ api: apiUrl, repo, token: 't' }), /bad repository/);
  }
});

// --- publish.sh end to end, against a local bare repo standing in for GitHub ---

const tmp = mkdtempSync(join(tmpdir(), 'pages-test-'));
const git = (cwd, ...args) => run('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'init.defaultBranch=main', ...args], { cwd });
const page = (dir, label) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), label);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ passed: 1, total: 1, builtAt: 'now', sha: 'abc1234' }));
};

/** A bare repo whose gh-pages holds the given folders. */
async function remoteWith(folders) {
  const remote = mkdtempSync(join(tmp, 'remote-'));
  await git(remote, 'init', '-q', '--bare');
  const seed = mkdtempSync(join(tmp, 'seed-'));
  await git(seed, 'init', '-q');
  await git(seed, 'checkout', '-q', '--orphan', 'gh-pages');
  for (const f of folders) page(join(seed, f), `old ${f}`);
  await git(seed, 'add', '-A');
  await git(seed, 'commit', '-q', '-m', 'seed');
  await git(seed, 'push', '-q', remote, 'gh-pages');
  return remote;
}

async function pagesOn(remote) {
  const { stdout } = await run('git', ['--git-dir', remote, 'ls-tree', '--name-only', 'gh-pages']);
  return stdout.trim().split('\n').filter((n) => !['.nojekyll', 'index.html'].includes(n));
}
const fileOn = async (remote, path) => (await run('git', ['--git-dir', remote, 'show', `gh-pages:${path}`])).stdout;

async function publish(remote, ...args) {
  const out = join(mkdtempSync(join(tmp, 'out-')), 'output');
  writeFileSync(out, '');
  const site = join(tmp, 'site');
  page(site, 'new page');
  try {
    await run('bash', [join(here, 'publish.sh'), ...args, ...(args[0] === 'add' ? [site] : [])], {
      env: { ...process.env, GH_TOKEN: 'test-token', GITHUB_REPOSITORY: 'owner/repo', GITHUB_API_URL: apiUrl, EVIDENCE_PAGES_REMOTE: remote, GITHUB_OUTPUT: out },
    });
    return { ok: true, output: readFileSync(out, 'utf8') };
  } catch (e) {
    return { ok: false, stderr: e.stderr };
  }
}

test('a late CI run for a merged PR does not bring its page back, and leftover closed PRs\' pages go', async () => {
  // As on gh-pages after #40 merged: #35, #37 and #40 are closed, #41 is open.
  api.open = [41];
  const remote = await remoteWith(['master', 'pr-35', 'pr-37', 'pr-40', 'pr-41']);
  const r = await publish(remote, 'add', '40');
  assert.ok(r.ok);
  assert.match(r.output, /published=no/);
  assert.deepEqual(await pagesOn(remote), ['master', 'pr-41']);
  assert.equal(await fileOn(remote, 'master/index.html'), 'old master');
  assert.doesNotMatch(await fileOn(remote, 'index.html'), /PR #(35|37|40)\b/);
});

test('an open PR\'s page is still published, replacing the old one', async () => {
  api.open = [41];
  const remote = await remoteWith(['master', 'pr-41']);
  const r = await publish(remote, 'add', '41');
  assert.ok(r.ok);
  assert.match(r.output, /published=yes/);
  assert.equal(await fileOn(remote, 'pr-41/index.html'), 'new page');
  assert.equal(await fileOn(remote, 'master/index.html'), 'old master');
});

test('master\'s page is published as before, and the same run clears closed PRs\' pages', async () => {
  api.open = [];
  const remote = await remoteWith(['master', 'pr-35', 'pr-40']);
  const r = await publish(remote, 'add', 'master');
  assert.ok(r.ok);
  assert.deepEqual(await pagesOn(remote), ['master']);
  assert.equal(await fileOn(remote, 'master/index.html'), 'new page');
});

test('if open PRs can\'t be listed, a PR\'s page is not published, but master\'s still is', async () => {
  const remote = await remoteWith(['master', 'pr-41']);
  api.fail = true;
  try {
    const pr = await publish(remote, 'add', '41');
    assert.equal(pr.ok, false);
    assert.match(pr.stderr, /isn't published/);
    assert.equal(await fileOn(remote, 'pr-41/index.html'), 'old pr-41');
    const master = await publish(remote, 'add', 'master');
    assert.ok(master.ok);
    assert.equal(await fileOn(remote, 'master/index.html'), 'new page');
    assert.deepEqual(await pagesOn(remote), ['master', 'pr-41']);
  } finally {
    api.fail = false;
  }
});

test('removing a closed PR\'s page still works', async () => {
  api.open = [];
  const remote = await remoteWith(['master', 'pr-42']);
  assert.ok((await publish(remote, 'remove', '42')).ok);
  assert.deepEqual(await pagesOn(remote), ['master']);
});

// The tree page during generation: what a user needs to start it, watch
// nodes and statuses arrive, expand a node in lazy mode, and retry a failed
// node. Page contract (README.md, "Pages"): /trees/{treeId} shows each node in
// its own element with data-node-id (not nested); unless ready, the node shows
// its status as a word ("Pending", "Generating", "Error"); a node in error
// shows its message and a "Retry" button; an expandable node in a lazy tree
// has an "Expand" button; a "Generate" button starts generation, with the
// projected size shown first; a refused start shows the server's message;
// updates arrive without reloading.
import { query } from './support/db.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import { childContent, childrenAnswer, claudeCalls, generatedNodes, settle, userWithKey } from './support/generation.ts';
import { expect, test, type Page } from './support/test.ts';
import { mustCreateTree, NODE_CAP, nodeCountOf, seedFillerTree, seedOf } from './support/trees.ts';

const nodeEl = (page: Page, id: string) => page.locator(`[data-node-id="${id}"]`);

async function openTreePage(page: Page, treeId: string) {
  await page.goto(`/trees/${treeId}`);
  await expect(page.getByRole('button', { name: 'Generate' }), 'the tree page has a "Generate" button').toBeVisible();
}

async function expectSize(page: Page, nodes: number, calls: number) {
  await expect(page.getByText(new RegExp(`\\b${nodes} nodes?\\b`, 'i')).first(), `the page shows "${nodes} nodes" before generating`).toBeVisible();
  await expect(page.getByText(new RegExp(`\\b${calls} Claude calls?\\b`, 'i')).first(), `the page shows "${calls} Claude calls" before generating`).toBeVisible();
}

const titlesOf = (label: string, n: number) => Array.from({ length: n }, (_, i) => childContent(label, i + 1).title);

test('a user sees the size, starts generation from the tree page, and watches nodes and statuses arrive without reloading', { tag: '@ui' }, async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  // Slow enough to see each status: the seed's call takes 3 s, the level-2 calls 2 s.
  await scriptMessages(key, [childrenAnswer(2, 'page.L1', 3_000), childrenAnswer(2, 'page.L2a', 2_000), childrenAnswer(2, 'page.L2b', 2_000)]);
  const tree = await mustCreateTree(s.api, { breadth: 2, depth: 2, title: 'Fixture harbour vote' });
  const page = s.visitor.page;
  await openTreePage(page, tree.id);
  await expectSize(page, 6, 3);
  await page.evaluate(() => ((window as unknown as { __sameDocument: boolean }).__sameDocument = true));

  await page.getByRole('button', { name: 'Generate' }).click();
  const seed = nodeEl(page, seedOf(tree).id);
  await expect(seed, 'the seed shows that its children are on the way').toContainText(/Pending|Generating/);
  for (const title of titlesOf('page.L1', 2)) await expect(page.getByText(title, { exact: true }), `level-1 node ${title} appears`).toBeVisible({ timeout: 20_000 });
  for (const title of [...titlesOf('page.L2a', 2), ...titlesOf('page.L2b', 2)]) {
    await expect(page.getByText(title, { exact: true }), `level-2 node ${title} appears`).toBeVisible({ timeout: 30_000 });
  }
  await settle([tree.id]);
  for (const n of await generatedNodes(tree.id)) {
    await expect(nodeEl(page, n.Id), `node ${n.Title} has its own element`).toContainText(n.Title);
    await expect(nodeEl(page, n.Id), `node ${n.Title} ends ready`).not.toContainText(/Pending|Generating|Error/);
  }
  await expect(seed).not.toContainText(/Pending|Generating|Error/);
  expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument), 'the page was never reloaded').toBe(true);
});

test('in a lazy tree a user expands a node from the tree page and its children appear', { tag: '@ui' }, async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, [childrenAnswer(2, 'lazy.L1'), childrenAnswer(2, 'lazy.L2a'), childrenAnswer(2, 'lazy.L2b'), childrenAnswer(2, 'lazy.L3', 1_500)]);
  const tree = await mustCreateTree(s.api, { breadth: 2, depth: 3, generationMode: 'lazy' });
  const page = s.visitor.page;
  await openTreePage(page, tree.id);
  await expectSize(page, 6, 3);
  await page.getByRole('button', { name: 'Generate' }).click();
  for (const title of [...titlesOf('lazy.L1', 2), ...titlesOf('lazy.L2a', 2), ...titlesOf('lazy.L2b', 2)]) {
    await expect(page.getByText(title, { exact: true })).toBeVisible({ timeout: 30_000 });
  }
  await settle([tree.id]);
  const nodes = await generatedNodes(tree.id);
  for (const n of nodes.filter((x) => x.depth === 1)) {
    await expect(nodeEl(page, n.Id).getByRole('button', { name: 'Expand' }), `${n.Title} already has children: no Expand button`).toHaveCount(0);
  }
  const leaves = nodes.filter((x) => x.depth === 2);
  for (const n of leaves) await expect(nodeEl(page, n.Id).getByRole('button', { name: 'Expand' }), `${n.Title} can be expanded`).toBeVisible();

  const calls = (await claudeCalls(key)).length;
  await nodeEl(page, leaves[0]!.Id).getByRole('button', { name: 'Expand' }).click();
  await expect(nodeEl(page, leaves[0]!.Id), 'the expanded node shows its children are on the way').toContainText(/Pending|Generating/);
  for (const title of titlesOf('lazy.L3', 2)) await expect(page.getByText(title, { exact: true }), `child ${title} appears`).toBeVisible({ timeout: 20_000 });
  await expect(nodeEl(page, leaves[0]!.Id).getByRole('button', { name: 'Expand' }), 'no Expand button once expanded').toHaveCount(0);
  await settle([tree.id]);
  expect((await claudeCalls(key)).length, 'one call for the expansion').toBe(calls + 1);
});

test('a failed node shows a message and a Retry button, and retrying from the page brings its children', { tag: '@ui' }, async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, ['children-missing-field', 'children-missing-field'], childrenAnswer(2, 'retried'));
  const tree = await mustCreateTree(s.api, { breadth: 2, depth: 1 });
  const page = s.visitor.page;
  await openTreePage(page, tree.id);
  await page.getByRole('button', { name: 'Generate' }).click();
  const seed = nodeEl(page, seedOf(tree).id);
  await expect(seed, 'the failed node shows its status').toContainText('Error', { timeout: 30_000 });
  await expect(seed.getByRole('button', { name: 'Retry' }), 'the failed node offers Retry').toBeVisible();
  await expect(page.getByText('RAWMARK'), 'no raw model output on the page').toHaveCount(0);

  await seed.getByRole('button', { name: 'Retry' }).click();
  for (const title of titlesOf('retried', 2)) await expect(page.getByText(title, { exact: true }), `child ${title} appears`).toBeVisible({ timeout: 20_000 });
  await expect(seed).not.toContainText('Error');
  await expect(seed.getByRole('button', { name: 'Retry' })).toHaveCount(0);
});

test('when the key is rejected, the tree page says the API key was rejected', { tag: '@ui' }, async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, ['invalid-key']);
  const tree = await mustCreateTree(s.api, { breadth: 2, depth: 1 });
  const page = s.visitor.page;
  await openTreePage(page, tree.id);
  await page.getByRole('button', { name: 'Generate' }).click();
  const seed = nodeEl(page, seedOf(tree).id);
  await expect(seed).toContainText('Error', { timeout: 30_000 });
  await expect(seed, 'the message names the key').toContainText(/key/i);
  await expect(seed, 'and says it was rejected').toContainText(/reject|invalid|not accepted|not valid/i);
});

test('a start that would go over the quota is refused on the page with both numbers, and nothing is generated', { tag: '@ui' }, async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, [], childrenAnswer(3, 'never'));
  const tree = await mustCreateTree(s.api, { breadth: 3, depth: 2 }); // 12 nodes
  await seedFillerTree(s.id, NODE_CAP - 1 - 5); // room for 5
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP - 5);
  const page = s.visitor.page;
  await openTreePage(page, tree.id);
  await page.getByRole('button', { name: 'Generate' }).click();
  await expect(page.getByText(/\b12\b[^]*\b5\b|\b5\b[^]*\b12\b/).first(), 'a message naming 12 requested and 5 remaining').toBeVisible();
  await page.waitForTimeout(1_500);
  expect(await query(`SELECT 1 FROM generation_jobs WHERE "TreeId" = $1`, [tree.id]), 'no job').toEqual([]);
  expect(await claudeCalls(key), 'no call').toEqual([]);
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP - 5);
});

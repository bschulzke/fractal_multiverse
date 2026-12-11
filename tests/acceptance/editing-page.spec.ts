// The tree page for editing (README.md, "Pages"): each node element of a
// generated or edited node has "Edit", "Pin" (or "Unpin") and "Reroll"
// buttons. "Edit" opens a form with fields labelled "Title", "Summary",
// "Time label" and "Divergence", which shows the regeneration size ("N
// nodes", "C Claude calls", "R removed") before "Save". "Reroll" shows the
// same size before "Confirm". A pinned node shows "Pinned"; a stale node
// shows "Stale" and a "Keep" button. The page shows the result without a reload.
import { scriptMessages } from './support/fake-anthropic.ts';
import { childrenOf, editNodesWithDepth, generatedTree, mustFind, pinDirectly } from './support/editing.ts';
import { childContent, childrenAnswer, claudeCalls, settle, userWithKey } from './support/generation.ts';
import { expect, test, type Page } from './support/test.ts';

const nodeEl = (page: Page, id: string) => page.locator(`[data-node-id="${id}"]`);
const titlesOf = (label: string, n: number) => Array.from({ length: n }, (_, i) => childContent(label, i + 1).title);
const sameDocument = (page: Page) => page.evaluate(() => ((window as unknown as { __sameDocument: boolean }).__sameDocument = true));
const stillSameDocument = (page: Page) => page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument);

async function expectRegenerationSize(page: Page, nodes: number, calls: number, removed: number) {
  await expect(page.getByText(new RegExp(`\\b${nodes} (new )?nodes?\\b(?! removed)`, 'i')).first(), `the page shows "${nodes} nodes"`).toBeVisible();
  await expect(page.getByText(new RegExp(`\\b${calls} Claude calls?\\b`, 'i')).first(), `the page shows "${calls} Claude calls"`).toBeVisible();
  await expect(page.getByText(new RegExp(`\\b${removed} (nodes? )?removed\\b`, 'i')).first(), `the page shows "${removed} removed"`).toBeVisible();
}

test('a user edits a node from the tree page, sees what will be regenerated and removed before saving, and watches the new branch arrive', { tag: '@ui' }, async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'pgedit');
  const a = nodes.find((n) => n.depth === 1)!;
  const oldChildren = childrenOf(nodes, a.Id);
  await scriptMessages(key, [childrenAnswer(2, 'pgedit.new', 3_000)]);
  const page = s.visitor.page;
  await page.goto(`/trees/${tree.id}`);
  await expect(nodeEl(page, a.Id), 'the node is on the page').toContainText(a.Title);
  await sameDocument(page);

  await nodeEl(page, a.Id).getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(page.getByLabel('Title', { exact: true }), 'the form starts with the node’s title').toHaveValue(a.Title);
  await expect(page.getByLabel('Summary', { exact: true })).toHaveValue(a.Summary);
  await expect(page.getByLabel('Time label', { exact: true })).toHaveValue(a.TimeLabel);
  await expect(page.getByLabel('Divergence', { exact: true })).toHaveValue(a.Divergence);
  await expectRegenerationSize(page, 2, 1, 2);

  await page.getByLabel('Title', { exact: true }).fill('The bridge vote is delayed');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(nodeEl(page, a.Id), 'the node shows its new title').toContainText('The bridge vote is delayed');
  for (const old of oldChildren) await expect(nodeEl(page, old.Id), `old child ${old.Title} stays until the new ones are ready`).toContainText(old.Title, { timeout: 1_000 });
  for (const title of titlesOf('pgedit.new', 2)) await expect(page.getByText(title, { exact: true }), `new child ${title} appears`).toBeVisible({ timeout: 20_000 });
  for (const old of oldChildren) await expect(nodeEl(page, old.Id), `old child ${old.Title} is gone from the page`).toHaveCount(0);
  await settle([tree.id]);
  expect(mustFind(await editNodesWithDepth(tree.id), a.Id).Title).toBe('The bridge vote is delayed');
  expect(await stillSameDocument(page), 'the page was never reloaded').toBe(true);
});

test('a user pins and unpins a node from the tree page; a kept node shows "Stale" and "Keep" clears it', { tag: '@ui' }, async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'pgpin');
  const [a, b] = nodes.filter((n) => n.depth === 1);
  const [a1] = childrenOf(nodes, a!.Id);
  const page = s.visitor.page;
  await page.goto(`/trees/${tree.id}`);
  await expect(nodeEl(page, b!.Id)).toContainText(b!.Title);

  // Pin and unpin B.
  await nodeEl(page, b!.Id).getByRole('button', { name: 'Pin', exact: true }).click();
  await expect(nodeEl(page, b!.Id), 'B shows it is pinned').toContainText('Pinned');
  await expect(nodeEl(page, b!.Id).getByRole('button', { name: 'Unpin', exact: true })).toBeVisible();
  expect(mustFind(await editNodesWithDepth(tree.id), b!.Id).Pinned).toBe(true);
  await nodeEl(page, b!.Id).getByRole('button', { name: 'Unpin', exact: true }).click();
  await expect(nodeEl(page, b!.Id).getByRole('button', { name: 'Pin', exact: true })).toBeVisible();
  await expect(nodeEl(page, b!.Id)).not.toContainText('Pinned');
  expect(mustFind(await editNodesWithDepth(tree.id), b!.Id).Pinned).toBe(false);

  // A1 pinned, then A edited: A1 is kept and stale.
  await pinDirectly([a1!.Id]);
  await page.reload();
  await scriptMessages(key, [childrenAnswer(1, 'pgpin.new')]);
  await nodeEl(page, a!.Id).getByRole('button', { name: 'Edit', exact: true }).click();
  await expectRegenerationSize(page, 1, 1, 1);
  await page.getByLabel('Summary', { exact: true }).fill('An edited summary for A.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(nodeEl(page, a1!.Id), 'A1 shows it is stale').toContainText('Stale', { timeout: 20_000 });
  await settle([tree.id]);
  await nodeEl(page, a1!.Id).getByRole('button', { name: 'Keep', exact: true }).click();
  await expect(nodeEl(page, a1!.Id)).not.toContainText('Stale');
  await expect(nodeEl(page, a1!.Id).getByRole('button', { name: 'Keep', exact: true })).toHaveCount(0);
  expect(mustFind(await editNodesWithDepth(tree.id), a1!.Id).Stale).toBe(false);
});

test('a user rerolls a node from the tree page after seeing the size, and new children replace the old ones', { tag: '@ui' }, async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'pgroll');
  const a = nodes.find((n) => n.depth === 1)!;
  const oldChildren = childrenOf(nodes, a.Id);
  await scriptMessages(key, [childrenAnswer(2, 'pgroll.new', 1_500)]);
  const calls = (await claudeCalls(key)).length;
  const page = s.visitor.page;
  await page.goto(`/trees/${tree.id}`);
  await expect(nodeEl(page, a.Id)).toContainText(a.Title);

  await nodeEl(page, a.Id).getByRole('button', { name: 'Reroll', exact: true }).click();
  await expectRegenerationSize(page, 2, 1, 2);
  expect((await claudeCalls(key)).length, 'nothing starts before Confirm').toBe(calls);
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  for (const title of titlesOf('pgroll.new', 2)) await expect(page.getByText(title, { exact: true }), `new child ${title} appears`).toBeVisible({ timeout: 20_000 });
  for (const old of oldChildren) await expect(nodeEl(page, old.Id)).toHaveCount(0);
  await expect(nodeEl(page, a.Id), 'A keeps its title').toContainText(a.Title);
  await settle([tree.id]);

  // Leaves at the tree's depth have no Reroll button; the seed has no Pin button.
  const leaf = (await editNodesWithDepth(tree.id)).find((n) => n.depth === 2)!;
  await expect(nodeEl(page, leaf.Id).getByRole('button', { name: 'Reroll', exact: true }), 'no Reroll at the tree’s depth').toHaveCount(0);
  const seed = nodes.find((n) => n.depth === 0)!;
  await expect(nodeEl(page, seed.Id).getByRole('button', { name: 'Pin', exact: true }), 'the seed cannot be pinned').toHaveCount(0);
});

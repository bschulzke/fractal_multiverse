// The new-tree page and its size preview (SPEC.md, "Features" and
// "Generation > Size"). Before anything is generated, the page shows the
// projected node count and Claude call count: b + … + b^d nodes and
// 1 + … + b^(d−1) calls for a full tree. Breadth 3, depth 4: 120 nodes, 40 calls.
//
// Page contract: /trees/new has fields labelled "Title", "Seed", "Breadth",
// "Depth", "Tone" and "Time step (years)", selects labelled "Time mode"
// (Fixed, Adaptive), "Generation mode" (Full, Lazy) and "Model" (Haiku,
// Sonnet, Opus), the preview as text such as "120 nodes" and "40 Claude
// calls", and a "Create tree" button. Creating a tree opens /trees/{id}.
import { requestsWithKey } from './support/fake-anthropic.ts';
import { newValidKey } from './support/fake-anthropic.ts';
import { query } from './support/db.ts';
import { signIn } from './support/session.ts';
import { expect, test, type Page } from './support/test.ts';
import { nodesOfTree, treesOf } from './support/trees.ts';

/** b + b² + … + b^d nodes and 1 + b + … + b^(d−1) calls (SPEC.md, "Generation > Size"). */
function fullSize(b: number, d: number) {
  let nodes = 0;
  let calls = 0;
  for (let level = 1; level <= d; level++) {
    nodes += b ** level;
    calls += b ** (level - 1);
  }
  return { nodes, calls };
}

/** Proposed (SPEC.md is silent): lazy mode previews its first step, the first two levels. */
function lazySize(b: number, d: number) {
  return fullSize(b, Math.min(d, 2));
}

/** Opens /trees/new and checks every control in the page contract is there, so a missing one fails fast and by name. */
async function openNewTreePage(page: Page) {
  await page.goto('/trees/new');
  for (const label of ['Title', 'Seed', 'Breadth', 'Depth', 'Tone', 'Time step (years)', 'Time mode', 'Generation mode', 'Model']) {
    await expect(page.getByLabel(label).first(), `the new-tree page has a control labelled "${label}"`).toBeVisible();
  }
  await expect(page.getByRole('button', { name: 'Create tree' }), 'the new-tree page has a "Create tree" button').toBeVisible();
}

async function setSize(page: Page, breadth: number, depth: number) {
  await page.getByLabel('Breadth').fill(String(breadth));
  await page.getByLabel('Depth').fill(String(depth));
}

async function expectPreview(page: Page, nodes: number, calls: number, what: string) {
  const fmt = (n: number) => `(${n}|${n.toLocaleString('en-US')})`;
  await expect(page.getByText(new RegExp(`\\b${fmt(nodes)} nodes?\\b`, 'i')).first(), `${what}: "${nodes} nodes"`).toBeVisible();
  await expect(page.getByText(new RegExp(`\\b${fmt(calls)} Claude calls?\\b`, 'i')).first(), `${what}: "${calls} Claude calls"`).toBeVisible();
}

test('before anything is generated, the new-tree page shows the projected node and Claude call counts (3 × 4: 120 nodes, 40 calls)', { tag: '@ui' }, async ({
  browser,
}) => {
  const s = await signIn(browser);
  const key = await newValidKey();
  expect((await s.api.putKey(s.id, key)).status, 'registering a key').toBe(200);
  const { page } = s.visitor;
  await openNewTreePage(page);

  await page.getByLabel('Generation mode').selectOption({ label: 'Full' });
  await setSize(page, 3, 4);
  expect(fullSize(3, 4)).toEqual({ nodes: 120, calls: 40 });
  await expectPreview(page, 120, 40, 'breadth 3, depth 4, full');

  for (const [b, d] of [
    [2, 3],
    [5, 5],
    [1, 1],
  ] as const) {
    await setSize(page, b, d);
    const { nodes, calls } = fullSize(b, d);
    await expectPreview(page, nodes, calls, `breadth ${b}, depth ${d}, full`);
  }

  await page.getByLabel('Generation mode').selectOption({ label: 'Lazy' });
  await setSize(page, 3, 4);
  const lazy = lazySize(3, 4);
  await expectPreview(page, lazy.nodes, lazy.calls, 'breadth 3, depth 4, lazy (its first two levels)');

  // Showing the preview generated nothing and created nothing.
  expect(await treesOf(s.id), 'no tree is created by the preview').toEqual([]);
  expect(await query(`SELECT 1 FROM generation_jobs j JOIN trees t ON t."Id" = j."TreeId" WHERE t."UserId" = $1`, [s.id])).toEqual([]);
  const calls = (await requestsWithKey(key)).filter((r) => !(r.method === 'GET' && r.path === '/v1/models'));
  expect(calls, 'no Claude calls').toEqual([]);
});

test('a tree created from the new-tree page opens with its seed, and is stored with the chosen settings', { tag: '@ui' }, async ({ browser }) => {
  const s = await signIn(browser);
  expect((await s.api.putKey(s.id, await newValidKey())).status, 'registering a key').toBe(200);
  const { page } = s.visitor;
  await openNewTreePage(page);

  await page.getByLabel('Title').fill('Fixture bridge vote');
  await page.getByLabel('Seed').fill('A synthetic seed event: the fixture town council votes on a new bridge.');
  await page.getByLabel('Time mode').selectOption({ label: 'Fixed' });
  await page.getByLabel('Time step (years)').fill('2');
  await page.getByLabel('Generation mode').selectOption({ label: 'Lazy' });
  await page.getByLabel('Model').selectOption({ label: 'Haiku' });
  await setSize(page, 2, 3);
  await page.getByRole('button', { name: 'Create tree' }).click();

  await page.waitForURL(/\/trees\/[0-9a-f-]{36}$/i, { timeout: 15_000 });
  const treeId = page.url().split('/').pop()!;
  await expect(page.getByText('A synthetic seed event: the fixture town council votes on a new bridge.').first()).toBeVisible();

  const [tree] = await treesOf(s.id);
  expect(tree, 'the tree is stored').toBeDefined();
  expect(tree).toMatchObject({ Id: treeId, Title: 'Fixture bridge vote', Breadth: 2, Depth: 3, TimeMode: 'Fixed', GenerationMode: 'Lazy', Model: 'Haiku' });
  expect(Number(tree!.TimeStep)).toBe(2);
  expect(await nodesOfTree(treeId), 'only the seed node').toHaveLength(1);
});

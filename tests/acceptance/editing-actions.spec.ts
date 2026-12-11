// Pinning, resolving a stale node, and rerolling (SPEC.md, "Editing and
// regeneration"): pin and unpin change only the pin; Keep clears a stale
// node's flag; editing a stale node clears it too; a reroll regenerates below
// a node without changing the node itself. The contract is in
// support/editing.ts and README.md, "Editing and regeneration".
import { describe, type ApiResult } from './support/api.ts';
import { accountSnapshot } from './support/db.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  apiShowsOldTreeProblems,
  beforeRegeneration,
  childrenOf,
  editAcceptedProblems,
  editNode,
  editNodesWithDepth,
  generatedTree,
  keepNode,
  mustFind,
  nodesFromApi,
  pinDirectly,
  pinNode,
  regenerationProblems,
  regenerationSizeOf,
  rerollNode,
  sizeOf,
  sizeProblems,
  unpinNode,
  type EditNodeDto,
} from './support/editing.ts';
import { childrenAnswer, claudeCalls, jobsOfTree, nodeContentSnapshot, settle, startGeneration, userWithKey, waitFor } from './support/generation.ts';
import { expect, test } from './support/test.ts';
import { addChild, invariantProblems, mustCreateTree, PROPOSED } from './support/trees.ts';

function expectStatus(res: ApiResult, status: number, what: string) {
  expect(res.status, `${what}: got ${describe(res)}`).toBe(status);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nodeOf = (res: ApiResult) => res.json as EditNodeDto;

// -------------------------------------------------------------------- pin

test('pinning and unpinning a generated or edited node changes only its pin, repeats harmlessly, and needs no key; custom nodes and the seed cannot be pinned', async ({ browser }) => {
  test.setTimeout(90_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'pin');
  const seed = nodes.find((n) => n.depth === 0)!;
  const a = nodes.find((n) => n.depth === 1)!;
  const leaf = nodes.find((n) => n.depth === 2)!;
  const calls = (await claudeCalls(key)).length;
  const jobs = (await jobsOfTree(tree.id)).length;

  const pinned = await pinNode(s.api, tree.id, a.Id);
  expectStatus(pinned, 200, 'pinning A');
  expect({ id: nodeOf(pinned).id, pinned: nodeOf(pinned).pinned, version: nodeOf(pinned).version, origin: nodeOf(pinned).origin }, 'the answer is A, pinned, with its version and origin as before').toEqual({ id: a.Id, pinned: true, version: 1, origin: 'generated' });
  expectStatus(await pinNode(s.api, tree.id, a.Id), 200, 'pinning A again');
  let row = mustFind(await editNodesWithDepth(tree.id), a.Id);
  expect({ Pinned: row.Pinned, Version: Number(row.Version), Title: row.Title, Status: row.Status }).toEqual({ Pinned: true, Version: 1, Title: a.Title, Status: 'Ready' });
  expect((await nodesFromApi(s.api, tree.id)).find((n) => n.id === a.Id)!.pinned, 'GET /api/trees/{id} shows the pin').toBe(true);

  const unpinned = await unpinNode(s.api, tree.id, a.Id);
  expectStatus(unpinned, 200, 'unpinning A');
  expect(nodeOf(unpinned).pinned).toBe(false);
  expectStatus(await unpinNode(s.api, tree.id, a.Id), 200, 'unpinning A again');
  row = mustFind(await editNodesWithDepth(tree.id), a.Id);
  expect({ Pinned: row.Pinned, Version: Number(row.Version) }).toEqual({ Pinned: false, Version: 1 });

  // An edited node can be pinned.
  expect(editAcceptedProblems(await editNode(s.api, tree.id, leaf.Id, { version: 1, title: 'Edited leaf' }), { projectedNodes: 0, projectedCalls: 0, removedNodes: 0 }, 'editing a leaf')).toEqual([]);
  const pinnedEdited = await pinNode(s.api, tree.id, leaf.Id);
  expectStatus(pinnedEdited, 200, 'pinning an edited node');
  expect({ pinned: nodeOf(pinnedEdited).pinned, origin: nodeOf(pinnedEdited).origin, version: nodeOf(pinnedEdited).version }).toEqual({ pinned: true, origin: 'edited', version: 2 });

  // Custom nodes are always kept, so pinning means nothing for them; the seed is never regenerated.
  const custom = await addChild(s.api, tree.id, seed.Id, { title: 'A custom branch' });
  expectStatus(custom, 201, 'adding a custom node');
  const before = await nodeContentSnapshot(tree.id);
  expectStatus(await pinNode(s.api, tree.id, (custom.json as { id: string }).id), 400, 'pinning a custom node');
  expectStatus(await pinNode(s.api, tree.id, seed.Id), 400, 'pinning the seed');
  expectStatus(await unpinNode(s.api, tree.id, seed.Id), 400, 'unpinning the seed');
  expect(await nodeContentSnapshot(tree.id), 'refused pins change nothing').toBe(before);

  // Without a key, pins still work: they generate nothing.
  expectStatus(await s.api.deleteKey(s.id), 204, 'deleting the key');
  expectStatus(await pinNode(s.api, tree.id, a.Id), 200, 'pinning without a key');
  expectStatus(await unpinNode(s.api, tree.id, a.Id), 200, 'unpinning without a key');
  await sleep(1_000);
  expect((await claudeCalls(key)).length, 'pins make no Claude call').toBe(calls);
  expect((await jobsOfTree(tree.id)).length, 'and no job').toBe(jobs);
});

// ------------------------------------------------------------------ stale

test('Keep clears a stale node’s flag and changes nothing else; editing a stale node clears it too; Keep on a node that isn’t stale is refused', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'stale');
  const [a, b] = nodes.filter((n) => n.depth === 1);
  const [a1] = childrenOf(nodes, a!.Id);
  const [b1] = childrenOf(nodes, b!.Id);
  await pinDirectly([a1!.Id, b1!.Id]);

  // Editing A keeps A1 (pinned) and marks it stale; A gets one new child. Same for B and B1.
  await scriptMessages(key, [], childrenAnswer(1, 'stale.refill'));
  const oneEach = { projectedNodes: 1, projectedCalls: 1, removedNodes: 1 };
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a!.Id, { version: 1, title: 'Edited A' }), oneEach, 'editing A')).toEqual([]);
  expect(editAcceptedProblems(await editNode(s.api, tree.id, b!.Id, { version: 1, title: 'Edited B' }), oneEach, 'editing B')).toEqual([]);
  await settle([tree.id]);
  let rows = await editNodesWithDepth(tree.id);
  expect(rows.filter((n) => n.Stale).map((n) => n.Id).sort(), 'A1 and B1 are stale').toEqual([a1!.Id, b1!.Id].sort());

  // Keep: the flag goes, nothing else changes.
  const content = await nodeContentSnapshot(tree.id);
  const kept = await keepNode(s.api, tree.id, a1!.Id);
  expectStatus(kept, 200, 'Keep on stale A1');
  expect({ id: nodeOf(kept).id, stale: nodeOf(kept).stale, pinned: nodeOf(kept).pinned, version: nodeOf(kept).version }).toEqual({ id: a1!.Id, stale: false, pinned: true, version: 1 });
  rows = await editNodesWithDepth(tree.id);
  expect(mustFind(rows, a1!.Id).Stale).toBe(false);
  expect(mustFind(rows, b1!.Id).Stale, 'B1 is still stale').toBe(true);
  expect(await nodeContentSnapshot(tree.id), 'Keep changes no content, version or pin').toBe(content);
  expectStatus(await keepNode(s.api, tree.id, a1!.Id), 409, 'Keep on A1 again');
  expectStatus(await keepNode(s.api, tree.id, a!.Id), 409, 'Keep on A, which was never stale');

  // Editing a stale node resolves it as well.
  const res = await editNode(s.api, tree.id, b1!.Id, { version: 1, title: 'Edited B1' });
  expect(editAcceptedProblems(res, { projectedNodes: 0, projectedCalls: 0, removedNodes: 0 }, 'editing stale B1 (a leaf)')).toEqual([]);
  expect((res.json as { node: EditNodeDto }).node.stale, 'the answer shows B1 no longer stale').toBe(false);
  rows = await editNodesWithDepth(tree.id);
  expect({ Stale: mustFind(rows, b1!.Id).Stale, Origin: mustFind(rows, b1!.Id).Origin }).toEqual({ Stale: false, Origin: 'Edited' });
  expect((await nodesFromApi(s.api, tree.id)).filter((n) => n.stale).length, 'no node is stale').toBe(0);
  expect(await invariantProblems(s.id)).toEqual([]);
});

test('Keep works without a key', async ({ browser }) => {
  test.setTimeout(90_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'keepnokey');
  const a = nodes.find((n) => n.depth === 1)!;
  const [a1] = childrenOf(nodes, a.Id);
  await pinDirectly([a1!.Id]);
  await scriptMessages(key, [], childrenAnswer(1, 'keepnokey.refill'));
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a.Id, { version: 1, title: 'Edited A' }), { projectedNodes: 1, projectedCalls: 1, removedNodes: 1 }, 'editing A')).toEqual([]);
  await settle([tree.id]);
  expectStatus(await s.api.deleteKey(s.id), 204, 'deleting the key');
  expectStatus(await keepNode(s.api, tree.id, a1!.Id), 200, 'Keep without a key');
  expect(mustFind(await editNodesWithDepth(tree.id), a1!.Id).Stale).toBe(false);
});

// ----------------------------------------------------------------- reroll

test('a reroll regenerates below a node like an edit, but leaves the node itself as it was and marks nothing stale', async ({ browser }) => {
  test.setTimeout(150_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 3 }, 'reroll');
  const a = nodes.find((n) => n.depth === 1)!;
  const [a1] = childrenOf(nodes, a.Id);
  const [a1a] = childrenOf(nodes, a1!.Id);
  await pinDirectly([a1!.Id, a1a!.Id]);

  // Kept: A1 and A1a. Removed: A1b, A2 and A2's two children. A and A1 each get one new child;
  // A's new child is at depth 2 and gets two.
  const before = await beforeRegeneration(tree.id, a.Id);
  const size = { projectedNodes: 4, projectedCalls: 3, removedNodes: 4 };
  expect(sizeOf(before.plan), 'the reference model agrees with the numbers written here').toEqual(size);
  expect(sizeProblems(await regenerationSizeOf(s.api, tree.id, a.Id), 200, size, 'the preview')).toEqual([]);

  await scriptMessages(key, [childrenAnswer(1, 'rr.w1a', 1_500), childrenAnswer(1, 'rr.w1b', 1_500)], childrenAnswer(2, 'rr.w2'));
  const calls = (await claudeCalls(key)).length;
  const res = await rerollNode(s.api, tree.id, a.Id);
  expect(sizeProblems(res, 202, size, 'rerolling A'), 'POST …/reroll answers 202 with the size').toEqual([]);
  await waitFor(() => claudeCalls(key), (c) => c.length >= calls + 2, 'the first wave of calls');
  expect(await apiShowsOldTreeProblems(s.api, tree.id, a.Id, before), 'nothing below A changes while the reroll is under way').toEqual([]);
  await settle([tree.id]);

  expect(await regenerationProblems(tree.id, a.Id, before, 'reroll')).toEqual([]);
  const row = mustFind(await editNodesWithDepth(tree.id), a.Id);
  expect({ Title: row.Title, Summary: row.Summary, Origin: row.Origin, Version: Number(row.Version), Status: row.Status, Stale: row.Stale }, 'A itself is unchanged').toEqual({
    Title: a.Title,
    Summary: a.Summary,
    Origin: 'Generated',
    Version: 1,
    Status: 'Ready',
    Stale: false,
  });
  expect((await editNodesWithDepth(tree.id)).filter((n) => n.Stale).length, 'nothing is stale after a reroll').toBe(0);
  expect((await claudeCalls(key)).length - calls).toBe(size.projectedCalls);
  expect(await invariantProblems(s.id)).toEqual([]);
});

test('a reroll is refused for a node at the tree’s depth (400), a node with no generated children to replace (409), a node whose children are being generated (409), and without a key', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);

  // At the tree's depth.
  const full = await generatedTree(s, key, { breadth: 2, depth: 1 }, 'rrdepth');
  const leaf = full.nodes.find((n) => n.depth === 1)!;
  // In a lazy tree, a node that was never expanded.
  const lazy = await generatedTree(s, key, { breadth: 2, depth: 3, generationMode: 'lazy' }, 'rrlazy');
  const unexpanded = lazy.nodes.find((n) => n.depth === 2)!;
  const calls = (await claudeCalls(key)).length;
  const account = await accountSnapshot(s.id);
  expectStatus(await rerollNode(s.api, full.tree.id, leaf.Id), 400, 'rerolling a node at the tree’s depth');
  expectStatus(await rerollNode(s.api, lazy.tree.id, unexpanded.Id), 409, 'rerolling a node with no generated children');
  await sleep(1_000);
  expect(await accountSnapshot(s.id), 'refused rerolls change nothing').toBe(account);
  expect((await claudeCalls(key)).length).toBe(calls);

  // While the seed's children are being generated.
  await scriptMessages(key, [childrenAnswer(2, 'rrbusy', 3_000)]);
  const busy = await mustCreateTree(s.api, { breadth: 2, depth: 1 });
  expectStatus(await startGeneration(s.api, busy.id), 202, 'starting generation');
  await waitFor(() => claudeCalls(key), (c) => c.length > calls, 'the seed’s call in flight');
  const seedId = (await editNodesWithDepth(busy.id))[0]!.Id;
  expectStatus(await rerollNode(s.api, busy.id, seedId), 409, 'rerolling the seed while its children are being generated');
  await settle([busy.id]);
  expect((await editNodesWithDepth(busy.id)).length, 'generation finished as it would have').toBe(3);

  // Without a key.
  expectStatus(await s.api.deleteKey(s.id), 204, 'deleting the key');
  const seed = full.nodes.find((n) => n.depth === 0)!;
  expectStatus(await rerollNode(s.api, full.tree.id, seed.Id), PROPOSED.notActivatedStatus, 'rerolling without a key');
  expect(childrenOf(await editNodesWithDepth(full.tree.id), seed.Id).length, 'nothing was removed').toBe(2);
});

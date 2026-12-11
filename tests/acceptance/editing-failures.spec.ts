// When the regeneration after an edit or reroll fails (README.md, "Editing and
// regeneration"; docs/verification.md, section 6, invariant 3, and section 7,
// "Partial regeneration failure"): the node keeps the edit and shows a generic
// error with Retry, and everything below it is exactly as it was before the
// edit: nothing removed, nothing new, no stale flag set. Retry runs the same
// regeneration again, and only its success changes the tree below the node.
import { describe, type ApiResult } from './support/api.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  beforeRegeneration,
  childrenOf,
  editAcceptedProblems,
  editNode,
  editNodesWithDepth,
  generatedTree,
  mustFind,
  nodesFromApi,
  pinDirectly,
  regenerationProblems,
  rerollNode,
  sizeOf,
  unchangedBelowProblems,
} from './support/editing.ts';
import { acceptedProblems, childrenAnswer, claudeCalls, genericMessageProblems, retryNode, settle, userWithKey } from './support/generation.ts';
import { expect, test } from './support/test.ts';
import { invariantProblems, nodeCountOf, nodeRowsOf } from './support/trees.ts';

function expectStatus(res: ApiResult, status: number, what: string) {
  expect(res.status, `${what}: got ${describe(res)}`).toBe(status);
}

test('when the regeneration after an edit fails twice, the node keeps the edit and shows a generic error, everything below it is exactly as it was, and Retry then replaces it', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'fail');
  const a = nodes.find((n) => n.depth === 1)!;
  const [a1, a2] = childrenOf(nodes, a.Id);
  await pinDirectly([a1!.Id]);

  // Editing A would keep A1 and replace A2; A's one call fails, and its automatic retry fails too.
  await scriptMessages(key, ['server-error', 'server-error'], childrenAnswer(1, 'fail.retried'));
  const before = await beforeRegeneration(tree.id, a.Id);
  const size = { projectedNodes: 1, projectedCalls: 1, removedNodes: 1 };
  expect(sizeOf(before.plan)).toEqual(size);
  const calls = (await claudeCalls(key)).length;
  const count = await nodeCountOf(s.id);
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a.Id, { version: 1, title: 'Edited A' }), size, 'editing A')).toEqual([]);
  await settle([tree.id]);
  expect((await claudeCalls(key)).length - calls, 'the call and its one retry').toBe(2);

  const rows = await editNodesWithDepth(tree.id);
  const failed = mustFind(rows, a.Id);
  expect({ Status: failed.Status, Title: failed.Title, Origin: failed.Origin, Version: Number(failed.Version) }, 'A keeps the edit and shows the error').toEqual({ Status: 'Error', Title: 'Edited A', Origin: 'Edited', Version: 2 });
  expect(await unchangedBelowProblems(tree.id, a.Id, before), 'A1 and A2 are still there, as they were; A1 is not stale').toEqual([]);
  const dto = (await nodesFromApi(s.api, tree.id)).find((n) => n.id === a.Id)!;
  expect(dto.status).toBe('error');
  expect(genericMessageProblems(dto.error, "A's message")).toEqual([]);
  expect(await nodeCountOf(s.id), 'NodeCount is as it was').toBe(count);
  expect(await nodeCountOf(s.id), 'NodeCount matches the rows').toBe(await nodeRowsOf(s.id));
  expect(await invariantProblems(s.id)).toEqual([]);

  // Retry runs the edit's regeneration again: the same plan, and this time it replaces A2 and marks A1 stale.
  const again = await beforeRegeneration(tree.id, a.Id);
  expect(sizeOf(again.plan), 'the plan is the same as before the edit').toEqual(size);
  expect(acceptedProblems(await retryNode(s.api, tree.id, a.Id), size, 'retrying A')).toEqual([]);
  await settle([tree.id]);
  expect(await regenerationProblems(tree.id, a.Id, again, 'edit'), "Retry finishes the edit's regeneration").toEqual([]);
  const after = await editNodesWithDepth(tree.id);
  expect(mustFind(after, a.Id).Status).toBe('Ready');
  expect(after.some((n) => n.Id === a2!.Id), 'A2 is removed once the regeneration succeeds').toBe(false);
  expect(childrenOf(after, a.Id).filter((n) => n.Id !== a1!.Id).every((n) => n.Title.includes('[fail.retried.')), 'the new child is from the retry').toBe(true);
  expect(mustFind(after, a1!.Id).Stale, 'A1 is stale now that the edit took effect').toBe(true);
  expect(await invariantProblems(s.id)).toEqual([]);
});

test('when a later call of a regeneration fails, nothing from its earlier calls is kept, and the old subtree is exactly as it was', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 3 }, 'failk');
  const a = nodes.find((n) => n.depth === 1)!;
  const before = await beforeRegeneration(tree.id, a.Id);
  const size = { projectedNodes: 6, projectedCalls: 3, removedNodes: 6 };
  expect(sizeOf(before.plan)).toEqual(size);
  const count = await nodeCountOf(s.id);

  // A's new children arrive (call 1); of the two calls for their children, one succeeds and the other fails,
  // and so does its automatic retry.
  await scriptMessages(key, [childrenAnswer(2, 'failk.new'), childrenAnswer(2, 'failk.new'), 'server-error', 'server-error'], childrenAnswer(2, 'failk.retried'));
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a.Id, { version: 1, title: 'Edited A' }), size, 'editing A')).toEqual([]);
  await settle([tree.id]);

  const rows = await editNodesWithDepth(tree.id);
  expect({ Status: mustFind(rows, a.Id).Status, Title: mustFind(rows, a.Id).Title }, 'A keeps the edit and shows the error').toEqual({ Status: 'Error', Title: 'Edited A' });
  expect(await unchangedBelowProblems(tree.id, a.Id, before), "A's old six descendants are there as they were").toEqual([]);
  expect(rows.some((n) => n.Title.includes('[failk.new.')), 'no node from the calls that succeeded is stored').toBe(false);
  expect(await nodeCountOf(s.id), 'NodeCount is as it was').toBe(count);
  expect(await invariantProblems(s.id)).toEqual([]);
  const dto = (await nodesFromApi(s.api, tree.id)).find((n) => n.id === a.Id)!;
  expect(genericMessageProblems(dto.error, "A's message")).toEqual([]);

  // Retry regenerates the whole subtree again.
  const again = await beforeRegeneration(tree.id, a.Id);
  expect(acceptedProblems(await retryNode(s.api, tree.id, a.Id), size, 'retrying A')).toEqual([]);
  await settle([tree.id]);
  expect(await regenerationProblems(tree.id, a.Id, again, 'edit')).toEqual([]);
  expect((await editNodesWithDepth(tree.id)).length, 'the whole tree again').toBe(15);
  expect(await invariantProblems(s.id)).toEqual([]);
});

test('when the regeneration after a reroll fails, the node shows the error and everything below it is exactly as it was', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'failroll');
  const a = nodes.find((n) => n.depth === 1)!;
  const before = await beforeRegeneration(tree.id, a.Id);
  await scriptMessages(key, ['children-missing-field', 'children-missing-field'], childrenAnswer(2, 'failroll.retried'));
  expectStatus(await rerollNode(s.api, tree.id, a.Id), 202, 'rerolling A');
  await settle([tree.id]);

  const rows = await editNodesWithDepth(tree.id);
  const after = mustFind(rows, a.Id);
  expect({ Status: after.Status, Title: after.Title, Version: Number(after.Version), Origin: after.Origin }, 'A shows the error and is otherwise as it was').toEqual({ Status: 'Error', Title: a.Title, Version: 1, Origin: 'Generated' });
  expect(await unchangedBelowProblems(tree.id, a.Id, before)).toEqual([]);
  expect(rows.some((n) => n.Title.includes('RAWMARK')), 'nothing from the malformed answer is stored').toBe(false);

  const again = await beforeRegeneration(tree.id, a.Id);
  expectStatus(await retryNode(s.api, tree.id, a.Id), 202, 'retrying A');
  await settle([tree.id]);
  expect(await regenerationProblems(tree.id, a.Id, again, 'reroll'), "Retry finishes the reroll's regeneration, and marks nothing stale").toEqual([]);
  expect(await invariantProblems(s.id)).toEqual([]);
});

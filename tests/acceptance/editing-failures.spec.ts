// When the regeneration after an edit fails (SPEC.md, "Editing and
// regeneration"; README.md, "Editing and regeneration"): the edit and its
// removals are already saved, so the failed node shows a generic error and
// offers Retry, the kept nodes stay, and Retry fills in only what is missing.
//
// docs/verification.md, section 6, invariant 3 says a failed regeneration
// leaves the previous subtree exactly as it was. SPEC.md says the removal
// happens when the edit is saved. These tests follow SPEC.md; the PR asks the
// owner to choose.
import { describe, type ApiResult } from './support/api.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import { childrenOf, editAcceptedProblems, editNode, editNodesWithDepth, generatedTree, mustFind, nodesFromApi, pinDirectly } from './support/editing.ts';
import { acceptedProblems, childrenAnswer, claudeCalls, genericMessageProblems, retryNode, settle, userWithKey } from './support/generation.ts';
import { expect, test } from './support/test.ts';
import { invariantProblems, nodeCountOf, nodeRowsOf } from './support/trees.ts';

function expectStatus(res: ApiResult, status: number, what: string) {
  expect(res.status, `${what}: got ${describe(res)}`).toBe(status);
}

test('when the regeneration after an edit fails twice, the node shows a generic error, its kept children stay (still stale), and Retry fills in only what is missing', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'fail');
  const a = nodes.find((n) => n.depth === 1)!;
  const [a1, a2] = childrenOf(nodes, a.Id);
  await pinDirectly([a1!.Id]);

  // Editing A keeps A1 and removes A2; A's one call fails, and its automatic retry fails too.
  await scriptMessages(key, ['server-error', 'server-error'], childrenAnswer(1, 'fail.retried'));
  const calls = (await claudeCalls(key)).length;
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a.Id, { version: 1, title: 'Edited A' }), { projectedNodes: 1, projectedCalls: 1, removedNodes: 1 }, 'editing A')).toEqual([]);
  await settle([tree.id]);
  expect((await claudeCalls(key)).length - calls, 'the call and its one retry').toBe(2);

  let rows = await editNodesWithDepth(tree.id);
  const failed = mustFind(rows, a.Id);
  expect({ Status: failed.Status, Title: failed.Title, Origin: failed.Origin, Version: Number(failed.Version) }, 'A keeps the edit and shows the error').toEqual({ Status: 'Error', Title: 'Edited A', Origin: 'Edited', Version: 2 });
  expect(rows.some((n) => n.Id === a2!.Id), 'A2 was removed when the edit was saved').toBe(false);
  expect({ there: rows.some((n) => n.Id === a1!.Id), stale: mustFind(rows, a1!.Id).Stale }, 'A1 is kept, and stale').toEqual({ there: true, stale: true });
  expect(childrenOf(rows, a.Id).length, 'A has only A1').toBe(1);
  const dto = (await nodesFromApi(s.api, tree.id)).find((n) => n.id === a.Id)!;
  expect(dto.status).toBe('error');
  expect(genericMessageProblems(dto.error, "A's message")).toEqual([]);
  expect(await nodeCountOf(s.id), 'NodeCount matches the rows').toBe(await nodeRowsOf(s.id));

  // Retry asks only for the one missing child.
  expect(acceptedProblems(await retryNode(s.api, tree.id, a.Id), { projectedNodes: 1, projectedCalls: 1 }, 'retrying A')).toEqual([]);
  await settle([tree.id]);
  rows = await editNodesWithDepth(tree.id);
  expect(mustFind(rows, a.Id).Status).toBe('Ready');
  const kids = childrenOf(rows, a.Id);
  expect(kids.length, 'A has its breadth again').toBe(2);
  expect(kids.filter((n) => n.Id !== a1!.Id).every((n) => n.Title.includes('[fail.retried.')), 'the new child is from the retry').toBe(true);
  expect(mustFind(rows, a1!.Id).Stale, 'A1 is still stale until the user resolves it').toBe(true);
  expect(await invariantProblems(s.id)).toEqual([]);
});

test('when an edit removes everything below a node and the regeneration fails, Retry regenerates the whole subtree', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 3 }, 'failall');
  const a = nodes.find((n) => n.depth === 1)!;
  await scriptMessages(key, ['children-missing-field', 'children-missing-field'], childrenAnswer(2, 'failall.retried'));
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a.Id, { version: 1, title: 'Edited A' }), { projectedNodes: 6, projectedCalls: 3, removedNodes: 6 }, 'editing A')).toEqual([]);
  await settle([tree.id]);
  let rows = await editNodesWithDepth(tree.id);
  expect({ status: mustFind(rows, a.Id).Status, children: childrenOf(rows, a.Id).length }).toEqual({ status: 'Error', children: 0 });
  expect(rows.some((n) => n.Title.includes('RAWMARK')), 'nothing from the malformed answer is stored').toBe(false);

  const retry = await retryNode(s.api, tree.id, a.Id);
  expectStatus(retry, 202, 'retrying A');
  expect(acceptedProblems(retry, { projectedNodes: 6, projectedCalls: 3 }, 'retrying A')).toEqual([]);
  await settle([tree.id]);
  rows = await editNodesWithDepth(tree.id);
  expect(rows.length, 'the whole tree again').toBe(15);
  expect(await invariantProblems(s.id)).toEqual([]);
});

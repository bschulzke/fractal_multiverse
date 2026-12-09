// The per-user node cap: 5,000 nodes, all origins (SPEC.md, "Limits and abuse
// protection"; docs/verification.md, section 6, boundary tests). Accounts are
// brought near the cap by seeding the database directly (seedFillerTree), not
// by thousands of HTTP calls.
//
// Over the cap, the request is refused with PROPOSED.capStatus and a body
// { error, requested, remaining }, whose message also names both numbers.
import { describe } from './support/api.ts';
import { accountSnapshot } from './support/db.ts';
import type { Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import {
  activatedUser,
  addChild,
  capRefusalProblems,
  createTree,
  deleteNode,
  invariantProblems,
  mustCreateTree,
  NODE_CAP,
  nodeCountOf,
  nodeRowsOf,
  nodesOfTree,
  seedFillerTree,
  seedOf,
  treeSettings,
  type NodeDto,
  type TreeDto,
} from './support/trees.ts';
import type { Browser } from './support/test.ts';

/** An activated user with one tree made over HTTP, then filled directly to `total` nodes. */
async function userWithNodes(browser: Browser, total: number): Promise<{ s: Session; tree: TreeDto; fillerTreeId: string }> {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api, { depth: 2 });
  const { treeId } = await seedFillerTree(s.id, total - 1);
  expect(await nodeCountOf(s.id), 'setup: NodeCount').toBe(total);
  expect(await nodeRowsOf(s.id), 'setup: node rows').toBe(total);
  return { s, tree, fillerTreeId: treeId };
}

test('a custom node that brings the account to cap − 1 (4,999) is accepted', async ({ browser }) => {
  const { s, tree } = await userWithNodes(browser, NODE_CAP - 2);
  const res = await addChild(s.api, tree.id, seedOf(tree).id, { title: 'Reaching cap minus one' });
  expect(res.status, `adding a node at ${NODE_CAP - 2}: got ${describe(res)}`).toBe(201);
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP - 1);
  expect(await invariantProblems(s.id)).toEqual([]);
});

test('a custom node that brings the account to exactly the cap (5,000) is accepted', async ({ browser }) => {
  const { s, tree } = await userWithNodes(browser, NODE_CAP - 1);
  const res = await addChild(s.api, tree.id, seedOf(tree).id, { title: 'Reaching the cap' });
  expect(res.status, `adding a node at ${NODE_CAP - 1}: got ${describe(res)}`).toBe(201);
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP);
  expect(await invariantProblems(s.id)).toEqual([]);
});

test('a custom node that would bring the account to cap + 1 is refused with both numbers, and nothing is written', async ({ browser }) => {
  const { s, tree } = await userWithNodes(browser, NODE_CAP);
  const before = await accountSnapshot(s.id);
  const res = await addChild(s.api, tree.id, seedOf(tree).id, { title: 'Over the cap' });
  expect(capRefusalProblems(res, 1, 0), 'the refusal').toEqual([]);
  expect(res.text, 'no internals in the message').not.toMatch(/\n\s+at |Exception|Npgsql|SELECT |INSERT /);
  expect(await accountSnapshot(s.id), 'the account rows after the refusal').toBe(before);
});

test('creating a tree at cap − 1 is accepted (its seed is the 5,000th node), and at the cap it is refused with both numbers', async ({
  browser,
}) => {
  const { s } = await userWithNodes(browser, NODE_CAP - 1);
  const ok = await createTree(s.api, treeSettings());
  expect(ok.status, `creating a tree at ${NODE_CAP - 1} nodes: got ${describe(ok)}`).toBe(201);
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP);

  const before = await accountSnapshot(s.id);
  const refused = await createTree(s.api, treeSettings());
  expect(capRefusalProblems(refused, 1, 0), 'the refusal').toEqual([]);
  expect(await accountSnapshot(s.id), 'the account rows after the refusal').toBe(before);
});

test('deleting nodes at the cap frees exactly that much room', async ({ browser }) => {
  const { s, tree } = await userWithNodes(browser, NODE_CAP - 2);
  const add = async () => addChild(s.api, tree.id, seedOf(tree).id, { title: 'Room check' });
  const first = await add();
  const second = await add();
  expect([first.status, second.status], 'filling the last two places').toEqual([201, 201]);
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP);
  expect(capRefusalProblems(await add(), 1, 0), 'refused at the cap').toEqual([]);

  const del = await deleteNode(s.api, tree.id, (first.json as NodeDto).id);
  expect(del.status, `deleting a node: got ${describe(del)}`).toBe(204);
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP - 1);
  expect((await add()).status, 'adding into the freed place').toBe(201);
  expect(capRefusalProblems(await add(), 1, 0), 'refused at the cap again').toEqual([]);
  expect(await nodesOfTree(tree.id)).toHaveLength(3);
  expect(await invariantProblems(s.id)).toEqual([]);
});

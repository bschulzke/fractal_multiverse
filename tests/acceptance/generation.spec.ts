// Generation: full and lazy modes, expanding a node, idempotent starts, the
// quota check before generating, saving a call's children all together, and
// deleting a key mid-generation (SPEC.md, "Generation", "Data model",
// "Limits"; docs/verification.md, sections 6 and 7). The contract is in
// support/generation.ts and README.md, "Generation".
//
// Every test scripts the fake Anthropic API's answers for its own key, and
// waits for generation by reading generation_jobs, never by polling the API
// (the per-user rate limit is 60 requests a minute).
import { describe, type ApiResult } from './support/api.ts';
import { accountSnapshot, apiKeyOf } from './support/db.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  acceptedProblems,
  childCountProblems,
  childrenAnswer,
  claudeCalls,
  consistentCounts,
  expandNode,
  fullSize,
  generatedNodes,
  invalidNodeProblems,
  jobsOfTree,
  jobsOfUser,
  lazySize,
  nodesWithDepth,
  settle,
  startGeneration,
  userWithKey,
  waitFor,
} from './support/generation.ts';
import { randomUUID } from './support/ids.ts';
import { expect, test } from './support/test.ts';
import {
  capRefusalProblems,
  getTree,
  mustCreateTree,
  NODE_CAP,
  nodeCountOf,
  nodeRowsOf,
  nodesOfTree,
  PROPOSED,
  removeLeavesDirectly,
  seedFillerTree,
  seedOf,
} from './support/trees.ts';

function expectStatus(res: ApiResult, status: number, what: string) {
  expect(res.status, `${what}: got ${describe(res)}`).toBe(status);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------- full

test('a full tree is generated level by level, ending with exactly b + … + b^d nodes from 1 + … + b^(d−1) calls (breadth 5, depth 3: 155 nodes, 31 calls)', async ({ browser }) => {
  test.setTimeout(180_000);
  const { s, key } = await userWithKey(browser);
  const [b, d] = [5, 3];
  const size = fullSize(b, d);
  expect(size).toEqual({ projectedNodes: 155, projectedCalls: 31 });
  // Answers by position: call 0 answers with level-1 children, calls 1–5 with
  // level-2 children, calls 6–30 with level-3 children. If generation is
  // breadth-first, every node at depth k carries an L{k} title. With 5
  // level-1 parents and at most 4 calls in flight, a depth-first or unordered
  // worker would start a level-2 call before the last level-1 call, and some
  // node would carry the wrong level.
  const level = (i: number) => (i === 0 ? 1 : i <= b ? 2 : 3);
  const answers = Array.from({ length: size.projectedCalls }, (_, i) => childrenAnswer(b, `L${level(i)}.c${String(i).padStart(3, '0')}`, 300));
  await scriptMessages(key, answers);
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d, generationMode: 'full' });

  const start = await startGeneration(s.api, tree.id, { idempotencyKey: randomUUID() });
  expect(acceptedProblems(start, size, 'starting generation'), 'POST /generate answers 202 with the projected size').toEqual([]);
  const jobs = await settle([tree.id], 120_000);

  const nodes = await nodesWithDepth(tree.id);
  const generated = nodes.filter((n) => n.Origin === 'Generated');
  expect(generated.length, 'generated nodes').toBe(size.projectedNodes);
  expect((await claudeCalls(key)).length, 'Claude calls').toBe(size.projectedCalls);
  const wrongLevel = generated.filter((n) => !n.Title.includes(`[L${n.depth}.`)).map((n) => `depth ${n.depth}: ${n.Title}`);
  expect(wrongLevel, 'nodes generated out of breadth-first order').toEqual([]);
  expect(childCountProblems(nodes, b, d), 'every parent got all its children').toEqual([]);
  expect(invalidNodeProblems(nodes)).toEqual([]);
  expect(nodes.filter((n) => n.Status !== 'Ready').map((n) => `${n.Title}: ${n.Status}`), 'every node ends ready').toEqual([]);
  expect(jobs.length, 'one job per parent').toBe(size.projectedCalls);
  expect(jobs.filter((j) => j.Status !== 'Done' || Number(j.Attempts) !== 1).map((j) => `${j.Status}/${j.Attempts}`), 'every job done in one attempt').toEqual([]);
  expect(await nodeCountOf(s.id), 'NodeCount: the seed plus every generated node').toBe(1 + size.projectedNodes);
  expect(await nodeRowsOf(s.id)).toBe(1 + size.projectedNodes);

  const res = await getTree(s.api, tree.id);
  expectStatus(res, 200, 'opening the generated tree');
  const dtoNodes = (res.json as { nodes: { origin: string; status: string }[] }).nodes;
  expect(dtoNodes.filter((n) => n.origin === 'generated' && n.status === 'ready').length, 'the API shows every generated node as ready').toBe(size.projectedNodes);
});

test("a call's children are saved all together, with NodeCount, so no read ever sees part of a call", async ({ browser }) => {
  test.setTimeout(180_000);
  const { s, key } = await userWithKey(browser);
  const [b, d] = [5, 3];
  await scriptMessages(key, [], childrenAnswer(b, 'atomic'));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d });
  expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(b, d), 'starting generation')).toEqual([]);

  // Read as fast as possible while 31 calls' children are saved. Each read is
  // one SQL statement, so one snapshot of NodeCount, the rows and the
  // generated children per parent.
  const problems: string[] = [];
  let reads = 0;
  let sawPartialTree = false;
  for (const deadline = Date.now() + 120_000; Date.now() < deadline; ) {
    const c = await consistentCounts(s.id);
    reads++;
    if (c.nodeCount !== c.rows) problems.push(`read ${reads}: NodeCount ${c.nodeCount} but ${c.rows} node rows`);
    const partial = c.perParent.filter((n) => n !== b);
    if (partial.length) problems.push(`read ${reads}: a parent with ${partial.join(', ')} generated children (a call's children are ${b})`);
    if (c.rows > 1 && c.rows < 1 + fullSize(b, d).projectedNodes) sawPartialTree = true;
    if (c.rows === 1 + fullSize(b, d).projectedNodes) break;
  }
  expect(problems.slice(0, 10), 'reads that saw part of a call').toEqual([]);
  expect(sawPartialTree, 'at least one read landed while generation was under way').toBe(true);
  await settle([tree.id]);
  expect(await nodeRowsOf(s.id)).toBe(1 + fullSize(b, d).projectedNodes);
});

// ------------------------------------------------------------------- lazy

test('lazy mode generates two levels, then a node’s children only when it is expanded, and only once', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const [b, d] = [3, 4];
  await scriptMessages(key, [], childrenAnswer(b, 'lazy'));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d, generationMode: 'lazy' });

  const start = await startGeneration(s.api, tree.id);
  expect(acceptedProblems(start, lazySize(b, d), 'starting lazy generation'), 'lazy start projects two levels: 12 nodes, 4 calls').toEqual([]);
  await settle([tree.id]);
  let nodes = await generatedNodes(tree.id);
  expect(nodes.length, 'two levels of nodes').toBe(b + b * b);
  expect(Math.max(...nodes.map((n) => n.depth)), 'nothing below level 2').toBe(2);
  expect((await claudeCalls(key)).length, 'calls for two levels').toBe(1 + b);
  await sleep(2_000);
  expect((await claudeCalls(key)).length, 'no further calls until a node is expanded').toBe(1 + b);

  // Expand a level-2 node: its children only, from one call.
  const leaf = nodes.find((n) => n.depth === 2)!;
  expect(acceptedProblems(await expandNode(s.api, tree.id, leaf.Id), { projectedNodes: b, projectedCalls: 1 }, 'expanding a level-2 node')).toEqual([]);
  await settle([tree.id]);
  nodes = await generatedNodes(tree.id);
  const grandchildren = nodes.filter((n) => n.ParentId === leaf.Id);
  expect(grandchildren.length, "the expanded node's children").toBe(b);
  expect(grandchildren.every((n) => n.depth === 3)).toBe(true);
  expect(nodes.length, 'nothing else was generated').toBe(b + b * b + b);
  expect((await claudeCalls(key)).length, 'one call for the expansion').toBe(2 + b);

  // Expanding it again, or a node that already has children, makes no call and no job.
  const jobsBefore = (await jobsOfTree(tree.id)).length;
  const before = await accountSnapshot(s.id);
  const again = await expandNode(s.api, tree.id, leaf.Id);
  expectStatus(again, 409, 'expanding the same node a second time');
  const level1 = nodes.find((n) => n.depth === 1)!;
  expectStatus(await expandNode(s.api, tree.id, level1.Id), 409, 'expanding a level-1 node, which already has children');
  await sleep(1_500);
  expect((await claudeCalls(key)).length, 'no call for a repeated expansion').toBe(2 + b);
  expect((await jobsOfTree(tree.id)).length, 'no job for a repeated expansion').toBe(jobsBefore);
  expect(await accountSnapshot(s.id), 'a refused expansion changes nothing').toBe(before);

  // Down to the tree's depth, and no further.
  expect(acceptedProblems(await expandNode(s.api, tree.id, grandchildren[0]!.Id), { projectedNodes: b, projectedCalls: 1 }, 'expanding a level-3 node')).toEqual([]);
  await settle([tree.id]);
  const deepest = (await generatedNodes(tree.id)).filter((n) => n.depth === d);
  expect(deepest.length, 'children at the tree’s depth').toBe(b);
  const tooDeep = await expandNode(s.api, tree.id, deepest[0]!.Id);
  expectStatus(tooDeep, 400, 'expanding a node at the tree’s depth');
  expect((await claudeCalls(key)).length).toBe(3 + b);
  expect(childCountProblems(await nodesWithDepth(tree.id), b, d)).toEqual([]);
  expect(await nodeCountOf(s.id)).toBe(await nodeRowsOf(s.id));
});

test('lazy mode on a depth-1 tree generates its one level; expanding is refused in a full-mode tree', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, [], childrenAnswer(2, 'shallow'));
  const shallow = await mustCreateTree(s.api, { breadth: 2, depth: 1, generationMode: 'lazy' });
  expect(acceptedProblems(await startGeneration(s.api, shallow.id), { projectedNodes: 2, projectedCalls: 1 }, 'lazy start on a depth-1 tree')).toEqual([]);
  await settle([shallow.id]);
  expect((await generatedNodes(shallow.id)).length).toBe(2);

  const full = await mustCreateTree(s.api, { breadth: 2, depth: 2, generationMode: 'full' });
  expect(acceptedProblems(await startGeneration(s.api, full.id), fullSize(2, 2), 'full start')).toEqual([]);
  await settle([full.id]);
  const calls = (await claudeCalls(key)).length;
  const leaf = (await generatedNodes(full.id)).find((n) => n.depth === 1)!;
  expectStatus(await expandNode(s.api, full.id, leaf.Id), 409, 'expanding a node in a full-mode tree');
  expect((await claudeCalls(key)).length, 'no call').toBe(calls);
});

// ------------------------------------------------------------ idempotency

test('starting generation again with the same idempotency key returns the original result and creates no second set of jobs; any other start is refused', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  const [b, d] = [2, 2];
  await scriptMessages(key, [], childrenAnswer(b, 'idem', 800));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d });
  const idem = randomUUID();

  const first = await startGeneration(s.api, tree.id, { idempotencyKey: idem });
  expect(acceptedProblems(first, fullSize(b, d), 'first start')).toEqual([]);
  // While it runs: the same key returns the original result; a new key, or none, is refused.
  const repeats = await Promise.all([0, 1, 2].map(() => startGeneration(s.api, tree.id, { idempotencyKey: idem })));
  for (const r of repeats) {
    expectStatus(r, 202, 'repeating the start with the same idempotency key');
    expect(r.json, 'a repeat returns the original result').toEqual(first.json);
  }
  expectStatus(await startGeneration(s.api, tree.id, { idempotencyKey: randomUUID() }), 409, 'starting again with a new key while generating');
  expectStatus(await startGeneration(s.api, tree.id), 409, 'starting again with no key while generating');

  const jobs = await settle([tree.id]);
  expect(jobs.length, 'one set of jobs').toBe(fullSize(b, d).projectedCalls);
  expect((await claudeCalls(key)).length, 'one set of calls').toBe(fullSize(b, d).projectedCalls);
  expect((await generatedNodes(tree.id)).length, 'one set of nodes').toBe(fullSize(b, d).projectedNodes);

  // After it finished: the same key still returns the original result and changes nothing.
  const before = await accountSnapshot(s.id);
  const late = await startGeneration(s.api, tree.id, { idempotencyKey: idem });
  expectStatus(late, 202, 'repeating the start after generation finished');
  expect(late.json).toEqual(first.json);
  expectStatus(await startGeneration(s.api, tree.id, { idempotencyKey: randomUUID() }), 409, 'starting a generated tree again with a new key');
  await sleep(1_000);
  expect(await accountSnapshot(s.id), 'repeats and refusals write nothing').toBe(before);
  expect((await claudeCalls(key)).length).toBe(fullSize(b, d).projectedCalls);
});

// ------------------------------------------------------------------ quota

test('generation that would go over the remaining quota is refused with both numbers, creating no job, node or call; at exactly the quota it runs and ends at the cap', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const [b, d] = [3, 2];
  const needed = fullSize(b, d).projectedNodes; // 12
  await scriptMessages(key, [], childrenAnswer(b, 'quota'));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d });
  // The tree's seed (1) and the filler leave room for needed − 1 nodes.
  const filler = await seedFillerTree(s.id, NODE_CAP - 1 - (needed - 1));
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP - (needed - 1));

  const before = await accountSnapshot(s.id);
  const refused = await startGeneration(s.api, tree.id, { idempotencyKey: randomUUID() });
  expect(capRefusalProblems(refused, needed, needed - 1), 'the refusal names 12 requested and 11 remaining').toEqual([]);
  await sleep(1_500);
  expect(await accountSnapshot(s.id), 'no job and no node').toBe(before);
  expect(await claudeCalls(key), 'no Claude call').toEqual([]);

  // Free one node: now it fits exactly.
  const leaf = (await nodesOfTree(filler.treeId)).find((n) => n.ParentId !== null)!;
  await removeLeavesDirectly(s.id, [leaf.Id]);
  expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(b, d), 'starting with exactly enough room')).toEqual([]);
  await settle([tree.id]);
  expect(await nodeCountOf(s.id), 'the account ends exactly at the cap').toBe(NODE_CAP);
  expect(await nodeRowsOf(s.id)).toBe(NODE_CAP);
});

test('expanding a node is refused with both numbers when its children would go over the quota, and nothing is written', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  const [b, d] = [3, 3];
  await scriptMessages(key, [], childrenAnswer(b, 'quota-lazy'));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d, generationMode: 'lazy' });
  // After the first step (12 nodes) there is room for 2.
  await seedFillerTree(s.id, NODE_CAP - 1 - lazySize(b, d).projectedNodes - 2);
  expect(acceptedProblems(await startGeneration(s.api, tree.id), lazySize(b, d), 'lazy start')).toEqual([]);
  await settle([tree.id]);
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP - 2);

  const leaf = (await generatedNodes(tree.id)).find((n) => n.depth === 2)!;
  const calls = (await claudeCalls(key)).length;
  const before = await accountSnapshot(s.id);
  const refused = await expandNode(s.api, tree.id, leaf.Id);
  expect(capRefusalProblems(refused, b, 2), 'the refusal names 3 requested and 2 remaining').toEqual([]);
  await sleep(1_500);
  expect(await accountSnapshot(s.id), 'no job and no node').toBe(before);
  expect((await claudeCalls(key)).length, 'no Claude call').toBe(calls);
});

// ---------------------------------------------------------- key deletion

test("deleting a key stops all of that user's generation: queued and running jobs are cancelled, late results are discarded, and other users' generation carries on", async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const other = await userWithKey(browser);
  // Six trees of one call each; every answer takes 4 s, so 4 run (the per-user limit) and 2 wait in the queue.
  await scriptMessages(key, [], childrenAnswer(1, 'stopped', 4_000));
  await scriptMessages(other.key, [], childrenAnswer(1, 'bystander', 1_500));
  const trees = [];
  for (let i = 0; i < 6; i++) trees.push(await mustCreateTree(s.api, { breadth: 1, depth: 1 }));
  const bystanderTree = await mustCreateTree(other.s.api, { breadth: 1, depth: 1 });
  for (const t of trees) expect(acceptedProblems(await startGeneration(s.api, t.id), fullSize(1, 1), 'starting generation')).toEqual([]);
  await waitFor(() => claudeCalls(key), (c) => c.length >= 4, 'four calls in flight');
  expect((await jobsOfUser(s.id)).filter((j) => j.Status === 'Queued').length, 'jobs waiting in the queue').toBeGreaterThan(0);
  expect(acceptedProblems(await startGeneration(other.s.api, bystanderTree.id), fullSize(1, 1), "another user's start")).toEqual([]);

  expectStatus(await s.api.deleteKey(s.id), 204, 'deleting the key');
  expect(await apiKeyOf(s.id)).toBeUndefined();
  const right = await jobsOfUser(s.id);
  expect(right.map((j) => j.Status).sort(), 'right after the delete, every queued and running job is cancelled').toEqual(Array(6).fill('Cancelled'));

  // The 4 calls in flight answer after the delete: their results are discarded.
  await sleep(6_000);
  for (const t of trees) expect((await generatedNodes(t.id)).length, 'no node from a call answered after the key was deleted').toBe(0);
  expect((await claudeCalls(key)).length, 'no call started after the delete').toBe(4);
  expect((await jobsOfUser(s.id)).map((j) => j.Status).sort()).toEqual(Array(6).fill('Cancelled'));
  expect(await nodeCountOf(s.id)).toBe(await nodeRowsOf(s.id));

  // Without a key, starting generation is refused like any other creation.
  const noKey = await startGeneration(s.api, trees[0]!.id);
  expectStatus(noKey, PROPOSED.notActivatedStatus, 'starting generation without a key');

  // The other user's generation finished normally.
  await settle([bystanderTree.id]);
  expect((await generatedNodes(bystanderTree.id)).length, "the other user's tree was generated").toBe(1);
  expect((await jobsOfTree(bystanderTree.id)).map((j) => j.Status)).toEqual(['Done']);
  expect(seedOf(bystanderTree)).toBeDefined();
});

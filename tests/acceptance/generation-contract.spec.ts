// What every generation call sends to Claude (SPEC.md, "Context sent with
// each call", "Output format", "Models", "Handling rules"; docs/verification.md,
// section 9, contract tests). Checked through the fake Anthropic API's log of
// each request: its full body and header names. The request contract is in
// support/generation.ts and README.md, "Generation".
import { describe } from './support/api.ts';
import { newestModelOf, requestsWithKey, scriptMessages, type ReceivedRequest } from './support/fake-anthropic.ts';
import {
  acceptedProblems,
  callLabel,
  childrenAnswer,
  claudeCalls,
  expandNode,
  fullSize,
  GENERATION,
  generatedNodes,
  headerProblems,
  lazySize,
  nodesWithDepth,
  numberedAnswers,
  requestContractProblems,
  requestText,
  seedChainTree,
  settle,
  startGeneration,
  userWithKey,
  type GenNodeRow,
  type ToolRequest,
} from './support/generation.ts';
import { expect, test } from './support/test.ts';
import { addChild, mustCreateTree, nodeCountOf, seedOf, type Model, type TreeSettings } from './support/trees.ts';

const includesAll = (text: string, parts: string[]) => parts.filter((p) => !text.includes(p));

test('every generation call offers the strict record_children tool with tool_choice auto, low effort and no settings the newest models refuse, and asks in its text for exactly the children wanted', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, [], childrenAnswer(3, 'schema3'));
  const tree = await mustCreateTree(s.api, { breadth: 3, depth: 2 });
  expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(3, 2), 'starting a breadth-3 tree')).toEqual([]);
  await settle([tree.id]);
  const calls = await claudeCalls(key);
  expect(calls.length).toBe(4);
  expect(calls.flatMap((c, i) => requestContractProblems(c, 3, `call ${i + 1} (breadth 3)`))).toEqual([]);

  // A different breadth changes the number asked for in the text.
  await scriptMessages(key, [], childrenAnswer(5, 'schema5'));
  const wide = await mustCreateTree(s.api, { breadth: 5, depth: 1 });
  expect(acceptedProblems(await startGeneration(s.api, wide.id), fullSize(5, 1), 'starting a breadth-5 tree')).toEqual([]);
  await settle([wide.id]);
  const last = (await claudeCalls(key)).at(-1)!;
  expect(requestContractProblems(last, 5, 'breadth-5 call')).toEqual([]);
  expect(requestText(last.body), 'the text says how many children to return').toMatch(/\b5\b/);
  for (const field of ['stream', 'thinking', 'metadata']) {
    expect((last.body as Record<string, unknown>)[field], `no ${field}`).toBeUndefined();
  }
});

test('each tree uses the newest model of its family by created_at, and the models list is read at most once a day, not once per call', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const listReadsAtRegistration = (await requestsWithKey(key)).filter((r) => r.method === 'GET' && r.path === '/v1/models').length;
  await scriptMessages(key, [], childrenAnswer(2, 'model'));
  const families: Model[] = ['haiku', 'sonnet', 'opus'];
  const problems: string[] = [];
  // Two rounds, so the app has every chance to read the list again if it reads it per call.
  for (const round of [1, 2]) {
    for (const family of families) {
      const tree = await mustCreateTree(s.api, { breadth: 2, depth: 2, model: family });
      const before = (await claudeCalls(key)).length;
      problems.push(...acceptedProblems(await startGeneration(s.api, tree.id), fullSize(2, 2), `round ${round}, ${family}`));
      await settle([tree.id]);
      const calls = (await claudeCalls(key)).slice(before);
      const expected = await newestModelOf(family);
      for (const c of calls) {
        const model = (c.body as ToolRequest).model;
        if (model !== expected) problems.push(`round ${round}, ${family} tree: model ${model}, expected ${expected} (the newest ${family} by created_at)`);
      }
      if (calls.length !== 3) problems.push(`round ${round}, ${family} tree: ${calls.length} calls (expected 3)`);
    }
  }
  expect(problems).toEqual([]);
  const listReads = (await requestsWithKey(key)).filter((r) => r.method === 'GET' && r.path === '/v1/models').length - listReadsAtRegistration;
  expect(listReads, 'models-list reads with this key during 18 calls (at most one a day)').toBeLessThanOrEqual(1);
});

/** The parent of request i in a tree generated with numberedAnswers: the node whose children carry callLabel(i). */
function parentOfCall(nodes: GenNodeRow[], i: number): GenNodeRow | undefined {
  const child = nodes.find((n) => n.Title.includes(`[${callLabel(i)}.`));
  return child ? nodes.find((n) => n.Id === child.ParentId) : undefined;
}

function branchOf(nodes: GenNodeRow[], node: GenNodeRow): GenNodeRow[] {
  const byId = new Map(nodes.map((n) => [n.Id, n]));
  const branch: GenNodeRow[] = [];
  for (let n: GenNodeRow | undefined = node; n; n = n.ParentId ? byId.get(n.ParentId) : undefined) branch.push(n);
  return branch; // parent first, seed last
}

async function contextProblems(settings: Partial<TreeSettings>, expectedSettings: (string | RegExp)[], browser: import('./support/test.ts').Browser) {
  const { s, key } = await userWithKey(browser);
  const [b, d] = [3, 3];
  const size = fullSize(b, d);
  await scriptMessages(key, numberedAnswers(size.projectedCalls, b));
  const seed = `A synthetic seed event: the fixture harbour authority votes on dredging the channel (${s.id.slice(0, 8)}).`;
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d, seed, ...settings });
  const problems = acceptedProblems(await startGeneration(s.api, tree.id), size, 'starting generation');
  if (problems.length) return problems;
  await settle([tree.id]);
  const nodes = await nodesWithDepth(tree.id);
  const calls = await claudeCalls(key);
  if (calls.length !== size.projectedCalls) return [`${calls.length} calls (expected ${size.projectedCalls})`];

  calls.forEach((call, i) => {
    const text = requestText(call.body);
    const what = `call ${i}`;
    const parent = i === 0 ? nodes.find((n) => n.ParentId === null) : parentOfCall(nodes, i);
    if (!parent) return problems.push(`${what}: can't tell which node it generated`);
    if (!text.includes(seed)) problems.push(`${what}: the seed text is missing`);
    for (const setting of expectedSettings) {
      if (typeof setting === 'string' ? !text.includes(setting) : !setting.test(text)) problems.push(`${what}: the tree setting ${setting} is missing`);
    }
    if (!/\b3\b/.test(text)) problems.push(`${what}: the number of children to return (3) is missing from the text`);
    // The whole branch, in full (every parent here has at most 2 generated ancestors).
    const branch = branchOf(nodes, parent).filter((n) => n.Origin === 'Generated');
    for (const n of branch) {
      const missing = includesAll(text, [n.Title, n.Summary, n.Divergence]);
      if (missing.length) problems.push(`${what}: the branch node at depth ${n.depth} is missing ${missing.length} of title, summary and divergence`);
    }
    // Nothing from any other branch: sibling branches never see each other.
    const onBranch = new Set(branch.map((n) => n.Id));
    const leaked = nodes.filter((n) => n.Origin === 'Generated' && !onBranch.has(n.Id) && text.includes(n.Title.replace(/^Event /, '')));
    if (leaked.length) problems.push(`${what}: holds ${leaked.length} node(s) from other branches, e.g. ${leaked[0]!.Title}`);
  });
  return problems;
}

test('each call sends the seed, the tree’s settings (fixed mode), how many children to return, and its whole branch in full, and nothing from any other branch', async ({ browser }) => {
  test.setTimeout(120_000);
  const problems = await contextProblems({ timeMode: 'fixed', timeStep: 7.5, tone: 73 }, ['7.5', /\b73\b/, /fixed/i], browser);
  expect(problems).toEqual([]);
});

test('in adaptive mode each call sends the minimum and maximum jumps', async ({ browser }) => {
  test.setTimeout(120_000);
  const problems = await contextProblems({ timeMode: 'adaptive', timeStep: undefined, minJump: 3.25, maxJump: 41.5, tone: 12 }, ['3.25', '41.5', /\b12\b/, /adaptive/i], browser);
  expect(problems).toEqual([]);
});

test('ancestors beyond the nearest 4 are sent as one line: their title, without their summary or divergence', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  // A branch of 5 generated nodes below the seed, seeded in the database: the
  // API's depth limit (5) leaves no call with more than 4 generated ancestors,
  // so the rule can only be seen in a deeper tree.
  const seed = `A synthetic seed event: the fixture railway company picks a route (${s.id.slice(0, 8)}).`;
  const chain = await seedChainTree(s.id, { length: 5, depth: 7, breadth: 2, seed });
  await scriptMessages(key, [], childrenAnswer(2, 'deep'));
  const nodes = await nodesWithDepth(chain.treeId);
  const deepest = nodes.find((n) => n.depth === 5)!;
  expect(acceptedProblems(await expandNode(s.api, chain.treeId, deepest.Id), { projectedNodes: 2, projectedCalls: 1 }, 'expanding the depth-5 node')).toEqual([]);
  await settle([chain.treeId]);
  const [call] = await claudeCalls(key);
  expect(call, 'one call').toBeDefined();
  const text = requestText(call!.body);
  expect(text.includes(seed), 'the seed text, always in full').toBe(true);
  for (const d of [5, 4, 3, 2]) {
    const n = nodes.find((x) => x.depth === d)!;
    expect(includesAll(text, [n.Title, n.Summary, n.Divergence]), `the ancestor at depth ${d} (one of the nearest ${GENERATION.ancestorsInFull}) in full`).toEqual([]);
  }
  const older = nodes.find((x) => x.depth === 1)!;
  expect(text.includes(older.Title), 'the older ancestor’s title').toBe(true);
  expect(text.includes(older.Summary), 'the older ancestor’s summary (it should be one line only)').toBe(false);
  expect(text.includes(older.Divergence), 'the older ancestor’s divergence (it should be one line only)').toBe(false);
  expect((await generatedNodes(chain.treeId)).filter((n) => n.depth === 6).length, 'the expanded node’s children').toBe(2);
});

test("each call sends the parent's existing children, and still asks for the tree's breadth of new ones", async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, [], childrenAnswer(2, 'beside'));

  // Full mode: a custom child of the seed, added before generating.
  const tree = await mustCreateTree(s.api, { breadth: 2, depth: 1 });
  const custom = { title: 'Custom sibling [cust.full]', summary: 'A custom event. Summary text <cust.full:summary>.' };
  expect((await addChild(s.api, tree.id, seedOf(tree).id, custom)).status, 'adding a custom child').toBe(201);
  expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(2, 1), 'starting generation')).toEqual([]);
  await settle([tree.id]);
  let [call] = await claudeCalls(key);
  expect(includesAll(requestText(call!.body), [custom.title, custom.summary]), "the seed's custom child is in the request").toEqual([]);
  expect(requestContractProblems(call!, 2, 'the call'), 'custom children don’t count toward breadth').toEqual([]);
  const seedChildren = (await nodesWithDepth(tree.id)).filter((n) => n.depth === 1);
  expect(seedChildren.map((n) => n.Origin).sort(), 'two generated children beside the custom one').toEqual(['Custom', 'Generated', 'Generated']);
  expect(await nodeCountOf(s.id)).toBe(4);

  // Lazy mode: a custom child of a level-2 node, then expanding it.
  const lazy = await mustCreateTree(s.api, { breadth: 2, depth: 3, generationMode: 'lazy' });
  expect(acceptedProblems(await startGeneration(s.api, lazy.id), lazySize(2, 3), 'lazy start')).toEqual([]);
  await settle([lazy.id]);
  const leaf = (await generatedNodes(lazy.id)).find((n) => n.depth === 2)!;
  const lazyCustom = { title: 'Custom sibling [cust.lazy]', summary: 'A custom event. Summary text <cust.lazy:summary>.' };
  expect((await addChild(s.api, lazy.id, leaf.Id, lazyCustom)).status, 'adding a custom child').toBe(201);
  const before = (await claudeCalls(key)).length;
  expect(acceptedProblems(await expandNode(s.api, lazy.id, leaf.Id), { projectedNodes: 2, projectedCalls: 1 }, 'expanding a node with a custom child')).toEqual([]);
  await settle([lazy.id]);
  [call] = (await claudeCalls(key)).slice(before);
  expect(includesAll(requestText(call!.body), [lazyCustom.title, lazyCustom.summary]), "the node's custom child is in the request").toEqual([]);
  expect(requestContractProblems(call!, 2, 'the expand call')).toEqual([]);
});

test("every call carries the tree owner's own key and nothing else identifying, even when two users generate at once", async ({ browser }) => {
  const a = await userWithKey(browser);
  const b = await userWithKey(browser);
  await scriptMessages(a.key, [], childrenAnswer(2, 'owner-a', 200));
  await scriptMessages(b.key, [], childrenAnswer(2, 'owner-b', 200));
  const seedA = `A synthetic seed event for user A <seedA ${a.s.id.slice(0, 8)}>.`;
  const seedB = `A synthetic seed event for user B <seedB ${b.s.id.slice(0, 8)}>.`;
  const treeA = await mustCreateTree(a.s.api, { breadth: 2, depth: 2, seed: seedA });
  const treeB = await mustCreateTree(b.s.api, { breadth: 2, depth: 2, seed: seedB });
  const [ra, rb] = await Promise.all([startGeneration(a.s.api, treeA.id), startGeneration(b.s.api, treeB.id)]);
  expect(acceptedProblems(ra, fullSize(2, 2), 'A starts'), describe(ra)).toEqual([]);
  expect(acceptedProblems(rb, fullSize(2, 2), 'B starts'), describe(rb)).toEqual([]);
  await settle([treeA.id, treeB.id]);

  const problems: string[] = [];
  const check = (calls: ReceivedRequest[], own: { key: string; seed: string }, other: { seed: string }, who: string) => {
    if (calls.length !== 3) problems.push(`${who}: ${calls.length} calls with their key (expected 3)`);
    calls.forEach((c, i) => {
      const what = `${who}, call ${i + 1}`;
      problems.push(...headerProblems(c, own.key, what));
      const raw = JSON.stringify(c.body);
      if (!raw.includes(own.seed)) problems.push(`${what}: not about their own tree`);
      if (raw.includes(other.seed)) problems.push(`${what}: holds the other user's tree`);
      for (const id of [a.s.id, b.s.id, a.s.email, b.s.email]) if (raw.includes(id)) problems.push(`${what}: the body holds an account ID or email`);
    });
  };
  check(await claudeCalls(a.key), { key: a.key, seed: seedA }, { seed: seedB }, 'user A');
  check(await claudeCalls(b.key), { key: b.key, seed: seedB }, { seed: seedA }, 'user B');
  expect(problems).toEqual([]);
});

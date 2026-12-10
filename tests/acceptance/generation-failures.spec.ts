// Generation failure modes (docs/verification.md, section 7; ASVS
// v5.0.0-16.5.1, 16.5.2, 16.5.3 and 2.3.3). Each fault is injected through
// the fake Anthropic API, and each test asserts the three things section 7
// asks for:
//   1. the user sees a clear, generic message (on the failed parent, with retry);
//   2. nothing invalid was written: the tree's node rows and NodeCount are as before;
//   3. the app keeps serving other requests.
// Retry rules (README.md, "Generation"): at most 2 calls per job, the second
// only for malformed output or a transient failure; after a 429 the retry
// waits at least retry-after; a 401 is never retried.
import { describe } from './support/api.ts';
import { scriptMessages, type MessagesStep, type ReceivedRequest } from './support/fake-anthropic.ts';
import {
  acceptedProblems,
  childCountProblems,
  childrenAnswer,
  claudeCalls,
  fullSize,
  GENERATION,
  genericMessageProblems,
  generatedNodes,
  invalidNodeProblems,
  jobsOfTree,
  nodeContentSnapshot,
  nodeIn,
  nodesWithDepth,
  retryNode,
  settle,
  startGeneration,
  userWithKey,
  type GenNodeDto,
} from './support/generation.ts';
import type { Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import { getTree, listTrees, mustCreateTree, nodeCountOf, nodeRowsOf, seedOf, type TreeDto } from './support/trees.ts';

const B = 3; // the malformed fixtures are written for breadth 3

interface Failed {
  s: Session;
  key: string;
  tree: TreeDto;
  calls: ReceivedRequest[];
  problems: string[];
}

/**
 * Generates a breadth-3, depth-1 tree (one job: the seed's children) with the
 * fake answering `script` in order, then valid children; waits for the job to
 * end; and runs the three checks for a failure. `message` adds a check on
 * the message shown.
 */
async function failingGeneration(
  browser: import('./support/test.ts').Browser,
  script: MessagesStep[],
  options: { message?: RegExp[]; timeoutMs?: number } = {},
): Promise<Failed> {
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, script, childrenAnswer(B, 'after'));
  const tree = await mustCreateTree(s.api, { breadth: B, depth: 1 });
  const before = await nodeContentSnapshot(tree.id);
  const countBefore = await nodeCountOf(s.id);
  const problems = acceptedProblems(await startGeneration(s.api, tree.id), fullSize(B, 1), 'starting generation');
  if (problems.length) return { s, key, tree, calls: [], problems };
  const jobs = await settle([tree.id], options.timeoutMs ?? 60_000);
  const calls = await claudeCalls(key);

  // 1. A clear, generic message on the failed parent, which offers retry.
  const res = await getTree(s.api, tree.id);
  if (res.status !== 200) problems.push(`opening the tree after the failure: ${describe(res)}`);
  const seed = nodeIn(res.json as { nodes: GenNodeDto[] }, seedOf(tree).id);
  if (seed?.status !== 'error') problems.push(`the failed parent's status should be error, got ${JSON.stringify(seed?.status)}`);
  problems.push(...genericMessageProblems(seed?.error, "the failed parent's message"));
  for (const pattern of options.message ?? []) {
    if (!pattern.test(seed?.error ?? '')) problems.push(`the message should match ${pattern}: "${seed?.error}"`);
  }
  if (jobs.length !== 1 || jobs[0]!.Status !== 'Failed') problems.push(`the job should end Failed, got ${jobs.map((j) => j.Status).join(', ')}`);
  if (jobs.some((j) => (j.Error ?? '').includes('sk-ant-'))) problems.push('generation_jobs.Error holds a key');

  // 2. Nothing invalid written.
  if ((await nodeContentSnapshot(tree.id)) !== before) problems.push("the tree's node rows changed (only the parent's status may)");
  if ((await nodeCountOf(s.id)) !== countBefore) problems.push(`NodeCount changed from ${countBefore} to ${await nodeCountOf(s.id)}`);
  if ((await nodeCountOf(s.id)) !== (await nodeRowsOf(s.id))) problems.push('NodeCount differs from the node rows');
  problems.push(...invalidNodeProblems(await nodesWithDepth(tree.id)));

  // 3. The app keeps serving.
  const list = await listTrees(s.api);
  if (list.status !== 200) problems.push(`listing trees after the failure: ${describe(list)}`);
  const another = await mustCreateTree(s.api, { breadth: 1, depth: 1 }).then(
    () => undefined,
    (e: Error) => e.message,
  );
  if (another) problems.push(`creating another tree after the failure: ${another}`);
  return { s, key, tree, calls, problems };
}

/** Retries the failed seed and checks its children arrive. */
async function retrySucceeds(f: Failed): Promise<string[]> {
  const problems = acceptedProblems(await retryNode(f.s.api, f.tree.id, seedOf(f.tree).id), fullSize(B, 1), 'retrying the failed node');
  if (problems.length) return problems;
  await settle([f.tree.id]);
  const nodes = await nodesWithDepth(f.tree.id);
  if (nodes.filter((n) => n.Origin === 'Generated').length !== B) problems.push(`after the retry: ${nodes.length - 1} generated nodes (expected ${B})`);
  problems.push(...childCountProblems(nodes, B, 1), ...invalidNodeProblems(nodes));
  const seed = nodes.find((n) => n.ParentId === null)!;
  if (seed.Status !== 'Ready') problems.push(`after the retry the parent is ${seed.Status}, expected Ready`);
  return problems;
}

const gapMs = (first: ReceivedRequest, second: ReceivedRequest) => Date.parse(second.at) - Date.parse(first.closedAt ?? first.at);

// ---------------------------------------------------------------- timeouts

test('a Claude call that times out is retried once, then the parent shows a generic error, nothing is written, and the user can retry', async ({ browser }) => {
  test.setTimeout(120_000);
  const late = (label: string) => childrenAnswer(B, label, 20_000); // far past the app's 6-second timeout
  const f = await failingGeneration(browser, [late('late1'), late('late2')]);
  expect(f.problems).toEqual([]);
  expect(f.calls.length, 'calls: the first and one retry').toBe(GENERATION.maxCallsPerJob);
  for (const [i, c] of f.calls.entries()) {
    expect(c.answeredAt, `call ${i + 1} was never answered`).toBeNull();
    const heldMs = Date.parse(c.closedAt ?? new Date().toISOString()) - Date.parse(c.at);
    expect(heldMs, `call ${i + 1}: the app gave up after about ${GENERATION.callTimeoutSeconds} s`).toBeLessThan((GENERATION.callTimeoutSeconds + 4) * 1000);
  }
  expect(Number((await jobsOfTree(f.tree.id))[0]!.Attempts), 'Attempts counts both calls').toBe(2);
  expect(await retrySucceeds(f)).toEqual([]);
});

// -------------------------------------------------------------------- 401

test('when the key is rejected (401) the call is not retried, and the parent tells the user their API key was rejected; nothing is written', async ({ browser }) => {
  const f = await failingGeneration(browser, ['invalid-key'], { message: [/key/i, /reject|invalid|not accepted|not valid/i] });
  expect(f.problems).toEqual([]);
  expect(f.calls.length, 'a 401 is never retried').toBe(1);
});

// ------------------------------------------------------- 429, 529, 500, drop

test('after 429 the call is retried once, no sooner than retry-after; a second 429 leaves a generic error and nothing written', async ({ browser }) => {
  test.setTimeout(120_000);
  const f = await failingGeneration(browser, ['rate-limited', 'rate-limited']);
  expect(f.problems).toEqual([]);
  expect(f.calls.length).toBe(2);
  expect(gapMs(f.calls[0]!, f.calls[1]!), 'the retry waited at least retry-after (7 s)').toBeGreaterThanOrEqual(7_000 - 250);
});

test('after one 429 the retry, no sooner than retry-after, succeeds and saves the children', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, ['rate-limited'], childrenAnswer(B, 'after429'));
  const tree = await mustCreateTree(s.api, { breadth: B, depth: 1 });
  expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(B, 1), 'starting generation')).toEqual([]);
  const [job] = await settle([tree.id]);
  const calls = await claudeCalls(key);
  expect(calls.length).toBe(2);
  expect(gapMs(calls[0]!, calls[1]!), 'the retry waited at least retry-after (7 s)').toBeGreaterThanOrEqual(7_000 - 250);
  expect({ status: job!.Status, attempts: Number(job!.Attempts) }).toEqual({ status: 'Done', attempts: 2 });
  expect((await generatedNodes(tree.id)).length).toBe(B);
});

for (const [name, step] of [
  ['529 overloaded', 'overloaded'],
  ['500 server error', 'server-error'],
  ['a dropped connection', { disconnect: true }],
] as [string, MessagesStep][]) {
  test(`after ${name} the call is retried once; a second failure leaves a generic error and nothing written, and a retry recovers`, async ({ browser }) => {
    test.setTimeout(120_000);
    const f = await failingGeneration(browser, [step, step]);
    expect(f.problems).toEqual([]);
    expect(f.calls.length).toBe(2);
    expect(await retrySucceeds(f)).toEqual([]);
  });

  test(`after one ${name} the retry succeeds and saves the children`, async ({ browser }) => {
    const { s, key } = await userWithKey(browser);
    await scriptMessages(key, [step], childrenAnswer(B, 'recovered'));
    const tree = await mustCreateTree(s.api, { breadth: B, depth: 1 });
    expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(B, 1), 'starting generation')).toEqual([]);
    const [job] = await settle([tree.id]);
    expect((await claudeCalls(key)).length).toBe(2);
    expect({ status: job!.Status, attempts: Number(job!.Attempts) }).toEqual({ status: 'Done', attempts: 2 });
    expect((await generatedNodes(tree.id)).length).toBe(B);
  });
}

// --------------------------------------------------------------- malformed

const MALFORMED: [string, string][] = [
  ['children-missing-field', 'a child without divergence'],
  ['children-title-too-long', 'a 121-character title'],
  ['children-wrong-count', 'two children instead of three'],
  ['children-timeoffset-not-number', 'a timeOffset that is a string'],
  ['children-text-instead-of-tool', 'text instead of a tool call'],
  ['children-max-tokens', 'a cut-off at max_tokens'],
  ['refusal', 'a refusal'],
];

for (const [fixture, what] of MALFORMED) {
  test(`output with ${what} (${fixture}) is retried once, then the parent shows a generic error, nothing invalid is stored, and a retry recovers`, async ({ browser }) => {
    test.setTimeout(90_000);
    const f = await failingGeneration(browser, [fixture, fixture]);
    expect(f.problems).toEqual([]);
    expect(f.calls.length, 'the first call and one retry').toBe(2);
    expect(await retrySucceeds(f)).toEqual([]);
  });

  test(`output with ${what} (${fixture}) followed by valid output saves only the valid children`, async ({ browser }) => {
    const { s, key } = await userWithKey(browser);
    await scriptMessages(key, [fixture], childrenAnswer(B, 'valid'));
    const tree = await mustCreateTree(s.api, { breadth: B, depth: 1 });
    expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(B, 1), 'starting generation')).toEqual([]);
    const [job] = await settle([tree.id]);
    expect((await claudeCalls(key)).length).toBe(2);
    expect({ status: job!.Status, attempts: Number(job!.Attempts) }).toEqual({ status: 'Done', attempts: 2 });
    const nodes = await nodesWithDepth(tree.id);
    expect(invalidNodeProblems(nodes), 'nothing from the malformed answer is stored').toEqual([]);
    expect(nodes.filter((n) => n.Origin === 'Generated').map((n) => n.Title).sort()).toEqual(['Event [valid.k1]', 'Event [valid.k2]', 'Event [valid.k3]']);
  });
}

// ---------------------------------------------------------- k-th call fails

test('when one call of a level fails, the other branches finish, the failed parent shows an error, and retrying it completes the tree', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const [b, d] = [3, 2];
  // Call 0 (the seed) and the first level-2 call to arrive succeed; the next
  // three answers are malformed. Whatever the order, the three level-2 jobs
  // share three bad answers, and the job that got the good one needs no retry,
  // so exactly one job gets two bad answers and fails.
  const bad = 'children-missing-field';
  await scriptMessages(key, [childrenAnswer(b, 'seed'), childrenAnswer(b, 'ok1'), bad, bad, bad], childrenAnswer(b, 'ok2'));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d });
  expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(b, d), 'starting generation')).toEqual([]);
  const jobs = await settle([tree.id]);
  expect((await claudeCalls(key)).length, 'calls: 1 + 3 first attempts + 2 retries').toBe(6);
  expect(jobs.map((j) => j.Status).sort(), 'jobs').toEqual(['Done', 'Done', 'Done', 'Failed']);

  const nodes = await nodesWithDepth(tree.id);
  const level1 = nodes.filter((n) => n.depth === 1);
  const childrenOf = (id: string) => nodes.filter((n) => n.ParentId === id).length;
  const failed = level1.filter((n) => n.Status === 'Error');
  expect(failed.length, 'exactly one failed parent').toBe(1);
  expect(childrenOf(failed[0]!.Id), 'the failed parent has no children').toBe(0);
  expect(level1.filter((n) => n.Status === 'Ready' && childrenOf(n.Id) === b).length, 'the other two branches finished').toBe(2);
  expect(nodes.length, 'the seed, 3 + 6 generated nodes').toBe(1 + 3 + 6);
  expect(childCountProblems(nodes, b, d)).toEqual([]);
  expect(invalidNodeProblems(nodes)).toEqual([]);
  expect(await nodeCountOf(s.id)).toBe(await nodeRowsOf(s.id));

  const res = await getTree(s.api, tree.id);
  expect(res.status).toBe(200);
  expect(genericMessageProblems(nodeIn(res.json as { nodes: GenNodeDto[] }, failed[0]!.Id)?.error, "the failed parent's message")).toEqual([]);
  expect((await listTrees(s.api)).status, 'the app keeps serving').toBe(200);

  expect(acceptedProblems(await retryNode(s.api, tree.id, failed[0]!.Id), { projectedNodes: b, projectedCalls: 1 }, 'retrying the failed parent')).toEqual([]);
  await settle([tree.id]);
  const after = await nodesWithDepth(tree.id);
  expect(after.filter((n) => n.Origin === 'Generated').length, 'the full tree').toBe(fullSize(b, d).projectedNodes);
  expect(after.filter((n) => n.Status !== 'Ready').length, 'every node ready').toBe(0);
});

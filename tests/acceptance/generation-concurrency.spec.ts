// Generation under concurrency (SPEC.md, "Limits": 4 concurrent generation
// jobs per user; docs/verification.md, section 7; ASVS v5.0.0-2.3.4 and
// v5.0.0-15.4.2), against real Postgres. Calls in flight are measured from the
// fake Anthropic API's log: when each call arrived and when it ended.
import { ApiClient, describe, type ApiResult } from './support/api.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  acceptedProblems,
  childrenAnswer,
  claudeCalls,
  expandNode,
  fullSize,
  GENERATION,
  generatedNodes,
  inFlightAt,
  jobsOfTree,
  lazySize,
  maxInFlight,
  requestText,
  settle,
  startGeneration,
  userWithKey,
  waitFor,
} from './support/generation.ts';
import { randomUUID } from './support/ids.ts';
import type { Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import {
  capRefusalProblems,
  deleteTree,
  invariantProblems,
  mustCreateTree,
  NODE_CAP,
  nodeCountOf,
  nodeRowsOf,
  seedFillerTree,
  seedOf,
  type TreeDto,
} from './support/trees.ts';

/** N API clients for one user, each with its own connection, opened before the burst. */
async function clientsFor(s: Session, n: number): Promise<ApiClient[]> {
  return Promise.all(Array.from({ length: n }, () => ApiClient.create(s.ip, s.cookies)));
}

/** Fires every call at once (a shared barrier) and waits for all of them. */
async function burst(calls: (() => Promise<ApiResult>)[]): Promise<ApiResult[]> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const running = calls.map(async (call) => {
    await gate;
    return call();
  });
  release();
  return Promise.all(running);
}

test(`at most ${GENERATION.maxInFlightPerUser} Claude calls per user are in flight at once, a level's calls run in parallel up to that limit, and another user's generation is not held back`, async ({ browser }) => {
  test.setTimeout(150_000);
  const a = await userWithKey(browser);
  const b = await userWithKey(browser);
  // Two breadth-5 trees for A: 2 seed calls, then 10 level-2 calls, each taking 2.5 s.
  await scriptMessages(a.key, [], childrenAnswer(5, 'busy', 2_500));
  await scriptMessages(b.key, [], childrenAnswer(1, 'free'));
  const treesA = [await mustCreateTree(a.s.api, { breadth: 5, depth: 2 }), await mustCreateTree(a.s.api, { breadth: 5, depth: 2 })];
  const treeB = await mustCreateTree(b.s.api, { breadth: 1, depth: 1 });
  for (const t of treesA) expect(acceptedProblems(await startGeneration(a.s.api, t.id), fullSize(5, 2), "A's start")).toEqual([]);

  // Once A has 4 calls open, B starts.
  await waitFor(() => claudeCalls(a.key), (calls) => calls.filter((c) => c.closedAt === null).length >= GENERATION.maxInFlightPerUser, `${GENERATION.maxInFlightPerUser} of A's calls in flight`, 30_000, 100);
  const bStarted = Date.now();
  expect(acceptedProblems(await startGeneration(b.s.api, treeB.id), fullSize(1, 1), "B's start")).toEqual([]);
  const [bCall] = await waitFor(() => claudeCalls(b.key), (calls) => calls.length >= 1, "B's call", 10_000, 100);
  const bArrived = Date.parse(bCall!.at);
  expect(bArrived - bStarted, "B's call started within 3 s, while A was at its limit").toBeLessThan(3_000);

  await settle([...treesA.map((t) => t.id), treeB.id], 120_000);
  const callsA = await claudeCalls(a.key);
  expect(callsA.length, "A's calls").toBe(2 * fullSize(5, 2).projectedCalls);
  expect(maxInFlight(callsA), `the most of A's calls in flight at once`).toBe(GENERATION.maxInFlightPerUser);
  expect(inFlightAt(callsA, bArrived), "A's calls in flight when B's call arrived (B wasn't waiting for A)").toBe(GENERATION.maxInFlightPerUser);
  for (const t of treesA) expect((await generatedNodes(t.id)).length).toBe(fullSize(5, 2).projectedNodes);
  expect((await generatedNodes(treeB.id)).length).toBe(1);
});

test('at the quota boundary, simultaneous generation starts let exactly one through; the rest are refused with both numbers and call nothing', async ({ browser }) => {
  test.setTimeout(300_000);
  const N = 8;
  const [b, d] = [2, 2];
  const needed = fullSize(b, d).projectedNodes; // 6
  const users = await Promise.all([0, 1, 2].map(() => userWithKey(browser)));
  const problems: string[] = [];
  for (const [u, { s, key }] of users.entries()) {
    await scriptMessages(key, [], childrenAnswer(b, `race${u}`, 300));
    // N trees, each with a seed naming it, so a call can be traced to its tree.
    const trees: TreeDto[] = [];
    for (let k = 0; k < N; k++) trees.push(await mustCreateTree(s.api, { breadth: b, depth: d, seed: `A synthetic seed event <race tree ${randomUUID()}>.` }));
    await seedFillerTree(s.id, NODE_CAP - N - needed); // room for exactly one tree's generation
    for (let iteration = 0; iteration < 3; iteration++) {
      const label = `user ${u + 1}, iteration ${iteration + 1}`;
      if ((await nodeCountOf(s.id)) !== NODE_CAP - needed) problems.push(`${label}: setup: NodeCount ${await nodeCountOf(s.id)}, expected ${NODE_CAP - needed}`);
      const callsBefore = (await claudeCalls(key)).length;
      const clients = await clientsFor(s, N);
      const results = await burst(clients.map((c, k) => () => startGeneration(c, trees[k]!.id, { idempotencyKey: randomUUID() })));
      await Promise.all(clients.map((c) => c.dispose()));

      const winners = results.flatMap((r, k) => (r.status === 202 ? [k] : []));
      if (winners.length !== 1) problems.push(`${label}: ${winners.length} starts accepted (expected exactly 1): ${results.map((r) => r.status).join(', ')}`);
      for (const r of results.filter((r) => r.status !== 202)) {
        const p = capRefusalProblems(r, needed, 0);
        if (p.length) problems.push(`${label}: a refused start: ${p.join('; ')}`);
      }
      await settle(trees.map((t) => t.id));
      if ((await nodeCountOf(s.id)) !== NODE_CAP || (await nodeRowsOf(s.id)) !== NODE_CAP) problems.push(`${label}: NodeCount ${await nodeCountOf(s.id)}, rows ${await nodeRowsOf(s.id)} (expected ${NODE_CAP})`);
      problems.push(...(await invariantProblems(s.id)).map((p) => `${label}: ${p}`));
      const calls = (await claudeCalls(key)).slice(callsBefore);
      for (const [k, t] of trees.entries()) {
        const jobs = await jobsOfTree(t.id);
        const tracedCalls = calls.filter((c) => requestText(c.body).includes(seedOf(t).summary)).length;
        if (winners.includes(k)) continue;
        if (jobs.length) problems.push(`${label}: a refused tree has ${jobs.length} job(s)`);
        if (tracedCalls) problems.push(`${label}: a refused tree got ${tracedCalls} Claude call(s)`);
      }
      // Back to the boundary: delete the winner's tree (its seed and 6 nodes), then add a fresh tree (1 node).
      for (const k of winners) {
        const del = await deleteTree(s.api, trees[k]!.id);
        if (del.status !== 204) problems.push(`${label}: cleanup delete: ${describe(del)}`);
        trees[k] = await mustCreateTree(s.api, { breadth: b, depth: d, seed: `A synthetic seed event <race tree ${randomUUID()}>.` });
      }
    }
  }
  expect(problems).toEqual([]);
});

test('simultaneous expands of the same node create one job and one call', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const [b, d] = [2, 3];
  await scriptMessages(key, [], childrenAnswer(b, 'twice', 300));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d, generationMode: 'lazy' });
  expect(acceptedProblems(await startGeneration(s.api, tree.id), lazySize(b, d), 'lazy start')).toEqual([]);
  await settle([tree.id]);
  const leaves = (await generatedNodes(tree.id)).filter((n) => n.depth === 2);
  const problems: string[] = [];
  for (const [i, leaf] of leaves.slice(0, 3).entries()) {
    const callsBefore = (await claudeCalls(key)).length;
    const jobsBefore = (await jobsOfTree(tree.id)).length;
    const clients = await clientsFor(s, 6);
    const results = await burst(clients.map((c) => () => expandNode(c, tree.id, leaf.Id)));
    await Promise.all(clients.map((c) => c.dispose()));
    const accepted = results.filter((r) => r.status === 202).length;
    if (accepted !== 1) problems.push(`leaf ${i + 1}: ${accepted} expands accepted (expected 1): ${results.map((r) => r.status).join(', ')}`);
    if (results.some((r) => r.status !== 202 && r.status !== 409)) problems.push(`leaf ${i + 1}: unexpected statuses ${results.map((r) => r.status).join(', ')}`);
    await settle([tree.id]);
    if ((await jobsOfTree(tree.id)).length - jobsBefore !== 1) problems.push(`leaf ${i + 1}: ${(await jobsOfTree(tree.id)).length - jobsBefore} jobs created`);
    if ((await claudeCalls(key)).length - callsBefore !== 1) problems.push(`leaf ${i + 1}: ${(await claudeCalls(key)).length - callsBefore} calls made`);
    const children = (await generatedNodes(tree.id)).filter((n) => n.ParentId === leaf.Id).length;
    if (children !== b) problems.push(`leaf ${i + 1}: ${children} children (expected ${b})`);
  }
  expect(problems).toEqual([]);
  expect(await nodeCountOf(s.id)).toBe(await nodeRowsOf(s.id));
});

test('simultaneous starts with the same idempotency key create one set of jobs and all return the same result', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  const [b, d] = [2, 2];
  await scriptMessages(key, [], childrenAnswer(b, 'same', 300));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d });
  const idem = randomUUID();
  const clients = await clientsFor(s, 8);
  const results = await burst(clients.map((c) => () => startGeneration(c, tree.id, { idempotencyKey: idem })));
  await Promise.all(clients.map((c) => c.dispose()));
  for (const r of results) expect(acceptedProblems(r, fullSize(b, d), 'a start with the shared key')).toEqual([]);
  const jobs = await settle([tree.id]);
  expect(jobs.length, 'one set of jobs').toBe(fullSize(b, d).projectedCalls);
  expect((await claudeCalls(key)).length, 'one set of calls').toBe(fullSize(b, d).projectedCalls);
  expect((await generatedNodes(tree.id)).length).toBe(fullSize(b, d).projectedNodes);
});

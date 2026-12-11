// Edits and rerolls under concurrency (docs/verification.md, section 7: two
// edits of one node from the same version give one success and one 409),
// against real Postgres: simultaneous requests from separate connections,
// released together.
import { ApiClient, type ApiResult } from './support/api.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import { beforeRegeneration, editNode, editNodesWithDepth, generatedTree, mustFind, regenerationProblems, rerollNode, sizeOf } from './support/editing.ts';
import { childrenAnswer, claudeCalls, jobsOfTree, settle, userWithKey } from './support/generation.ts';
import type { Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import { invariantProblems } from './support/trees.ts';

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

const N = 6;

test(`${N} simultaneous edits of one node from the same version: exactly one is accepted, the rest get 409, and one regeneration runs`, async ({ browser }) => {
  test.setTimeout(150_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'race');
  const problems: string[] = [];
  for (const [round, a] of nodes.filter((n) => n.depth === 1).entries()) {
    await scriptMessages(key, [], childrenAnswer(2, `race.r${round}`));
    const before = await beforeRegeneration(tree.id, a.Id);
    const calls = (await claudeCalls(key)).length;
    const jobs = (await jobsOfTree(tree.id)).length;
    const clients = await clientsFor(s, N);
    const results = await burst(clients.map((c, k) => () => editNode(c, tree.id, a.Id, { version: 1, title: `Race ${round}.${k}` })));
    await Promise.all(clients.map((c) => c.dispose()));
    const winners = results.flatMap((r, k) => (r.status === 202 ? [k] : []));
    if (winners.length !== 1) problems.push(`round ${round}: ${winners.length} edits accepted (expected 1): ${results.map((r) => r.status).join(', ')}`);
    if (results.some((r) => r.status !== 202 && r.status !== 409)) problems.push(`round ${round}: unexpected statuses ${results.map((r) => r.status).join(', ')}`);
    await settle([tree.id]);
    const row = mustFind(await editNodesWithDepth(tree.id), a.Id);
    if (winners.length === 1 && row.Title !== `Race ${round}.${winners[0]}`) problems.push(`round ${round}: the node shows "${row.Title}", not the accepted edit's title`);
    if (Number(row.Version) !== 2) problems.push(`round ${round}: version ${row.Version} (expected 2: one edit)`);
    const newJobs = (await jobsOfTree(tree.id)).length - jobs;
    if (newJobs !== sizeOf(before.plan).projectedCalls) problems.push(`round ${round}: ${newJobs} jobs created (expected ${sizeOf(before.plan).projectedCalls})`);
    const newCalls = (await claudeCalls(key)).length - calls;
    if (newCalls !== sizeOf(before.plan).projectedCalls) problems.push(`round ${round}: ${newCalls} Claude calls (expected ${sizeOf(before.plan).projectedCalls})`);
    problems.push(...(await regenerationProblems(tree.id, a.Id, before, 'edit')).map((p) => `round ${round}: ${p}`));
  }
  expect(problems).toEqual([]);
  expect(await invariantProblems(s.id)).toEqual([]);
});

test(`${N} simultaneous rerolls of one node: exactly one is accepted, the rest get 409, and one regeneration runs`, async ({ browser }) => {
  test.setTimeout(150_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'rerace');
  const a = nodes.find((n) => n.depth === 1)!;
  await scriptMessages(key, [], childrenAnswer(2, 'rerace.new'));
  const before = await beforeRegeneration(tree.id, a.Id);
  const calls = (await claudeCalls(key)).length;
  const clients = await clientsFor(s, N);
  const results = await burst(clients.map((c) => () => rerollNode(c, tree.id, a.Id)));
  await Promise.all(clients.map((c) => c.dispose()));
  expect(results.filter((r) => r.status === 202).length, `accepted rerolls: ${results.map((r) => r.status).join(', ')}`).toBe(1);
  expect(results.filter((r) => r.status !== 202 && r.status !== 409).map((r) => r.status), 'the others are 409').toEqual([]);
  await settle([tree.id]);
  expect((await claudeCalls(key)).length - calls, 'one regeneration’s calls').toBe(sizeOf(before.plan).projectedCalls);
  expect(await regenerationProblems(tree.id, a.Id, before, 'reroll')).toEqual([]);
  expect(await invariantProblems(s.id)).toEqual([]);
});

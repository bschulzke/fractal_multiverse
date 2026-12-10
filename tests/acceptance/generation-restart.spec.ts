// The app killed mid-job and restarted (docs/verification.md, section 7,
// "Interrupted background operation"). Runs in its own Playwright project
// (app-restart), alone and on one worker, because it kills the app container
// that every other test uses.
//
// After a restart, every job left Running is detected as abandoned within 60
// seconds and resumed or rolled back. Either way: no job stays Queued or
// Running, no node stays pending or generating, every parent has none of a
// call's children or all of them, NodeCount equals the rows, and a parent
// whose children were lost shows status error (visible to the user), from
// which a retry completes the tree.
import { describe } from './support/api.ts';
import { killApp, startAppAndWait } from './support/compose.ts';
import { APP_URL } from './support/env.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  acceptedProblems,
  childCountProblems,
  childrenAnswer,
  claudeCalls,
  fullSize,
  GENERATION,
  invalidNodeProblems,
  jobsOfTree,
  nodesWithDepth,
  retryNode,
  settle,
  startGeneration,
  userWithKey,
  waitFor,
  type GenNodeDto,
  type JobRow,
} from './support/generation.ts';
import { ApiClient } from './support/api.ts';
import { expect, test } from './support/test.ts';
import { getTree, mustCreateTree, nodeCountOf, nodeRowsOf, type TreeDto } from './support/trees.ts';

// One worker (scripts/run-all.mjs) runs these one at a time; each test runs
// and reports on its own, even after another fails.

/** After a restart: waits for the abandoned work to resolve, then checks the tree is whole and its status visible. */
async function afterRestartProblems(api: ApiClient, userId: string, tree: TreeDto, b: number, d: number): Promise<string[]> {
  const problems: string[] = [];
  let jobs: JobRow[];
  try {
    jobs = await settle([tree.id], GENERATION.abandonedJobSeconds * 1000);
  } catch (e) {
    return [`abandoned work was not resolved within ${GENERATION.abandonedJobSeconds} s of the restart: ${(e as Error).message}`];
  }
  const nodes = await nodesWithDepth(tree.id);
  problems.push(...childCountProblems(nodes, b, d), ...invalidNodeProblems(nodes));
  for (const n of nodes) if (n.Status === 'Pending' || n.Status === 'Generating') problems.push(`node at depth ${n.depth} is still ${n.Status}`);
  const childCount = (id: string) => nodes.filter((c) => c.ParentId === id).length;
  for (const n of nodes) {
    if (n.depth < d && childCount(n.Id) === 0 && n.Status !== 'Error') problems.push(`node at depth ${n.depth} lost its children but shows ${n.Status}, not Error`);
  }
  if ((await nodeCountOf(userId)) !== (await nodeRowsOf(userId))) problems.push('NodeCount differs from the node rows');
  if (jobs.some((j) => j.Status === 'Running' || j.Status === 'Queued')) problems.push('a job is still queued or running');
  // The status is visible to the user through the API.
  const res = await getTree(api, tree.id);
  if (res.status !== 200) return [...problems, `opening the tree after the restart: ${describe(res)}`];
  const shown = (res.json as { nodes: GenNodeDto[] }).nodes;
  for (const n of nodes) {
    const dto = shown.find((x) => x.id === n.Id);
    if (!dto) problems.push(`node ${n.Id} is missing from the API`);
    else if (dto.status !== n.Status.toLowerCase()) problems.push(`node ${n.Id}: the API shows ${dto.status}, the database ${n.Status}`);
  }
  return problems;
}

/** Retries every node in error until none is left (each retry is followed by settling), and returns the final node count. */
async function retryUntilComplete(api: ApiClient, tree: TreeDto): Promise<string[]> {
  const problems: string[] = [];
  for (let round = 0; round < 5; round++) {
    const failed = (await nodesWithDepth(tree.id)).filter((n) => n.Status === 'Error');
    if (failed.length === 0) break;
    for (const n of failed) {
      const res = await retryNode(api, tree.id, n.Id);
      if (res.status !== 202) problems.push(`retrying a node in error after the restart: ${describe(res)}`);
    }
    await settle([tree.id]);
  }
  return problems;
}

test('a job whose Claude call is in flight when the app is killed is detected as abandoned after the restart, resumed or rolled back, and never left half-written', async ({ browser }) => {
  test.setTimeout(300_000);
  const { s, key } = await userWithKey(browser);
  const [b, d] = [2, 2];
  await scriptMessages(key, [], childrenAnswer(b, 'restart', 4_000));
  const tree = await mustCreateTree(s.api, { breadth: b, depth: d });
  expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(b, d), 'starting generation')).toEqual([]);
  await waitFor(() => claudeCalls(key), (c) => c.length >= 1 && c[0]!.closedAt === null, "the seed's call in flight");
  expect((await jobsOfTree(tree.id)).map((j) => j.Status), 'the job is running when the app is killed').toContain('Running');

  await killApp();
  await startAppAndWait(`${APP_URL}/api/health`);
  const api = await ApiClient.create(s.ip, s.cookies);
  expect(await afterRestartProblems(api, s.id, tree, b, d)).toEqual([]);
  expect(await retryUntilComplete(api, tree)).toEqual([]);
  const nodes = await nodesWithDepth(tree.id);
  expect(nodes.filter((n) => n.Origin === 'Generated').length, 'the tree completes').toBe(fullSize(b, d).projectedNodes);
  expect(nodes.filter((n) => n.Status !== 'Ready').length, 'every node ready').toBe(0);
});

for (const killAfterMs of [400, 900, 1_500]) {
  test(`killing the app ${killAfterMs} ms into a 13-call generation never leaves the tree half-written, and it can be completed`, async ({ browser }) => {
    test.setTimeout(300_000);
    const { s, key } = await userWithKey(browser);
    const [b, d] = [3, 3];
    await scriptMessages(key, [], childrenAnswer(b, `kill${killAfterMs}`, 250));
    const tree = await mustCreateTree(s.api, { breadth: b, depth: d });
    expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(b, d), 'starting generation')).toEqual([]);
    await waitFor(() => claudeCalls(key), (c) => c.length >= 1, 'the first call');
    await new Promise((r) => setTimeout(r, killAfterMs));
    await killApp();
    await startAppAndWait(`${APP_URL}/api/health`);
    const api = await ApiClient.create(s.ip, s.cookies);
    expect(await afterRestartProblems(api, s.id, tree, b, d)).toEqual([]);
    expect(await retryUntilComplete(api, tree)).toEqual([]);
    const nodes = await nodesWithDepth(tree.id);
    expect(nodes.filter((n) => n.Origin === 'Generated').length, 'the tree completes').toBe(fullSize(b, d).projectedNodes);
    expect(childCountProblems(nodes, b, d)).toEqual([]);
    expect(await nodeCountOf(s.id)).toBe(await nodeRowsOf(s.id));
  });
}

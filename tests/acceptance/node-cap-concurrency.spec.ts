// Concurrency at the node cap (docs/verification.md, section 7; ASVS
// v5.0.0-2.3.4 and v5.0.0-15.4.2), against real Postgres. Each case fires N
// requests at once, each from its own HTTP connection, and repeats over
// several iterations because races are probabilistic. Requests are spread
// over several users so none reaches the per-user rate limit (60 a minute).
import { ApiClient, describe, type ApiResult } from './support/api.ts';
import type { Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import {
  activatedUser,
  addChild,
  capRefusalProblems,
  createTree,
  deleteNode,
  deleteTree,
  invariantProblems,
  mustCreateTree,
  NODE_CAP,
  nodeCountOf,
  nodeRowsOf,
  nodesOfTree,
  removeLeavesDirectly,
  seedFillerTree,
  seedOf,
  treeRow,
  treesOf,
  treeSettings,
} from './support/trees.ts';

const N = 10;

/** N API clients for one user, each with its own connection, opened before the burst. */
async function clientsFor(s: Session, n: number): Promise<ApiClient[]> {
  return Promise.all(Array.from({ length: n }, () => ApiClient.create(s.ip, s.cookies)));
}

/** Fires every call at once and waits for all of them. */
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

test(`${N} simultaneous custom-node additions with room for one more node produce exactly one success`, async ({ browser }) => {
  test.setTimeout(240_000);
  const users = await Promise.all([0, 1, 2, 3].map(() => activatedUser(browser)));
  const problems: string[] = [];
  for (const [i, s] of users.entries()) {
    const tree = await mustCreateTree(s.api, { depth: 2 });
    // The filler tree plus this tree's seed bring the account to cap − 1.
    const filler = await seedFillerTree(s.id, NODE_CAP - 2, { depth: 2 });
    // Half the requests add under one tree, half under the other.
    const parents = Array.from({ length: N }, (_, k) =>
      k % 2 === 0 ? { treeId: tree.id, nodeId: seedOf(tree).id } : { treeId: filler.treeId, nodeId: filler.seedId },
    );
    for (let iteration = 0; iteration < 2; iteration++) {
      const label = `user ${i + 1}, iteration ${iteration + 1}`;
      expect(await nodeCountOf(s.id), `${label}: setup at cap − 1`).toBe(NODE_CAP - 1);
      const clients = await clientsFor(s, N);
      const results = await burst(clients.map((c, k) => () => addChild(c, parents[k]!.treeId, parents[k]!.nodeId, { title: `Race ${k}` })));
      await Promise.all(clients.map((c) => c.dispose()));

      const wins = results.filter((r) => r.status === 201);
      if (wins.length !== 1) problems.push(`${label}: ${wins.length} additions succeeded (expected exactly 1): ${results.map((r) => r.status).join(', ')}`);
      for (const r of results.filter((r) => r.status !== 201)) {
        const p = capRefusalProblems(r, 1, 0);
        if (p.length) problems.push(`${label}: a losing request: ${p.join('; ')}`);
      }
      const count = await nodeCountOf(s.id);
      const rows = await nodeRowsOf(s.id);
      if (count !== NODE_CAP || rows !== NODE_CAP) problems.push(`${label}: NodeCount ${count}, rows ${rows} (expected ${NODE_CAP} for both)`);
      problems.push(...(await invariantProblems(s.id)).map((p) => `${label}: ${p}`));

      // Back to cap − 1 for the next iteration.
      await removeLeavesDirectly(
        s.id,
        wins.map((w) => (w.json as { id: string }).id),
      );
    }
  }
  expect(problems).toEqual([]);
});

test(`${N} simultaneous tree creations with room for one more node produce exactly one tree`, async ({ browser }) => {
  test.setTimeout(240_000);
  const users = await Promise.all([0, 1, 2].map(() => activatedUser(browser)));
  const problems: string[] = [];
  for (const [i, s] of users.entries()) {
    await seedFillerTree(s.id, NODE_CAP - 1);
    for (let iteration = 0; iteration < 2; iteration++) {
      const label = `user ${i + 1}, iteration ${iteration + 1}`;
      const treesBefore = (await treesOf(s.id)).length;
      const clients = await clientsFor(s, N);
      const results = await burst(clients.map((c, k) => () => createTree(c, treeSettings({ title: `Race tree ${k}` }))));
      await Promise.all(clients.map((c) => c.dispose()));

      const wins = results.filter((r) => r.status === 201);
      if (wins.length !== 1) problems.push(`${label}: ${wins.length} trees created (expected exactly 1): ${results.map((r) => r.status).join(', ')}`);
      for (const r of results.filter((r) => r.status !== 201)) {
        const p = capRefusalProblems(r, 1, 0);
        if (p.length) problems.push(`${label}: a losing request: ${p.join('; ')}`);
      }
      const treesAfter = (await treesOf(s.id)).length;
      if (treesAfter !== treesBefore + wins.length) problems.push(`${label}: ${treesAfter - treesBefore} trees rows added for ${wins.length} successes`);
      const count = await nodeCountOf(s.id);
      const rows = await nodeRowsOf(s.id);
      if (count !== NODE_CAP || rows !== NODE_CAP) problems.push(`${label}: NodeCount ${count}, rows ${rows} (expected ${NODE_CAP} for both)`);
      problems.push(...(await invariantProblems(s.id)).map((p) => `${label}: ${p}`));

      // Back to cap − 1: delete the new tree over HTTP.
      for (const w of wins) {
        const del = await deleteTree(s.api, (w.json as { id: string }).id);
        if (del.status !== 204) problems.push(`${label}: cleanup delete got ${describe(del)}`);
      }
    }
  }
  expect(problems).toEqual([]);
});

test('simultaneous tree deletions, node deletions and node additions leave NodeCount equal to the node rows', async ({ browser }) => {
  test.setTimeout(240_000);
  const users = await Promise.all([0, 1, 2].map(() => activatedUser(browser)));
  const problems: string[] = [];
  for (const [i, s] of users.entries()) {
    for (let iteration = 0; iteration < 2; iteration++) {
      const label = `user ${i + 1}, iteration ${iteration + 1}`;
      // Three trees of 20 nodes (a seed and 19 children), depth setting 2 so the children can take children.
      const trees = await Promise.all([0, 1, 2].map(() => seedFillerTree(s.id, 20, { depth: 2 })));
      const childrenOf = async (treeId: string) => (await nodesOfTree(treeId)).filter((n) => n.ParentId !== null).map((n) => n.Id);
      const [c0, c1, c2] = await Promise.all(trees.map((t) => childrenOf(t.treeId)));
      const [t0, t1, t2] = trees as [(typeof trees)[0], (typeof trees)[0], (typeof trees)[0]];

      const calls: { label: string; ok: number[]; call: (c: ApiClient) => Promise<ApiResult> }[] = [
        // Delete trees 0 and 1 while nodes are added to them.
        { label: 'delete tree 0', ok: [204], call: (c) => deleteTree(c, t0.treeId) },
        { label: 'delete tree 1', ok: [204], call: (c) => deleteTree(c, t1.treeId) },
        { label: 'add to tree 0 seed', ok: [201, 404], call: (c) => addChild(c, t0.treeId, t0.seedId, { title: 'Racing add' }) },
        { label: 'add under a tree 0 child', ok: [201, 404], call: (c) => addChild(c, t0.treeId, c0![0]!, { title: 'Racing add' }) },
        { label: 'add to tree 1 seed', ok: [201, 404], call: (c) => addChild(c, t1.treeId, t1.seedId, { title: 'Racing add' }) },
        { label: 'add under a tree 1 child', ok: [201, 404], call: (c) => addChild(c, t1.treeId, c1![1]!, { title: 'Racing add' }) },
        // In tree 2: delete nodes while children are added under them, and add elsewhere.
        { label: 'delete a tree 2 child', ok: [204], call: (c) => deleteNode(c, t2.treeId, c2![0]!) },
        { label: 'add under that child', ok: [201, 404], call: (c) => addChild(c, t2.treeId, c2![0]!, { title: 'Racing add' }) },
        { label: 'delete another tree 2 child', ok: [204], call: (c) => deleteNode(c, t2.treeId, c2![1]!) },
        { label: 'add under that one too', ok: [201, 404], call: (c) => addChild(c, t2.treeId, c2![1]!, { title: 'Racing add' }) },
        { label: 'add to tree 2 seed', ok: [201], call: (c) => addChild(c, t2.treeId, t2.seedId, { title: 'Racing add' }) },
        { label: 'add under a surviving tree 2 child', ok: [201], call: (c) => addChild(c, t2.treeId, c2![2]!, { title: 'Racing add' }) },
      ];
      const clients = await clientsFor(s, calls.length);
      const results = await burst(calls.map((x, k) => () => x.call(clients[k]!)));
      await Promise.all(clients.map((c) => c.dispose()));

      results.forEach((r, k) => {
        if (!calls[k]!.ok.includes(r.status)) problems.push(`${label}: ${calls[k]!.label}: expected ${calls[k]!.ok.join(' or ')}, got ${describe(r)}`);
      });
      for (const t of [t0, t1]) {
        if (await treeRow(t.treeId)) problems.push(`${label}: a deleted tree is still there`);
        if ((await nodesOfTree(t.treeId)).length) problems.push(`${label}: a deleted tree still has node rows`);
      }
      const count = await nodeCountOf(s.id);
      const rows = await nodeRowsOf(s.id);
      if (count !== rows) problems.push(`${label}: NodeCount is ${count} but there are ${rows} node rows`);
      problems.push(...(await invariantProblems(s.id)).map((p) => `${label}: ${p}`));
      await deleteTree(s.api, t2.treeId);
    }
  }
  expect(problems).toEqual([]);
});

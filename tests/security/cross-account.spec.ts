// ASVS v5.0.0-8.2.2: user B calls every owner-only endpoint with user A's
// account, tree and node IDs and gets 404, exactly as for IDs that don't
// exist. Node routes are also tried through B's own tree with A's node.
// A's rows are byte-for-byte unchanged afterwards.
import { describe } from '../acceptance/support/api.ts';
import { accountSnapshot, seedJobs } from '../acceptance/support/db.ts';
import { newValidKey } from '../acceptance/support/fake-anthropic.ts';
import { signIn } from '../acceptance/support/session.ts';
import { activatedUser, addChild, mustCreateTree, seedOf, type NodeDto } from '../acceptance/support/trees.ts';
import { expect, test } from '../acceptance/support/test.ts';
import { matrix, pathFor, type RouteIds } from './authorization-matrix.ts';

test("another user gets 404 for every key, tree and node operation on data that isn't theirs, and changes nothing", async ({ browser }) => {
  const a = await signIn(browser);
  const b = await activatedUser(browser); // activated, so a refusal can't be "no key" instead of "not found"
  const aKey = await newValidKey();
  const put = await a.api.putKey(a.id, aKey);
  expect(put.status, `A registering a key: got ${describe(put)}`).toBe(200);
  const aTree = await mustCreateTree(a.api, { depth: 2 });
  const child = await addChild(a.api, aTree.id, seedOf(aTree).id, { title: "A's custom node" });
  expect(child.status, `A adding a custom node: got ${describe(child)}`).toBe(201);
  const aNode = (child.json as NodeDto).id;
  const bTree = await mustCreateTree(b.api, { depth: 2 });
  // Finished jobs only: a queued one would be claimed by the generation worker
  // and change A's rows on its own, whatever B does.
  await seedJobs(a.id, ['Done', 'Failed']);
  const before = await accountSnapshot(a.id);

  const failures: string[] = [];
  const ownerEntries = matrix.filter((e) => e.access === 'owner');
  expect(ownerEntries.length).toBeGreaterThan(0);
  for (const entry of ownerEntries) {
    const targets: [Partial<RouteIds>, string][] = [
      [{ accountId: a.id, treeId: aTree.id, nodeId: aNode }, "A's data"],
      [{ accountId: a.id, treeId: aTree.id, nodeId: seedOf(aTree).id }, "A's tree and seed node"],
      [{}, 'IDs that do not exist'],
    ];
    if (entry.route.includes('{nodeId')) targets.push([{ treeId: bTree.id, nodeId: aNode }, "A's node through B's own tree"]);
    for (const [ids, label] of targets) {
      const res = await b.api.call(entry.method, pathFor(entry, ids), entry.body?.({ validKey: await newValidKey() }));
      if (res.status !== 404) failures.push(`B: ${entry.method} ${entry.route} on ${label}: expected 404, got ${describe(res)}`);
      for (const secret of [aTree.title, a.email]) {
        if (res.text.includes(secret)) failures.push(`B: ${entry.method} ${entry.route} on ${label}: the response shows A's data`);
      }
    }
  }
  expect(failures, 'calls by B that did not answer 404').toEqual([]);
  expect(await accountSnapshot(a.id), "A's rows after B's attempts").toBe(before);
});

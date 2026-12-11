// ASVS v5.0.0-8.2.2: user B calls every owner-only endpoint with user A's
// account, tree and node IDs and gets 404, exactly as for IDs that don't
// exist. Node routes are also tried through B's own tree with A's node.
// A's rows are byte-for-byte unchanged afterwards.
//
// "User B" is as many fresh accounts as the calls need (B1, B2, ...). The API
// allows each user 60 requests a minute (api-rate-limit.spec.ts), and this
// test makes more calls than that, more with every owner-only route added.
// So no B makes more than BUDGET_PER_B requests in all, counting its own
// setup, and every call still has to answer 404: a 429 fails the test.
import { describe } from '../acceptance/support/api.ts';
import { accountSnapshot, seedJobs } from '../acceptance/support/db.ts';
import { newValidKey } from '../acceptance/support/fake-anthropic.ts';
import { signIn, type Session } from '../acceptance/support/session.ts';
import {
  activatedUser,
  addChild,
  mustCreateTree,
  RATE_LIMIT_PER_MINUTE,
  seedOf,
  type NodeDto,
  type TreeDto,
} from '../acceptance/support/trees.ts';
import { expect, test } from '../acceptance/support/test.ts';
import { matrix, pathFor, type MatrixEntry, type RouteIds } from './authorization-matrix.ts';

/** Requests one B may make in all, setup included: well under the per-user limit. */
const BUDGET_PER_B = RATE_LIMIT_PER_MINUTE - 10;
/**
 * A B's setup: signing in and registering a key, with the same allowance of
 * 5 requests as api-rate-limit.spec.ts (the client app loads /api/me on its
 * own), plus creating B's own tree.
 */
const SETUP_CALLS_PER_B = 5 + 1;
const CALLS_PER_B = BUDGET_PER_B - SETUP_CALLS_PER_B;

interface CallerB {
  name: string;
  session: Session;
  tree: TreeDto;
}

interface Attempt {
  entry: MatrixEntry;
  label: string;
  ids: (b: CallerB) => Partial<RouteIds>;
}

test("another user gets 404 for every key, tree and node operation on data that isn't theirs, and changes nothing", async ({ browser }) => {
  const a = await signIn(browser);
  const aKey = await newValidKey();
  const put = await a.api.putKey(a.id, aKey);
  expect(put.status, `A registering a key: got ${describe(put)}`).toBe(200);
  const aTree = await mustCreateTree(a.api, { depth: 2 });
  const child = await addChild(a.api, aTree.id, seedOf(aTree).id, { title: "A's custom node" });
  expect(child.status, `A adding a custom node: got ${describe(child)}`).toBe(201);
  const aNode = (child.json as NodeDto).id;

  const ownerEntries = matrix.filter((e) => e.access === 'owner');
  expect(ownerEntries.length).toBeGreaterThan(0);
  const attempts: Attempt[] = [];
  for (const entry of ownerEntries) {
    attempts.push(
      { entry, label: "A's data", ids: () => ({ accountId: a.id, treeId: aTree.id, nodeId: aNode }) },
      { entry, label: "A's tree and seed node", ids: () => ({ accountId: a.id, treeId: aTree.id, nodeId: seedOf(aTree).id }) },
      { entry, label: 'IDs that do not exist', ids: () => ({}) },
    );
    if (entry.route.includes('{nodeId')) {
      attempts.push({ entry, label: "A's node through B's own tree", ids: (b) => ({ treeId: b.tree.id, nodeId: aNode }) });
    }
  }

  // Each B is activated, so a refusal can't be "no key" instead of "not found",
  // and has its own tree for the node routes.
  const bs: CallerB[] = [];
  for (let i = 0; i < Math.ceil(attempts.length / CALLS_PER_B); i++) {
    const session = await activatedUser(browser);
    bs.push({ name: `B${i + 1}`, session, tree: await mustCreateTree(session.api, { depth: 2 }) });
  }
  // Finished jobs only: a queued one would be claimed by the generation worker
  // and change A's rows on its own, whatever B does.
  await seedJobs(a.id, ['Done', 'Failed']);
  const before = await accountSnapshot(a.id);

  const failures: string[] = [];
  for (const [i, { entry, label, ids }] of attempts.entries()) {
    const b = bs[Math.floor(i / CALLS_PER_B)]!;
    const res = await b.session.api.call(entry.method, pathFor(entry, ids(b)), entry.body?.({ validKey: await newValidKey() }));
    if (res.status !== 404) failures.push(`${b.name}: ${entry.method} ${entry.route} on ${label}: expected 404, got ${describe(res)}`);
    for (const secret of [aTree.title, a.email]) {
      if (res.text.includes(secret)) failures.push(`${b.name}: ${entry.method} ${entry.route} on ${label}: the response shows A's data`);
    }
  }
  expect(failures, 'calls by B that did not answer 404').toEqual([]);
  expect(await accountSnapshot(a.id), "A's rows after B's attempts").toBe(before);
});

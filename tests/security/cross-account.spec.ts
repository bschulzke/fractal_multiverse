// ASVS v5.0.0-8.2.2: user B calls every owner-only endpoint with user A's
// account ID and gets 404, exactly as for an account that doesn't exist.
// A's rows are byte-for-byte unchanged afterwards.
import { describe } from '../acceptance/support/api.ts';
import { accountSnapshot, seedJobs } from '../acceptance/support/db.ts';
import { newValidKey } from '../acceptance/support/fake-anthropic.ts';
import { randomUUID } from '../acceptance/support/ids.ts';
import { signIn } from '../acceptance/support/session.ts';
import { expect, test } from '../acceptance/support/test.ts';
import { matrix, pathFor } from './authorization-matrix.ts';

test("another user gets 404 for every key operation on an account that isn't theirs, and changes nothing", async ({ browser }) => {
  const a = await signIn(browser);
  const b = await signIn(browser);
  const aKey = await newValidKey();
  const put = await a.api.putKey(a.id, aKey);
  expect(put.status, `A registering a key: got ${describe(put)}`).toBe(200);
  await seedJobs(a.id, ['Queued', 'Done']);
  const before = await accountSnapshot(a.id);

  const failures: string[] = [];
  const ownerEntries = matrix.filter((e) => e.access === 'owner');
  expect(ownerEntries.length).toBeGreaterThan(0);
  for (const entry of ownerEntries) {
    for (const [target, label] of [
      [a.id, "A's account"],
      [randomUUID(), 'an account that does not exist'],
    ] as const) {
      const path = pathFor(entry, target);
      const res = await b.api.call(entry.method, path, entry.body?.({ validKey: await newValidKey() }));
      if (res.status !== 404) failures.push(`B: ${entry.method} on ${label}: expected 404, got ${describe(res)}`);
    }
  }
  expect(failures, 'calls by B that did not answer 404').toEqual([]);
  expect(await accountSnapshot(a.id), "A's rows after B's attempts").toBe(before);
});

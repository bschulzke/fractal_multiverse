// The per-user API rate limit: 60 requests a minute (SPEC.md, "Limits";
// ASVS v5.0.0-2.4.1). Over the limit the API answers 429 with a Retry-After
// header and a generic message. The limit is per user, not per client IP, and
// lifts again once the minute has passed.
//
// Every authenticated API request counts. Signing in may make a request or two
// of its own (the client app loads /api/me), so the test allows for up to 5
// requests it didn't make: no 429 within its first 55 requests, and a 429 by
// its 61st.
import { ApiClient, describe, type ApiResult } from '../acceptance/support/api.ts';
import { expect, test } from '../acceptance/support/test.ts';
import { activatedUser, listTrees, RATE_LIMIT_PER_MINUTE } from '../acceptance/support/trees.ts';

const SLACK = 5;

test('a user is limited to 60 API requests a minute, per user rather than per IP, and the limit lifts after a minute', async ({ browser }) => {
  test.setTimeout(240_000);
  const a = await activatedUser(browser);
  const b = await activatedUser(browser);
  // B calls from A's client IP, so a per-IP limit would wrongly catch B too.
  const bFromAsIp = await ApiClient.create(a.ip, b.cookies);

  const statuses: number[] = [];
  let first429: ApiResult | undefined;
  for (let i = 0; i < RATE_LIMIT_PER_MINUTE + 5; i++) {
    const res = await listTrees(a.api);
    statuses.push(res.status);
    if (res.status === 429 && !first429) first429 = res;
  }
  const firstIndex = statuses.indexOf(429) + 1; // 1-based; 0 when there was none
  const startedAt = Date.now();

  expect(
    statuses.slice(0, RATE_LIMIT_PER_MINUTE - SLACK).filter((s) => s === 429),
    `429s within A's first ${RATE_LIMIT_PER_MINUTE - SLACK} requests (statuses: ${statuses.join(',')})`,
  ).toEqual([]);
  expect(firstIndex, `A's first 429 should come by request ${RATE_LIMIT_PER_MINUTE + 1} (statuses: ${statuses.join(',')})`).toBeGreaterThan(0);
  expect(firstIndex).toBeLessThanOrEqual(RATE_LIMIT_PER_MINUTE + 1);
  expect(statuses.slice(firstIndex - 1).every((s) => s === 429), 'every request after the first 429 is also refused').toBe(true);

  const retryAfter = Number(first429!.headers['retry-after']);
  expect(retryAfter, 'Retry-After, in seconds, between 1 and 60').toBeGreaterThanOrEqual(1);
  expect(retryAfter).toBeLessThanOrEqual(60);
  expect(first429!.text, 'a generic message').not.toMatch(/\n\s+at |Exception|Npgsql/);

  const other = await listTrees(bFromAsIp);
  expect(other.status, `another user from the same IP while A is limited: got ${describe(other)}`).toBe(200);

  // Wait out the minute (measured from A's last request) and A can call again.
  await new Promise((r) => setTimeout(r, Math.max(0, 61_000 - (Date.now() - startedAt))));
  const after = await listTrees(a.api);
  expect(after.status, `A, a minute later: got ${describe(after)}`).toBe(200);
});


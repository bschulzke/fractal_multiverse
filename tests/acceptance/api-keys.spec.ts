// Registering, reading, replacing and deleting an Anthropic API key
// (SPEC.md, "Registering a key" and "Handling rules").
//
// API contract used here:
//   GET    /api/accounts/{accountId}/api-key  -> 200 { hint, validatedAt } | 404 when there is none
//   PUT    /api/accounts/{accountId}/api-key  { "key": "sk-ant-…" } -> 200 { hint, validatedAt }
//            400 the Anthropic API rejected the key; 409 the key is on another account;
//            502 the Anthropic API failed
//   DELETE /api/accounts/{accountId}/api-key  -> 204
import { describe, type ApiResult } from './support/api.ts';
import {
  apiKeyOf,
  apiKeysWithCiphertext,
  apiKeysWithHash,
  expectedKeyHash,
  jobStatuses,
  seedJobs,
  userById,
} from './support/db.ts';
import { newValidKey, registerFakeKey, requestsWithKey } from './support/fake-anthropic.ts';
import { newFixtureKey } from './support/ids.ts';
import { signIn, type Session } from './support/session.ts';
import { expect, test } from './support/test.ts';

const last4 = (key: string) => key.slice(-4);

function expectStatus(res: ApiResult, status: number, what: string) {
  expect(res.status, `${what}: got ${describe(res)}`).toBe(status);
}

async function registerKey(session: Session, key: string) {
  const res = await session.api.putKey(session.id, key);
  expectStatus(res, 200, 'registering a valid key');
  return res;
}

/** No stack trace, exception name or SQL in an error response (ASVS v5.0.0-16.5.1). */
function expectGenericError(res: ApiResult) {
  expect(res.text).not.toMatch(/\n\s+at |Exception|Npgsql|SELECT |INSERT /);
}

test('a valid key is stored as an HMAC, a ciphertext and a 4-character hint, and activates the account', async ({ browser }) => {
  const session = await signIn(browser);
  const key = await newValidKey();
  const before = Date.now();

  const res = await registerKey(session, key);
  expect(res.json).toMatchObject({ hint: last4(key) });
  expect(Date.parse((res.json as { validatedAt: string }).validatedAt)).toBeGreaterThanOrEqual(before - 60_000);

  const row = await apiKeyOf(session.id);
  expect(row, 'an api_keys row for the account').toBeDefined();
  expect(row!.KeyHint).toBe(last4(key));
  expect(row!.KeyHash.equals(expectedKeyHash(key)), 'KeyHash is HMAC-SHA256(ApiKeys:HmacSecret, key)').toBe(true);
  expect(row!.EncryptedKey.length, 'an encrypted key is stored').toBeGreaterThan(0);
  expect(row!.EncryptedKey, 'the stored key is encrypted').not.toContain(key);
  expect(row!.EncryptedKey).not.toContain(key.slice('sk-ant-FIXTURE-'.length));
  expect(row!.EncryptedKey).not.toContain(Buffer.from(key).toString('base64'));

  const user = await userById(session.id);
  expect(user!.ActivatedAt, 'activatedAt is set by the first valid key').not.toBeNull();
});

test('the server checks a new key with one models-list request to the Anthropic API', async ({ browser }) => {
  const session = await signIn(browser);
  const key = await newValidKey();
  await registerKey(session, key);

  const seen = await requestsWithKey(key);
  expect(seen.map((r) => `${r.method} ${r.path}`), 'requests the fake Anthropic API received with this key').toEqual(['GET /v1/models']);
  expect(seen[0]!.anthropicVersion, 'the anthropic-version header').toBeTruthy();
});

test('a key the Anthropic API rejects is refused, and nothing is stored', async ({ browser }) => {
  const session = await signIn(browser);
  const key = newFixtureKey(); // unknown to the fake, so it answers 401

  const res = await session.api.putKey(session.id, key);
  expectStatus(res, 400, 'registering a rejected key');
  expectGenericError(res);
  expect(await requestsWithKey(key), 'the key was checked with the Anthropic API').toHaveLength(1);
  expect(await apiKeyOf(session.id)).toBeUndefined();
  expect((await userById(session.id))!.ActivatedAt).toBeNull();
});

test('when the Anthropic API fails, registration fails with a generic error and nothing is stored', async ({ browser }) => {
  const session = await signIn(browser);
  const key = newFixtureKey();
  await registerFakeKey(key, 'server-error');

  const res = await session.api.putKey(session.id, key);
  expectStatus(res, 502, 'registering while the Anthropic API returns 500');
  expectGenericError(res);
  expect(await apiKeyOf(session.id)).toBeUndefined();
  expect((await userById(session.id))!.ActivatedAt).toBeNull();
});

test("a key that is already on another account is refused, without revealing that account", async ({ browser }) => {
  const owner = await signIn(browser);
  const other = await signIn(browser);
  const key = await newValidKey();
  await registerKey(owner, key);
  const ownerRow = await apiKeyOf(owner.id);

  const res = await other.api.putKey(other.id, key);
  expectStatus(res, 409, 'registering a key that another account holds');
  expect(res.text).not.toContain(owner.email);
  expect(res.text).not.toContain(owner.id);
  expect(await apiKeyOf(other.id), 'nothing stored for the second account').toBeUndefined();
  expect((await userById(other.id))!.ActivatedAt).toBeNull();
  expect(await apiKeyOf(owner.id), "the first account's key is unchanged").toEqual(ownerRow);
});

test('reading the key returns only its hint, never the key, hash or ciphertext', async ({ browser }) => {
  const session = await signIn(browser);
  expectStatus(await session.api.getKey(session.id), 404, 'reading the key before one is registered');

  const key = await newValidKey();
  await registerKey(session, key);
  const row = await apiKeyOf(session.id);

  const res = await session.api.getKey(session.id);
  expectStatus(res, 200, 'reading the registered key');
  expect(res.json).toMatchObject({ hint: last4(key) });
  const fields = Object.keys(res.json as object);
  expect(fields.filter((f) => /^(api)?key$|hash|encrypt|cipher|secret/i.test(f)), 'no key, hash or ciphertext fields').toEqual([]);
  expect(res.text).not.toContain(row!.EncryptedKey);
  expect(res.text).not.toContain(row!.KeyHash.toString('hex'));
  expect(res.text).not.toContain(row!.KeyHash.toString('base64'));
  expect(res.text).not.toContain(key.slice('sk-ant-FIXTURE-'.length));
});

test('replacing a key stores the new one and removes the old hash and ciphertext', async ({ browser }) => {
  const session = await signIn(browser);
  const oldKey = await newValidKey();
  const newKey = await newValidKey();
  await registerKey(session, oldKey);
  const oldRow = (await apiKeyOf(session.id))!;

  const res = await session.api.putKey(session.id, newKey);
  expectStatus(res, 200, 'replacing the key');
  expect(res.json).toMatchObject({ hint: last4(newKey) });

  const row = (await apiKeyOf(session.id))!;
  expect(row.KeyHint).toBe(last4(newKey));
  expect(row.KeyHash.equals(expectedKeyHash(newKey))).toBe(true);
  expect(await apiKeysWithHash(expectedKeyHash(oldKey)), 'no row keeps the old hash').toHaveLength(0);
  expect(await apiKeysWithCiphertext(oldRow.EncryptedKey), 'no row keeps the old ciphertext').toHaveLength(0);

  // The old key is really gone: another account can now register it.
  const other = await signIn(browser);
  expectStatus(await other.api.putKey(other.id, oldKey), 200, 'another account registering the replaced key');
});

test('a replacement key the Anthropic API rejects leaves the current key in place', async ({ browser }) => {
  const session = await signIn(browser);
  await registerKey(session, await newValidKey());
  const before = await apiKeyOf(session.id);

  const res = await session.api.putKey(session.id, newFixtureKey());
  expectStatus(res, 400, 'replacing with a rejected key');
  expect(await apiKeyOf(session.id)).toEqual(before);
});

test('activatedAt is set by the first valid key and not changed by a replacement', async ({ browser }) => {
  const session = await signIn(browser);
  await registerKey(session, await newValidKey());
  const activatedAt = (await userById(session.id))!.ActivatedAt;
  expect(activatedAt).not.toBeNull();

  await registerKey(session, await newValidKey());
  expect((await userById(session.id))!.ActivatedAt).toEqual(activatedAt);
});

// Cancelling real queued and running jobs, and another user's carrying on, is
// tested with live generation in generation.spec.ts ("deleting a key stops all
// of that user's generation …"). Jobs inserted here as Queued would be
// claimed by the generation worker before the delete, so only finished jobs
// are seeded.
test("deleting a key removes it and leaves that user's finished generation jobs as they were", async ({ browser }) => {
  const session = await signIn(browser);
  await registerKey(session, await newValidKey());
  const jobs = await seedJobs(session.id, ['Done', 'Failed', 'Cancelled']);

  const res = await session.api.deleteKey(session.id);
  expectStatus(res, 204, 'deleting the key');

  expect(await apiKeyOf(session.id), 'the api_keys row is gone').toBeUndefined();
  const statuses = (await jobStatuses(jobs)).map((s) => s.toLowerCase());
  expect(statuses, 'finished jobs untouched').toEqual(['done', 'failed', 'cancelled']);
  expectStatus(await session.api.getKey(session.id), 404, 'reading the key after deleting it');
});

test('server-owned fields sent with a key are ignored', async ({ browser }) => {
  const session = await signIn(browser);
  const other = await signIn(browser);
  const key = await newValidKey();

  const res = await session.api.putKey(session.id, {
    key,
    hint: 'zzzz',
    keyHint: 'zzzz',
    keyHash: Buffer.alloc(32).toString('base64'),
    encryptedKey: 'not-a-ciphertext',
    userId: other.id,
    validatedAt: '2000-01-01T00:00:00Z',
    activatedAt: '2000-01-01T00:00:00Z',
  });
  expectStatus(res, 200, 'registering a key with extra server-owned fields');

  const row = (await apiKeyOf(session.id))!;
  expect(row.KeyHint).toBe(last4(key));
  expect(row.KeyHash.equals(expectedKeyHash(key))).toBe(true);
  expect(row.EncryptedKey).not.toBe('not-a-ciphertext');
  expect(row.ValidatedAt.getUTCFullYear()).toBeGreaterThan(2000);
  expect((await userById(session.id))!.ActivatedAt!.getUTCFullYear()).toBeGreaterThan(2000);
  expect(await apiKeyOf(other.id), 'nothing stored on the other account').toBeUndefined();
});

test('when two accounts register the same key at the same moment, exactly one gets it', async ({ browser }) => {
  const a = await signIn(browser);
  const b = await signIn(browser);
  for (let i = 0; i < 5; i++) {
    const key = await newValidKey();
    const results = await Promise.all([a.api.putKey(a.id, key), b.api.putKey(b.id, key)]);
    expect(results.map((r) => r.status).sort(), `round ${i + 1}: one success and one conflict`).toEqual([200, 409]);
    expect(await apiKeysWithHash(expectedKeyHash(key)), `round ${i + 1}: one stored copy`).toHaveLength(1);
  }
});

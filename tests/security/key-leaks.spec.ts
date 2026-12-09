// No response or log line ever contains "sk-ant-" (SPEC.md, "Handling rules").
// Every response in these suites is already checked by ApiClient; this test
// drives every key operation, including the failure paths, and then reads the
// app's own log output for the same period.
import { describe } from '../acceptance/support/api.ts';
import { appLogsSince } from '../acceptance/support/compose.ts';
import { newValidKey, registerFakeKey } from '../acceptance/support/fake-anthropic.ts';
import { newFixtureKey } from '../acceptance/support/ids.ts';
import { signIn } from '../acceptance/support/session.ts';
import { expect, test } from '../acceptance/support/test.ts';

test('no app log line contains "sk-ant-" after every kind of key operation', async ({ browser }) => {
  const start = new Date(Date.now() - 2_000);
  const a = await signIn(browser);
  const b = await signIn(browser);

  const expectStatus = async (what: string, call: Promise<import('../acceptance/support/api.ts').ApiResult>, status: number) => {
    const res = await call;
    expect(res.status, `${what}: got ${describe(res)}`).toBe(status);
  };
  const first = await newValidKey();
  await expectStatus('register a valid key', a.api.putKey(a.id, first), 200);
  await expectStatus('register a rejected key', b.api.putKey(b.id, newFixtureKey()), 400);
  const failing = newFixtureKey();
  await registerFakeKey(failing, 'server-error'); // the fake echoes the key in its error body
  await expectStatus('register while the Anthropic API fails', b.api.putKey(b.id, failing), 502);
  await expectStatus("register a key on another account", b.api.putKey(b.id, first), 409);
  await expectStatus('replace a key', a.api.putKey(a.id, await newValidKey()), 200);
  await expectStatus('read the key', a.api.getKey(a.id), 200);
  await expectStatus('delete the key', a.api.deleteKey(a.id), 204);
  await expectStatus('malformed request body', a.api.call('PUT', `/api/accounts/${a.id}/api-key`, '{"key": "sk-ant-FIXTURE-trunc'), 400);

  await new Promise((r) => setTimeout(r, 2_000)); // let the log driver catch up
  const logs = await appLogsSince(start);
  expect(logs.length, 'the app wrote log output during the test').toBeGreaterThan(0);
  const leaking = logs.split('\n').filter((line) => line.includes('sk-ant-'));
  expect(leaking.length, `log lines containing "sk-ant-" (first: ${leaking[0]?.slice(0, 200) ?? 'none'})`).toBe(0);
});

// No response, event or log line ever contains "sk-ant-" (SPEC.md, "Handling rules").
// Every response in these suites is already checked by ApiClient; this test
// drives every key operation, including the failure paths, and then reads the
// app's own log output for the same period.
import { describe } from '../acceptance/support/api.ts';
import { appLogsSince } from '../acceptance/support/compose.ts';
import { query } from '../acceptance/support/db.ts';
import { newValidKey, registerFakeKey, requestsWithKey, scriptMessages } from '../acceptance/support/fake-anthropic.ts';
import { acceptedProblems, childrenAnswer, eventsPath, fullSize, settle, startGeneration, userWithKey } from '../acceptance/support/generation.ts';
import { EventStream } from '../acceptance/support/sse.ts';
import { getTree, mustCreateTree, type TreeDto } from '../acceptance/support/trees.ts';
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

test('no response, event, log line or job error contains "sk-ant-" after generation succeeds, the key is rejected, and the Anthropic API echoes the key in an error', async ({ browser }) => {
  test.setTimeout(120_000);
  const start = new Date(Date.now() - 2_000);
  const { s, key } = await userWithKey(browser);
  const trees: TreeDto[] = [];

  // 1. A successful generation, watched over the event stream.
  await scriptMessages(key, [], childrenAnswer(2, 'leak-ok'));
  trees.push(await mustCreateTree(s.api, { breadth: 2, depth: 2 }));
  const stream = await EventStream.open(eventsPath(trees[0]!.id), s);
  try {
    expect(stream.status, 'opening the event stream').toBe(200);
    expect(acceptedProblems(await startGeneration(s.api, trees[0]!.id), fullSize(2, 2), 'a successful generation')).toEqual([]);
    await settle([trees[0]!.id]);

    // 2. The key rejected (401).
    await scriptMessages(key, ['invalid-key'], childrenAnswer(2, 'leak-after'));
    trees.push(await mustCreateTree(s.api, { breadth: 2, depth: 1 }));
    expect(acceptedProblems(await startGeneration(s.api, trees[1]!.id), fullSize(2, 1), 'a generation whose key is rejected')).toEqual([]);
    await settle([trees[1]!.id]);

    // 3. The Anthropic API answers 500 with the key in its error body (the fake's server-error behavior).
    await registerFakeKey(key, 'server-error');
    trees.push(await mustCreateTree(s.api, { breadth: 2, depth: 1 }));
    expect(acceptedProblems(await startGeneration(s.api, trees[2]!.id), fullSize(2, 1), 'a generation whose upstream error echoes the key')).toEqual([]);
    await settle([trees[2]!.id]);
    expect((await requestsWithKey(key)).some((r) => r.path === '/v1/messages' && r.answer === 500), 'the echoing error was sent').toBe(true);

    // Every response so far went through ApiClient, which fails on "sk-ant-"; read the trees once more.
    for (const t of trees) expect((await getTree(s.api, t.id)).status).toBe(200);
  } finally {
    stream.close(); // fails the test if any event carried "sk-ant-"
  }

  const jobErrors = await query<{ Error: string | null }>(
    `SELECT j."Error" FROM generation_jobs j JOIN trees t ON t."Id" = j."TreeId" WHERE t."UserId" = $1`,
    [s.id],
  );
  expect(jobErrors.filter((j) => (j.Error ?? '').includes('sk-ant-')).length, 'generation_jobs.Error values containing "sk-ant-"').toBe(0);
  const nodeText = await query<{ n: string }>(
    `SELECT count(*) AS n FROM nodes n JOIN trees t ON t."Id" = n."TreeId"
     WHERE t."UserId" = $1 AND (n."Title" || n."Summary" || n."Divergence" || n."TimeLabel") LIKE '%sk-ant-%'`,
    [s.id],
  );
  expect(Number(nodeText[0]!.n), 'node text containing "sk-ant-"').toBe(0);

  await new Promise((r) => setTimeout(r, 2_000)); // let the log driver catch up
  const logs = await appLogsSince(start);
  expect(logs.length, 'the app wrote log output during the test').toBeGreaterThan(0);
  const leaking = logs.split('\n').filter((line) => line.includes('sk-ant-'));
  expect(leaking.length, `log lines containing "sk-ant-" (first: ${leaking[0]?.slice(0, 200) ?? 'none'})`).toBe(0);
});

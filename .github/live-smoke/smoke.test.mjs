// Offline tests for the live smoke test. Run: node --test .github/live-smoke/*.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeAnthropic } from '../../tests/acceptance/fakes/anthropic/server.mjs';
import { redact, smoke } from './smoke.mjs';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/claude');
const KEY = 'sk-ant-FIXTURE-smoke-unit';

let server;
let api;
before(async () => {
  server = createFakeAnthropic({ fixturesDir: FIXTURES, log: () => {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${server.address().port}`;
  const body = {
    id: 'msg_x', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', stop_sequence: null,
    content: [{ type: 'tool_use', id: 'toolu_x', name: 'record_title', input: { title: 'The Bridge Not Built' } }],
    usage: { input_tokens: 40, output_tokens: 12 },
  };
  const res = await fetch(`${api}/__control/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY, otherwise: { response: { status: 200, body } } }) });
  assert.equal(res.status, 204);
});
after(() => server.close());

test('passes against the fake Anthropic API: the same checks hold for the fake as for the real API', async () => {
  const result = await smoke({ key: KEY, api });
  assert.equal(result.status, 'passed', result.lines.join('\n'));
  assert.equal(result.lines.length, 4);
});

test('without a key it fails, saying NOT RUN, and calls nothing: a run that checked nothing is not a pass', async () => {
  let calls = 0;
  const result = await smoke({ key: '', fetch: async () => (calls++, new Response('{}')) });
  assert.equal(result.status, 'failed');
  assert.match(result.lines.join(), /NOT RUN/);
  assert.equal(calls, 0);
});

/** A fetch that serves the fake, except for POST /v1/messages with the real key, which `answer` decides. */
const withMessages = (answer) => async (url, init) => {
  if (url.endsWith('/v1/messages') && init.headers['x-api-key'] === KEY && !JSON.parse(init.body).fixture_unknown_field) return answer(init);
  return fetch(url, init);
};
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('fails when the real response breaks shape.mjs, naming the problem', async () => {
  const result = await smoke({ key: KEY, api, fetch: withMessages(() => json(200, { type: 'message', id: 'msg_1', role: 'assistant', model: 'm', content: [], stop_reason: 'finished', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } })) });
  assert.equal(result.status, 'failed');
  assert.match(result.lines.join('\n'), /breaks shape\.mjs's rules: stop_reason must be one of/);
});

test('fails when the API refuses the request, with the status and error type', async () => {
  const result = await smoke({ key: KEY, api, fetch: withMessages(() => json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'tools.0: bad' } })) });
  assert.equal(result.status, 'failed');
  assert.match(result.lines.join('\n'), /expected 200, got 400 \(invalid_request_error\)/);
});

test('retries an overloaded or rate-limited API twice, honoring retry-after', async () => {
  const waits = [];
  let n = 0;
  const ok = { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', stop_sequence: null, content: [{ type: 'tool_use', id: 'toolu_1', name: 'record_title', input: { title: 't' } }], usage: { input_tokens: 1, output_tokens: 1 } };
  const answer = () => (++n === 1 ? json(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, { 'retry-after': '3' }) : n === 2 ? json(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }) : json(200, ok));
  const result = await smoke({ key: KEY, api, fetch: withMessages(answer), wait: async (ms) => waits.push(ms) });
  assert.equal(result.status, 'passed', result.lines.join('\n'));
  assert.deepEqual(waits, [3000, 10000]);
});

test('fails when the real API accepts an unknown field (shape.mjs would be stricter than the API)', async () => {
  const lenient = async (url, init) => (url.endsWith('/v1/messages') && JSON.parse(init.body).fixture_unknown_field ? json(200, {}) : fetch(url, init));
  const result = await smoke({ key: KEY, api, fetch: lenient });
  assert.equal(result.status, 'failed');
  assert.match(result.lines.join('\n'), /stricter than the real API/);
});

test('the report never contains the key', () => {
  const real = 'sk-ant-api03-' + 'x'.repeat(40);
  const out = redact(`crashed while sending ${real} and also ${real.slice(0, 20)}…`, real);
  assert.doesNotMatch(out, /sk-ant-api03-x{4}/);
  assert.match(redact('used sk-ant-FIXTURE-live-smoke-invalid', real), /sk-ant-FIXTURE-live-smoke-invalid/);
  // A key in some future format the pattern doesn't know is still removed.
  const future = 'ak2_' + 'y'.repeat(40);
  assert.doesNotMatch(redact(`got 401 for ${future}`, future), /y{10}/);
});

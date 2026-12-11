// Offline tests for the live smoke test. Run: node --test .github/live-smoke/*.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeAnthropic } from '../../tests/acceptance/fakes/anthropic/server.mjs';
import { redact, smoke } from './smoke.mjs';
import { MODEL_RULES } from '../../tests/acceptance/fakes/anthropic/shape.mjs';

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
  const text = result.lines.join('\n');
  // models list, then per family: the app's shape and one line per rule, then unknown field and invalid key.
  assert.equal(result.lines.length, 1 + 3 * 4 + 2, text);
  for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) assert.match(text, new RegExp(`${model}: the app's request shape`));
  assert.match(text, /claude-sonnet-5-5: forcedToolChoice is refused \(400\)/);
  assert.match(text, /claude-haiku-5-5: a forced tool call is answered/);
});

/** A fetch that serves the fake, except for POST /v1/messages whose body `pick` selects, which `answer` decides. */
const intercept = (pick, answer) => async (url, init) => (url.endsWith('/v1/messages') && pick(JSON.parse(init.body), init) ? answer(init) : fetch(url, init));

test('fails when the newest model of a family has no MODEL_RULES entry, naming it', async () => {
  const entry = MODEL_RULES['claude-sonnet-5-5'];
  delete MODEL_RULES['claude-sonnet-5-5'];
  try {
    const result = await smoke({ key: KEY, api });
    assert.equal(result.status, 'failed');
    assert.match(result.lines.join('\n'), /claude-sonnet-5-5: no entry in shape\.mjs's MODEL_RULES/);
  } finally {
    MODEL_RULES['claude-sonnet-5-5'] = entry;
  }
});

test('fails when the models list has no model of a family', async () => {
  const noHaiku = async (url, init) => {
    if (url.includes('/v1/models')) {
      const list = await (await fetch(url, init)).json();
      return json(200, { ...list, data: list.data.filter((m) => !m.id.includes('haiku')) });
    }
    return fetch(url, init);
  };
  const result = await smoke({ key: KEY, api, fetch: noHaiku });
  assert.equal(result.status, 'failed');
  assert.match(result.lines.join('\n'), /models list: no haiku model/);
});

test('fails when the real API refuses a forced tool call that MODEL_RULES says is accepted (the fake would let it through)', async () => {
  const forcedHaiku = (b) => b.model === 'claude-haiku-5-5' && b.tool_choice?.type === 'tool';
  const result = await smoke({ key: KEY, api, fetch: intercept(forcedHaiku, () => json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' } })) });
  assert.equal(result.status, 'failed');
  assert.match(result.lines.join('\n'), /claude-haiku-5-5: MODEL_RULES says a forced tool call is accepted, but the real API answered 400 \(invalid_request_error\): the fake lets through/);
});

test('fails when the real API accepts something MODEL_RULES says it refuses (shape.mjs stricter than the API)', async () => {
  const ok = { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn', stop_sequence: null, content: [{ type: 'text', text: 't' }], usage: { input_tokens: 1, output_tokens: 1 } };
  const result = await smoke({ key: KEY, api, fetch: intercept((b) => b.model === 'claude-opus-5-5' && b.temperature !== undefined, () => json(200, ok)) });
  assert.equal(result.status, 'failed');
  assert.match(result.lines.join('\n'), /claude-opus-5-5: MODEL_RULES says samplingParams is refused, but the real API answered 200/);
});

test('a text answer instead of a tool call is retried once; twice in a row fails', async () => {
  const text = { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn', stop_sequence: null, content: [{ type: 'text', text: 'Here is a title.' }], usage: { input_tokens: 1, output_tokens: 1 } };
  const appShape = (b) => b.model === 'claude-opus-5-5' && b.tool_choice?.type === 'auto' && b.temperature === undefined && b.messages.at(-1).role === 'user';
  let n = 0;
  const once = await smoke({ key: KEY, api, fetch: intercept((b) => appShape(b) && ++n === 1, () => json(200, text)) });
  assert.equal(once.status, 'passed', once.lines.join('\n'));
  const always = await smoke({ key: KEY, api, fetch: intercept(appShape, () => json(200, text)) });
  assert.equal(always.status, 'failed');
  assert.match(always.lines.join('\n'), /claude-opus-5-5: expected a record_title tool call, got stop_reason end_turn twice/);
});

test('without a key it fails, saying NOT RUN, and calls nothing: a run that checked nothing is not a pass', async () => {
  let calls = 0;
  const result = await smoke({ key: '', fetch: async () => (calls++, new Response('{}')) });
  assert.equal(result.status, 'failed');
  assert.match(result.lines.join(), /NOT RUN/);
  assert.equal(calls, 0);
});

/** A fetch that serves the fake, except for the app-shaped call to the newest Sonnet, which `answer` decides. */
const withMessages = (answer) => async (url, init) => {
  if (url.endsWith('/v1/messages') && init.headers['x-api-key'] === KEY) {
    const b = JSON.parse(init.body);
    if (b.model === 'claude-sonnet-5-5' && b.tool_choice?.type === 'auto' && b.temperature === undefined && !b.fixture_unknown_field && b.messages.at(-1).role === 'user') return answer(init);
  }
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

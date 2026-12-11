// Tests for the fake Anthropic API and the shape rules it enforces.
// Run: node --test tests/acceptance/fakes/anthropic/
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createFakeAnthropic, loadFixtures } from './server.mjs';
import { MODELS } from './server.mjs';
import { checkRequest, checkResponse, MODEL_RULES } from './shape.mjs';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../fixtures/claude');
const VERSION = { 'anthropic-version': '2023-06-01' };

// The shape the 5.5 models accept: tool_choice auto, a strict tool, an effort level.
const goodRequest = () => ({
  model: 'claude-sonnet-5-5',
  max_tokens: 4096,
  system: 'You write alternate histories. Answer by calling record_answer.',
  messages: [{ role: 'user', content: 'Seed: the fixture town council votes on a bridge.' }],
  tools: [{ name: 'record_answer', description: 'Record the answer.', strict: true, input_schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } }],
  tool_choice: { type: 'auto' },
  output_config: { effort: 'low' },
});

describe('fixtures in tests/fixtures/claude', () => {
  test('every fixture loads: a description, a source, and a shape the real API could send', () => {
    const fixtures = loadFixtures(FIXTURES);
    assert.ok(fixtures.size >= 8, `expected the edge-case fixtures, found ${fixtures.size}`);
  });

  test('a fixture with a bad shape or no source stops the fake from loading, naming the file', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fixtures-'));
    writeFileSync(path.join(dir, 'fine.json'), JSON.stringify({ description: 'd', source: 'hand-written: x', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }));
    writeFileSync(path.join(dir, 'wrong-status.json'), JSON.stringify({ description: 'd', source: 'hand-written: x', status: 500, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }));
    writeFileSync(path.join(dir, 'no-source.json'), JSON.stringify({ description: 'd', status: 529, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } }));
    assert.throws(() => loadFixtures(dir), (err) => /wrong-status\.json: .*status 529/.test(err.message) && /no-source\.json: needs a source/.test(err.message) && !/fine\.json/.test(err.message));
  });
});

describe('checkRequest', () => {
  test('accepts a well-formed strict tool call with tool_choice auto', () => {
    assert.deepEqual(checkRequest(goodRequest()), []);
  });

  for (const [what, change, problem] of [
    ['no model', (r) => delete r.model, /model/],
    ['max_tokens of 0', (r) => (r.max_tokens = 0), /max_tokens/],
    ['an unknown field', (r) => (r.temprature = 0.5), /temprature: Extra inputs/],
    ['no messages', (r) => (r.messages = []), /messages must be a non-empty array/],
    ['a system role inside messages', (r) => r.messages.push({ role: 'system', content: 'x' }), /role/],
    ['an empty message', (r) => (r.messages[0].content = ''), /must not be empty/],
    ['a tool without an object schema', (r) => (r.tools[0].input_schema = { type: 'array' }), /input_schema/],
    ['a tool name with spaces', (r) => (r.tools[0].name = 'record answer'), /name must match/],
    ['tool_choice naming a tool that is not there', (r) => ((r.model = 'claude-sonnet-5-1'), (r.tool_choice = { type: 'tool', name: 'other' })), /not in tools/],
    ['temperature above 1', (r) => (r.temperature = 1.5), /temperature/],
    ['streaming', (r) => (r.stream = true), /does not stream/],
  ]) {
    test(`rejects ${what}`, () => {
      const r = goodRequest();
      change(r);
      const problems = checkRequest(r);
      assert.ok(problems.some((p) => problem.test(p)), `expected ${problem}, got ${JSON.stringify(problems)}`);
    });
  }
});

describe('rules that depend on the model', () => {
  const forced = (model) => ({ ...goodRequest(), model, tool_choice: { type: 'tool', name: 'record_answer' } });

  test('every model the fake serves has an entry in MODEL_RULES', () => {
    assert.deepEqual(MODELS.map((m) => m.id).filter((id) => !MODEL_RULES[id]), []);
  });

  test('Opus 5.5 and Sonnet 5.5 refuse a forced tool call with the real API\'s message; Haiku 5.5 and older models accept it', () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5']) {
      assert.deepEqual(checkRequest(forced(model)), ['tool_choice: type "tool" and "any" are not supported for this model.']);
      assert.deepEqual(checkRequest({ ...forced(model), tool_choice: { type: 'any' } }), ['tool_choice: type "tool" and "any" are not supported for this model.']);
    }
    assert.deepEqual(checkRequest(forced('claude-haiku-5-5')), []);
    assert.deepEqual(checkRequest(forced('claude-sonnet-5-1')), []);
  });

  test('the 5.5 models refuse temperature, top_p and top_k; older models accept them', () => {
    for (const k of ['temperature', 'top_p', 'top_k']) {
      for (const model of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
        assert.ok(checkRequest({ ...goodRequest(), model, [k]: k === 'top_k' ? 5 : 0.5 }).some((p) => p.startsWith(`${k}: sampling parameters`)), `${model} ${k}`);
      }
      assert.deepEqual(checkRequest({ ...goodRequest(), model: 'claude-opus-5-1', [k]: k === 'top_k' ? 5 : 0.5 }), []);
    }
  });

  test('the 5.5 models refuse a conversation that ends with an assistant turn (prefill)', () => {
    const r = { ...goodRequest(), messages: [...goodRequest().messages, { role: 'assistant', content: '{"answer":' }] };
    assert.ok(checkRequest(r).some((p) => /does not support assistant message prefill/.test(p)));
    assert.deepEqual(checkRequest({ ...r, model: 'claude-haiku-5-0' }), []);
  });

  for (const [what, change, problem] of [
    ['an object without additionalProperties: false', (s) => delete s.additionalProperties, /additionalProperties: false on every object/],
    ['a nested object without additionalProperties: false', (s) => (s.properties.answer = { type: 'object', properties: {} }), /properties\.answer: strict tool schemas need additionalProperties/],
    ['maxLength', (s) => (s.properties.answer.maxLength = 120), /answer\.maxLength: not supported/],
    ['minItems above 1', (s) => (s.properties.list = { type: 'array', items: { type: 'string' }, minItems: 3 }), /list\.minItems: a strict tool's schema supports only 0 or 1/],
    ['maxItems', (s) => (s.properties.list = { type: 'array', items: { type: 'string' }, maxItems: 3 }), /list\.maxItems: not supported/],
  ]) {
    test(`a strict tool's schema can't have ${what}`, () => {
      const r = goodRequest();
      change(r.tools[0].input_schema);
      assert.ok(checkRequest(r).some((p) => problem.test(p)), JSON.stringify(checkRequest(r)));
      r.tools[0].strict = false;
      assert.ok(!checkRequest(r).some((p) => problem.test(p)), 'the rule applies to strict tools only');
    });
  }

  test('output_config takes an effort level and nothing unknown', () => {
    assert.ok(checkRequest({ ...goodRequest(), output_config: { effort: 'minimal' } }).some((p) => /effort must be one of/.test(p)));
    assert.ok(checkRequest({ ...goodRequest(), output_config: { effort: 'low', budget: 1 } }).some((p) => /output_config\.budget: Extra inputs/.test(p)));
  });
});

describe('checkResponse', () => {
  const ok = () => ({ status: 200, body: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'toolu_1', name: 't', input: {} }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });

  test('accepts a well-formed message, and unknown extra fields', () => {
    const r = ok();
    r.body.container = null;
    r.body.usage.cache_read_input_tokens = 0;
    assert.deepEqual(checkResponse(r), []);
  });

  for (const [what, change, problem] of [
    ['a stop reason the API never sends', (r) => (r.body.stop_reason = 'done'), /stop_reason must be one of/],
    ['stop_reason tool_use without a tool_use block', (r) => (r.body.content = [{ type: 'text', text: 'hi' }]), /needs a tool_use block/],
    ['a tool_use input that is not an object', (r) => (r.body.content[0].input = '{"a":1}'), /input must be an object/],
    ['no usage', (r) => delete r.body.usage, /usage/],
    ['an error type with the wrong status', (r) => Object.assign(r, { status: 500, body: { type: 'error', error: { type: 'overloaded_error', message: 'x' } } }), /status 529/],
    ['a 429 without retry-after', (r) => Object.assign(r, { status: 429, body: { type: 'error', error: { type: 'rate_limit_error', message: 'x' } } }), /retry-after/],
  ]) {
    test(`rejects ${what}`, () => {
      const r = ok();
      change(r);
      const problems = checkResponse(r);
      assert.ok(problems.some((p) => problem.test(p)), `expected ${problem}, got ${JSON.stringify(problems)}`);
    });
  }
});

describe('the fake server', () => {
  let server;
  let base;
  const logs = [];
  before(async () => {
    server = createFakeAnthropic({ fixturesDir: FIXTURES, log: (line) => logs.push(line) });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => server.close());

  let n = 0;
  const newKey = () => `sk-ant-FIXTURE-unit${++n}`;
  const control = (pathname, body) => fetch(`${base}${pathname}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const messages = (key, body = goodRequest(), headers = VERSION) =>
    fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, ...headers }, body: JSON.stringify(body) });
  const received = async (key) => (await fetch(`${base}/__control/requests?key=${encodeURIComponent(key)}`)).json();

  test('replays scripted fixtures in order, then the fallback, with a fresh ID and the requested model', async () => {
    const key = newKey();
    assert.equal((await control('/__control/messages', { key, responses: ['rate-limited', { fixture: 'overloaded' }], otherwise: 'tool-use' })).status, 204);
    const first = await messages(key);
    assert.equal(first.status, 429);
    assert.equal(first.headers.get('retry-after'), '7');
    assert.equal((await first.json()).error.type, 'rate_limit_error');
    assert.equal((await messages(key)).status, 529);
    const r = goodRequest();
    r.model = 'claude-haiku-5-5';
    const third = await (await messages(key, r)).json();
    const fourth = await (await messages(key)).json();
    assert.equal(third.stop_reason, 'tool_use');
    assert.equal(third.model, 'claude-haiku-5-5');
    assert.match(third.id, /^msg_fixture_\d+$/);
    assert.notEqual(third.id, fourth.id);
  });

  test('records each request body and header names, and answers a request no test scripted with a setup error', async () => {
    const key = newKey();
    await control('/__control/keys', { key });
    const res = await messages(key);
    assert.equal(res.status, 500);
    assert.match((await res.json()).error.message, /no response scripted/);
    const [entry] = await received(key);
    assert.deepEqual(entry.body, goodRequest());
    assert.ok(entry.headerNames.includes('x-api-key') && entry.headerNames.includes('anthropic-version'));
    assert.deepEqual(entry.problems, ['no response was scripted for this request']);
  });

  test('a malformed request gets the real API\'s 400, and the problems are in the log', async () => {
    const key = newKey();
    await control('/__control/messages', { key, otherwise: 'tool-use' });
    const r = goodRequest();
    r.max_tokens = 0;
    const res = await messages(key, r);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.type, 'invalid_request_error');
    assert.match((await received(key))[0].problems.join(), /max_tokens/);
  });

  test('an unknown model gets 404 not_found_error', async () => {
    const key = newKey();
    await control('/__control/messages', { key, otherwise: 'tool-use' });
    const r = goodRequest();
    r.model = 'claude-sonnet-3-0';
    const res = await messages(key, r);
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.type, 'not_found_error');
  });

  test('keys: an unregistered key gets 401, and a missing anthropic-version gets 400', async () => {
    assert.equal((await messages(newKey())).status, 401);
    const key = newKey();
    await control('/__control/messages', { key, otherwise: 'tool-use' });
    assert.equal((await messages(key, goodRequest(), {})).status, 400);
  });

  test('a server-error key still gets a 500 that echoes the key, for every /v1/ path', async () => {
    const key = newKey();
    await control('/__control/keys', { key, behavior: 'server-error' });
    await control('/__control/messages', { key, otherwise: 'tool-use' });
    const res = await messages(key);
    assert.equal(res.status, 500);
    assert.match((await res.json()).error.message, new RegExp(key));
  });

  test('only fixture keys can be scripted', async () => {
    assert.equal((await control('/__control/messages', { key: 'sk-ant-api03-realLooking', otherwise: 'tool-use' })).status, 400);
  });

  test('scripting refuses unknown fixtures and inline responses the real API could not send', async () => {
    const key = newKey();
    const unknown = await control('/__control/messages', { key, responses: ['no-such-fixture'] });
    assert.equal(unknown.status, 400);
    assert.match((await unknown.json()).error, /responses\[0\]: no fixture named "no-such-fixture"/);
    const bad = await control('/__control/messages', { key, otherwise: { response: { status: 200, body: { type: 'message', content: [] } } } });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /otherwise: the inline response isn't one the real API could send/);
    const twoKinds = await control('/__control/messages', { key, responses: [{ fixture: 'tool-use', disconnect: true }] });
    assert.equal(twoKinds.status, 400);
  });

  test('a valid inline response is sent as given', async () => {
    const key = newKey();
    const input = { children: [{ title: 'A' }, { title: 'B' }] };
    const body = { id: 'msg_x', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 'toolu_x', name: 'record_answer', input }], stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 5 } };
    await control('/__control/messages', { key, otherwise: { response: { status: 200, body } } });
    assert.deepEqual((await (await messages(key)).json()).content[0].input, input);
  });

  test('delayMs holds the answer back, and disconnect closes the connection without one', async () => {
    const key = newKey();
    await control('/__control/messages', { key, responses: [{ fixture: 'tool-use', delayMs: 300 }, { disconnect: true }] });
    const started = Date.now();
    assert.equal((await messages(key)).status, 200);
    assert.ok(Date.now() - started >= 280, 'the delayed answer came early');
    await assert.rejects(messages(key), /fetch failed/);
  });

  test('a client that gives up waiting sees a timeout, like a real hung call', async () => {
    const key = newKey();
    await control('/__control/messages', { key, otherwise: { fixture: 'tool-use', delayMs: 5_000 } });
    await assert.rejects(
      fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, ...VERSION }, body: JSON.stringify(goodRequest()), signal: AbortSignal.timeout(200) }),
      (err) => err.name === 'TimeoutError',
    );
  });

  test('GET /v1/models lists several models per family, not in date order', async () => {
    const key = newKey();
    await control('/__control/keys', { key });
    const res = await fetch(`${base}/v1/models`, { headers: { 'x-api-key': key, ...VERSION } });
    assert.equal(res.status, 200);
    const { data } = await res.json();
    const newest = {};
    for (const family of ['haiku', 'sonnet', 'opus']) {
      const models = data.filter((m) => m.id.includes(family));
      assert.ok(models.length >= 2, `several ${family} models`);
      newest[family] = [...models].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0].id;
      assert.notEqual(models[0].id, newest[family], `the first ${family} model listed is not the newest, so list order can't stand in for created_at`);
    }
    assert.deepEqual(newest, { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5' });
  });

  test('every listed model is accepted by POST /v1/messages', async () => {
    const key = newKey();
    await control('/__control/messages', { key, otherwise: 'tool-use' });
    const { data } = await (await fetch(`${base}/v1/models`, { headers: { 'x-api-key': key, ...VERSION } })).json();
    for (const m of data) {
      const r = goodRequest();
      r.model = m.id;
      assert.equal((await messages(key, r)).status, 200, m.id);
    }
  });

  test('the log records when each call arrived, was answered and ended, so calls in flight can be counted', async () => {
    const key = newKey();
    await control('/__control/messages', { key, otherwise: { fixture: 'tool-use', delayMs: 300 } });
    const started = Date.now();
    await Promise.all([messages(key), messages(key), messages(key)]);
    const log = await received(key);
    assert.equal(log.length, 3);
    for (const entry of log) {
      const at = Date.parse(entry.at);
      const answered = Date.parse(entry.answeredAt);
      const closed = Date.parse(entry.closedAt);
      assert.ok(at >= started - 50 && answered - at >= 280, `answered about 300 ms after arriving: ${entry.at} -> ${entry.answeredAt}`);
      assert.ok(closed >= answered, 'ended after the answer');
    }
    // All three overlapped: each arrived before any was answered.
    const lastArrival = Math.max(...log.map((e) => Date.parse(e.at)));
    const firstAnswer = Math.min(...log.map((e) => Date.parse(e.answeredAt)));
    assert.ok(lastArrival < firstAnswer, 'the three calls were in flight together');
  });

  test('a call the client abandons ends when the client leaves, and is never marked answered', async () => {
    const key = newKey();
    await control('/__control/messages', { key, otherwise: { fixture: 'tool-use', delayMs: 1_500 } });
    await assert.rejects(
      fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, ...VERSION }, body: JSON.stringify(goodRequest()), signal: AbortSignal.timeout(200) }),
      (err) => err.name === 'TimeoutError',
    );
    await new Promise((r) => setTimeout(r, 1_800));
    const [entry] = await received(key);
    assert.equal(entry.answeredAt, null);
    assert.ok(entry.closedAt, 'closedAt is set');
    assert.ok(Date.parse(entry.closedAt) - Date.parse(entry.at) < 1_000, `ended when the client left, not after the delay: ${entry.at} -> ${entry.closedAt}`);
  });
});

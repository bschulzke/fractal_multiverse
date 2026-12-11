// Fake Anthropic API for the acceptance tests. Test-only: never deployed.
// No dependencies beyond Node's standard library. Run with `node server.mjs`;
// tests can also start one in-process with createFakeAnthropic().
//
// Every /v1/ request needs `anthropic-version` and a key the tests registered;
// every other key gets the real API's 401. Only sk-ant-FIXTURE-… keys can be
// registered, so a real key can never be used here.
//
// GET  /v1/models     answers like the real models-list endpoint.
// POST /v1/messages   checks the request against the Messages API's shape
//                     (shape.mjs; a bad request gets the real API's 400), then
//                     answers with whatever the test scripted for that key.
//
// Control endpoints (reachable from the test runner only, never from the app's
// code paths under test):
//   POST /__control/keys      {"key": "sk-ant-FIXTURE-…", "behavior": "valid" | "server-error"}
//   POST /__control/messages  {"key": "sk-ant-FIXTURE-…", "responses": [step, …], "otherwise": step}
//        Scripts the answers to that key's next POST /v1/messages requests, in
//        order; "otherwise" answers every request after them. Also registers the
//        key as valid. A step is one of:
//          "fixture-name"                        tests/fixtures/claude/fixture-name.json
//          {"fixture": "name", "delayMs": 5000}  the same, after a delay
//          {"response": {"status", "headers", "body"}, "delayMs"?}   an inline response
//          {"disconnect": true, "delayMs"?}      closes the connection without answering
//        Fixtures and inline responses must pass shape.mjs's checkResponse, so
//        no test can script a response the real API couldn't send.
//   GET  /__control/requests?key=sk-ant-FIXTURE-…   requests this server received with that key,
//        each with when it arrived (at), was answered (answeredAt) and ended (closedAt)

import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkRequest, checkResponse } from './shape.mjs';

const FIXTURE_KEY = /^sk-ant-FIXTURE-[A-Za-z0-9_-]+$/;
const FIXTURE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const MAX_DELAY_MS = 600_000;

// Several models per family, deliberately NOT in date order (the real API
// lists newest first), so an app that takes the first model of a family, or
// sorts by ID, picks the wrong one. The newest of each family by created_at:
// claude-opus-5-5, claude-sonnet-5-5 and claude-haiku-5-5.
export const MODELS = [
  { type: 'model', id: 'claude-sonnet-5-1', display_name: 'Claude Sonnet 5.1', created_at: '2026-04-15T00:00:00Z' },
  { type: 'model', id: 'claude-opus-5-1', display_name: 'Claude Opus 5.1', created_at: '2026-04-01T00:00:00Z' },
  { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-10-01T00:00:00Z' },
  { type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-10-01T00:00:00Z' },
  { type: 'model', id: 'claude-haiku-5-0', display_name: 'Claude Haiku 5.0', created_at: '2026-02-01T00:00:00Z' },
  { type: 'model', id: 'claude-sonnet-5-0', display_name: 'Claude Sonnet 5.0', created_at: '2026-02-01T00:00:00Z' },
  { type: 'model', id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5', created_at: '2026-10-01T00:00:00Z' },
  { type: 'model', id: 'claude-opus-4-9', display_name: 'Claude Opus 4.9', created_at: '2025-11-20T00:00:00Z' },
];

/**
 * Reads every fixture in a folder. Throws, naming every bad file, if any
 * fixture is unreadable or has a shape the real API couldn't send.
 */
export function loadFixtures(dir) {
  const fixtures = new Map();
  const problems = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const name = file.slice(0, -'.json'.length);
    try {
      if (!FIXTURE_NAME.test(name)) throw new Error('file name must be lowercase letters, digits and dashes');
      const fixture = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
      const own = [];
      if (typeof fixture.description !== 'string' || fixture.description === '') own.push('needs a description');
      if (typeof fixture.source !== 'string' || !/^(recorded|hand-written): ./.test(fixture.source)) {
        own.push('needs a source: "recorded: <workflow run URL>" or "hand-written: <why it can\'t be recorded>"');
      }
      own.push(...checkResponse(fixture));
      if (own.length > 0) throw new Error(own.join('; '));
      fixtures.set(name, { status: fixture.status, headers: fixture.headers ?? {}, body: fixture.body });
    } catch (err) {
      problems.push(`${file}: ${err.message}`);
    }
  }
  if (problems.length > 0) throw new Error(`Bad fixtures in ${dir}:\n${problems.join('\n')}`);
  return fixtures;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function apiError(res, status, type, message, headers = {}) {
  send(res, status, { type: 'error', error: { type, message }, request_id: `req_fixture_${Date.now()}` }, { 'request-id': `req_fixture_${Date.now()}`, ...headers });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createFakeAnthropic({ fixturesDir, log = console.log } = {}) {
  const fixtures = fixturesDir ? loadFixtures(fixturesDir) : new Map();
  const behaviors = new Map(); // key -> 'valid' | 'server-error'
  const scripts = new Map(); // key -> { queue: step[], otherwise: step | null }
  const requests = []; // see support/fake-anthropic.ts, ReceivedRequest
  let ids = 0;

  /** A scripted step, checked and resolved to what to send; throws on a bad step. */
  function resolveStep(step) {
    const s = typeof step === 'string' ? { fixture: step } : step;
    if (typeof s !== 'object' || s === null) throw new Error('a step must be a fixture name or an object');
    const delayMs = s.delayMs ?? 0;
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_DELAY_MS) throw new Error(`delayMs must be an integer from 0 to ${MAX_DELAY_MS}`);
    const kinds = ['fixture', 'response', 'disconnect'].filter((k) => s[k] !== undefined);
    if (kinds.length !== 1) throw new Error('a step needs exactly one of fixture, response or disconnect');
    if (s.disconnect !== undefined) {
      if (s.disconnect !== true) throw new Error('disconnect must be true');
      return { disconnect: true, delayMs };
    }
    if (s.fixture !== undefined) {
      const fixture = fixtures.get(s.fixture);
      if (!fixture) throw new Error(`no fixture named "${s.fixture}" in tests/fixtures/claude`);
      return { ...fixture, delayMs };
    }
    const problems = checkResponse(s.response ?? {});
    if (problems.length > 0) throw new Error(`the inline response isn't one the real API could send: ${problems.join('; ')}`);
    return { status: s.response.status, headers: s.response.headers ?? {}, body: s.response.body, delayMs };
  }

  async function answerMessages(req, res, apiKey, entry, rawBody) {
    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      entry.problems = ['the body is not valid JSON'];
      return apiError(res, 400, 'invalid_request_error', 'The request body is not valid JSON');
    }
    entry.body = body;
    const problems = checkRequest(body);
    if (problems.length > 0) {
      entry.problems = problems;
      return apiError(res, 400, 'invalid_request_error', problems.join('; '));
    }
    if (!MODELS.some((m) => m.id === body.model)) {
      entry.problems = [`unknown model ${body.model}`];
      return apiError(res, 404, 'not_found_error', `model: ${body.model}`);
    }
    const script = scripts.get(apiKey);
    const step = script ? (script.queue.length > 0 ? script.queue.shift() : script.otherwise) : null;
    if (!step) {
      entry.problems = ['no response was scripted for this request'];
      log('fake Anthropic: a /v1/messages request arrived with no response scripted for its key');
      return apiError(res, 500, 'api_error', 'Test setup: no response scripted for this request (POST /__control/messages)');
    }
    entry.answer = step.disconnect ? 'disconnect' : step.status;
    if (step.delayMs > 0) await sleep(step.delayMs);
    if (entry.closedAt) return; // the client gave up first: no answer was sent
    if (step.disconnect) return req.socket.destroy();
    let out = step.body;
    if (step.status === 200) {
      // Like the real API: a fresh message ID, and the model that was asked for.
      ids += 1;
      out = { ...step.body, id: `msg_fixture_${String(ids).padStart(6, '0')}`, model: body.model };
    }
    entry.answeredAt = new Date().toISOString();
    return send(res, step.status, out, step.headers);
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake-anthropic');
    try {
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { status: 'ok' });

      if (req.method === 'POST' && url.pathname === '/__control/keys') {
        const { key, behavior = 'valid' } = JSON.parse((await readBody(req)) || '{}');
        if (typeof key !== 'string' || !FIXTURE_KEY.test(key)) return send(res, 400, { error: 'fixture keys only' });
        if (!['valid', 'server-error'].includes(behavior)) return send(res, 400, { error: 'unknown behavior' });
        behaviors.set(key, behavior);
        res.writeHead(204);
        return res.end();
      }

      if (req.method === 'POST' && url.pathname === '/__control/messages') {
        const { key, responses = [], otherwise = null } = JSON.parse((await readBody(req)) || '{}');
        if (typeof key !== 'string' || !FIXTURE_KEY.test(key)) return send(res, 400, { error: 'fixture keys only' });
        if (!Array.isArray(responses)) return send(res, 400, { error: 'responses must be an array of steps' });
        try {
          const queue = responses.map((step, i) => {
            try {
              return resolveStep(step);
            } catch (err) {
              throw new Error(`responses[${i}]: ${err.message}`);
            }
          });
          let fallback = null;
          if (otherwise !== null) {
            try {
              fallback = resolveStep(otherwise);
            } catch (err) {
              throw new Error(`otherwise: ${err.message}`);
            }
          }
          scripts.set(key, { queue, otherwise: fallback });
        } catch (err) {
          return send(res, 400, { error: err.message });
        }
        if (!behaviors.has(key)) behaviors.set(key, 'valid');
        res.writeHead(204);
        return res.end();
      }

      if (req.method === 'GET' && url.pathname === '/__control/requests') {
        const key = url.searchParams.get('key');
        return send(res, 200, requests.filter((r) => key === null || r.apiKey === key));
      }

      if (url.pathname.startsWith('/v1/')) {
        const apiKey = req.headers['x-api-key'];
        const rawBody = await readBody(req);
        const entry = {
          at: new Date().toISOString(),
          // When the fake sent its answer (null until then, and for a dropped
          // connection), and when the exchange ended from either side: a client
          // that gives up early closes it before any answer. Together with `at`
          // they show how many calls were in flight at once.
          answeredAt: null,
          closedAt: null,
          method: req.method,
          path: url.pathname,
          apiKey: typeof apiKey === 'string' ? apiKey : null,
          authorization: req.headers.authorization ? 'present' : null,
          anthropicVersion: req.headers['anthropic-version'] ?? null,
          // Names only: a contract test can check the app sends nothing unexpected.
          headerNames: Object.keys(req.headers).sort(),
        };
        requests.push(entry);
        res.on('close', () => {
          entry.closedAt = new Date().toISOString();
        });

        if (!req.headers['anthropic-version']) {
          return apiError(res, 400, 'invalid_request_error', 'anthropic-version: header is required');
        }
        const behavior = typeof apiKey === 'string' ? behaviors.get(apiKey) : undefined;
        if (behavior === 'server-error') {
          // Echoes the key, like a careless upstream might, so a test can catch
          // an app that logs or forwards upstream error bodies.
          entry.answer = 500;
          return apiError(res, 500, 'api_error', `Internal server error while handling key ${apiKey}`);
        }
        if (behavior !== 'valid') return apiError(res, 401, 'authentication_error', 'invalid x-api-key');

        if (req.method === 'GET' && url.pathname === '/v1/models') {
          return send(res, 200, {
            data: MODELS,
            has_more: false,
            first_id: MODELS[0].id,
            last_id: MODELS[MODELS.length - 1].id,
          });
        }
        if (req.method === 'POST' && url.pathname === '/v1/messages') {
          return await answerMessages(req, res, apiKey, entry, rawBody);
        }
        return apiError(res, 404, 'not_found_error', 'Not found');
      }

      send(res, 404, { error: 'not_found' });
    } catch (err) {
      log(String(err?.stack ?? err));
      if (!res.headersSent) send(res, 500, { error: 'fake server error' });
    } finally {
      log(`${req.method} ${url.pathname} -> ${res.statusCode}`);
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 9200);
  const fixturesDir = process.env.FIXTURES_DIR ?? '/fixtures';
  // Bad fixtures stop the fake at startup, so the stack never comes up healthy with them.
  createFakeAnthropic({ fixturesDir }).listen(port, () => console.log(`fake Anthropic API on :${port}, fixtures from ${fixturesDir}`));
}

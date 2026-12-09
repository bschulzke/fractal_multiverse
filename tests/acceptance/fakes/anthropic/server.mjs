// Fake Anthropic API for the acceptance tests. Test-only: never deployed.
// No dependencies beyond Node's standard library.
//
// GET /v1/models answers like the real models-list endpoint. Which keys it
// accepts is set by the tests through the control endpoints below; every
// other key gets the real API's 401. Only sk-ant-FIXTURE-… keys are accepted
// by the control endpoint, so a real key can never be registered here.
//
// Control endpoints (reachable from the test runner only, never from the app's
// code paths under test):
//   POST /__control/keys      {"key": "sk-ant-FIXTURE-…", "behavior": "valid" | "server-error"}
//   GET  /__control/requests?key=sk-ant-FIXTURE-…   requests this server received with that key

import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 9200);
const FIXTURE_KEY = /^sk-ant-FIXTURE-[A-Za-z0-9_-]+$/;

const behaviors = new Map(); // key -> 'valid' | 'server-error'
const requests = []; // { at, method, path, apiKey, anthropicVersion }

const MODELS = [
  { type: 'model', id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-10-01T00:00:00Z' },
  { type: 'model', id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-10-01T00:00:00Z' },
  { type: 'model', id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5', created_at: '2026-10-01T00:00:00Z' },
];

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function apiError(res, status, type, message) {
  send(res, status, { type: 'error', error: { type, message } }, { 'request-id': `req_fixture_${Date.now()}` });
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://fake-anthropic');
  try {
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { status: 'ok' });

    if (req.method === 'POST' && url.pathname === '/__control/keys') {
      const { key, behavior = 'valid' } = await readJson(req);
      if (typeof key !== 'string' || !FIXTURE_KEY.test(key)) return send(res, 400, { error: 'fixture keys only' });
      if (!['valid', 'server-error'].includes(behavior)) return send(res, 400, { error: 'unknown behavior' });
      behaviors.set(key, behavior);
      res.writeHead(204);
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/__control/requests') {
      const key = url.searchParams.get('key');
      return send(res, 200, requests.filter((r) => key === null || r.apiKey === key));
    }

    if (url.pathname.startsWith('/v1/')) {
      const apiKey = req.headers['x-api-key'];
      requests.push({
        at: new Date().toISOString(),
        method: req.method,
        path: url.pathname,
        apiKey: typeof apiKey === 'string' ? apiKey : null,
        authorization: req.headers.authorization ? 'present' : null,
        anthropicVersion: req.headers['anthropic-version'] ?? null,
      });

      if (!req.headers['anthropic-version']) {
        return apiError(res, 400, 'invalid_request_error', 'anthropic-version: header is required');
      }
      const behavior = typeof apiKey === 'string' ? behaviors.get(apiKey) : undefined;
      if (behavior === 'server-error') {
        // Echoes the key, like a careless upstream might, so a test can catch
        // an app that logs or forwards upstream error bodies.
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
      return apiError(res, 404, 'not_found_error', 'Not found');
    }

    send(res, 404, { error: 'not_found' });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) send(res, 500, { error: 'fake server error' });
  } finally {
    console.log(`${req.method} ${url.pathname} -> ${res.statusCode}`);
  }
}).listen(PORT, () => console.log(`fake Anthropic API on :${PORT}`));

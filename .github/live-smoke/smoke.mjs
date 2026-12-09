// Live smoke test against the real Anthropic API (docs/verification.md,
// section 9, layer 3). Run weekly and by hand by .github/workflows/live-smoke.yml;
// never on pull requests. Uses the cheapest current Haiku and a few dozen tokens.
//
// It asserts only that the API accepts what we send and that its answers parse,
// never what the model said. It also checks the real API against the rules the
// fake Anthropic API enforces (tests/acceptance/fakes/anthropic/shape.mjs), so
// those rules, and the fixtures they guard, can't drift from the real thing:
//
// 1. The models list answers, and has a Haiku model.
// 2. A forced tool call that shape.mjs accepts is accepted, and the response
//    passes shape.mjs.
// 3. An unknown request field is refused with 400, as shape.mjs assumes.
// 4. An invalid key gets a 401 whose shape passes shape.mjs.
//
// The key is never printed; nor is anything the model wrote.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { checkRequest, checkResponse } from '../../tests/acceptance/fakes/anthropic/shape.mjs';

export const API = 'https://api.anthropic.com';
const VERSION = '2023-06-01';
const INVALID_KEY = 'sk-ant-FIXTURE-live-smoke-invalid';

export function smokeRequest(model) {
  return {
    model,
    max_tokens: 100,
    messages: [{ role: 'user', content: 'In five words or fewer, title an alternate history in which a fictional town council votes against building a bridge.' }],
    tools: [
      {
        name: 'record_title',
        description: 'Record the title.',
        input_schema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      },
    ],
    tool_choice: { type: 'tool', name: 'record_title' },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs the checks. Returns { status: 'passed' | 'failed', lines }. A missing
 * key fails: a run that checked nothing must not look like a pass.
 * fetch and wait are injectable so the checks themselves can be tested offline.
 */
export async function smoke({ key, fetch = globalThis.fetch, wait = sleep, api = API }) {
  const lines = [];
  const failures = [];
  const fail = (what) => {
    failures.push(what);
    lines.push(`- ❌ ${what}`);
  };
  const pass = (what) => lines.push(`- ✅ ${what}`);
  if (!key) {
    return {
      status: 'failed',
      lines: [
        '- ❌ NOT RUN: this job got no `ANTHROPIC_API_KEY`. Check that the secret is in the environment named exactly `live-smoke` (Settings → Environments; a workflow that names a missing environment creates an empty one), then run this workflow again (docs/verification.md, section 9).',
      ],
    };
  }

  const call = async (method, path, { apiKey = key, body } = {}) => {
    const res = await fetch(`${api}${path}`, {
      method,
      headers: { 'x-api-key': apiKey, 'anthropic-version': VERSION, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: Object.fromEntries(res.headers), body: json };
  };
  const errorType = (r) => r.body?.error?.type ?? 'no error type';

  // 1. Models list.
  const models = await call('GET', '/v1/models?limit=1000');
  let model = null;
  if (models.status !== 200 || !Array.isArray(models.body?.data)) {
    fail(`models list: expected 200 with data, got ${models.status} (${errorType(models)})`);
  } else {
    const haiku = models.body.data
      .filter((m) => typeof m?.id === 'string' && m.id.includes('haiku') && typeof m.created_at === 'string')
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (haiku.length === 0) fail('models list: no Haiku model with an id and created_at');
    else {
      model = haiku[0].id;
      pass(`models list: ${models.body.data.length} models; newest Haiku is \`${model}\``);
    }
  }

  // 2. A forced tool call.
  if (model) {
    const request = smokeRequest(model);
    const requestProblems = checkRequest(request);
    if (requestProblems.length > 0) {
      fail(`the smoke request breaks shape.mjs's own rules: ${requestProblems.join('; ')}`);
    } else {
      let r;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        r = await call('POST', '/v1/messages', { body: request });
        if (r.status !== 429 && r.status !== 529) break;
        if (attempt < 3) await wait(Math.min(Number(r.headers['retry-after']) || 10, 30) * 1000);
      }
      const problems = checkResponse(r);
      if (r.status !== 200) fail(`messages: expected 200, got ${r.status} (${errorType(r)})`);
      if (problems.length > 0) fail(`messages: the real response breaks shape.mjs's rules: ${problems.join('; ')}`);
      const tool = Array.isArray(r.body?.content) ? r.body.content.find((b) => b?.type === 'tool_use') : undefined;
      if (r.status === 200 && (r.body.stop_reason !== 'tool_use' || tool?.name !== 'record_title' || typeof tool.input !== 'object')) {
        fail(`messages: expected a record_title tool call, got stop_reason ${r.body.stop_reason}`);
      }
      if (r.status === 200 && problems.length === 0 && failures.length === 0) {
        pass(`messages: 200, stop_reason \`${r.body.stop_reason}\`, ${r.body.usage.input_tokens} input and ${r.body.usage.output_tokens} output tokens; the response passes shape.mjs`);
      }
    }

    // 3. Unknown fields are refused (shape.mjs refuses them too).
    const extra = await call('POST', '/v1/messages', { body: { ...request, fixture_unknown_field: true } });
    if (extra.status === 400 && errorType(extra) === 'invalid_request_error') pass('an unknown request field is refused with 400 invalid_request_error, as shape.mjs assumes');
    else fail(`an unknown request field: expected 400 invalid_request_error, got ${extra.status} (${errorType(extra)}); shape.mjs is stricter than the real API`);
  }

  // 4. An invalid key.
  const denied = await call('POST', '/v1/messages', { apiKey: INVALID_KEY, body: smokeRequest(model ?? 'claude-haiku-4-5') });
  const deniedProblems = checkResponse(denied);
  if (denied.status !== 401) fail(`invalid key: expected 401, got ${denied.status}`);
  else if (deniedProblems.length > 0) fail(`invalid key: the real 401 breaks shape.mjs's rules: ${deniedProblems.join('; ')}`);
  else pass(`invalid key: 401 \`${errorType(denied)}\`, and the response passes shape.mjs`);

  return { status: failures.length === 0 ? 'passed' : 'failed', lines };
}

/** Never let a key into the output, whatever went wrong. */
export function redact(text, key) {
  let out = text.replace(/sk-ant-(?!FIXTURE-)[A-Za-z0-9_-]+/g, 'sk-ant-[REDACTED]');
  if (key) out = out.split(key).join('[REDACTED]');
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const key = process.env.ANTHROPIC_API_KEY ?? '';
  let result;
  try {
    result = await smoke({ key });
  } catch (err) {
    result = { status: 'failed', lines: [`- ❌ the smoke test crashed: ${err?.message ?? err}`] };
  }
  const report = redact(`## Live smoke test: ${result.status}\n\n${result.lines.join('\n')}\n`, key);
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  if (!key) console.log('::error::Live smoke test NOT RUN: no ANTHROPIC_API_KEY reached this job from the live-smoke environment.');
  process.exit(result.status === 'failed' ? 1 : 0);
}

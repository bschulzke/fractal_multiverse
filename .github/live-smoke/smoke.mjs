// Live smoke test against the real Anthropic API (docs/verification.md,
// section 9, layer 3). Run weekly and by hand by .github/workflows/live-smoke.yml;
// never on pull requests. Uses small max_tokens and the lowest effort.
//
// It asserts only that the API accepts what we send and that its answers parse,
// never what the model said. It checks the real API against the rules the fake
// Anthropic API enforces (tests/acceptance/fakes/anthropic/shape.mjs), so those
// rules, and the fixtures they guard, can't drift from the real thing. For the
// newest model of each family (Opus, Sonnet, Haiku):
//
// 1. The model has an entry in shape.mjs's MODEL_RULES (a new model fails
//    until someone adds one).
// 2. The request shape the app uses (a strict tool, tool_choice auto, low
//    effort) is accepted and answered with a tool call that passes shape.mjs.
// 3. Each rule in its entry holds: a forced tool call, sampling parameters and
//    a prefilled answer are refused (400, free) where the entry says so; a
//    forced tool call is answered where it says that's accepted.
//
// Then, once: an unknown request field is refused with 400, and an invalid key
// gets a 401 that passes shape.mjs.
//
// The key is never printed; nor is anything the model wrote.

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { checkRequest, checkResponse, MODEL_RULES } from '../../tests/acceptance/fakes/anthropic/shape.mjs';

export const API = 'https://api.anthropic.com';
const VERSION = '2023-06-01';
const INVALID_KEY = 'sk-ant-FIXTURE-live-smoke-invalid';

export const FAMILIES = ['opus', 'sonnet', 'haiku'];
const TOOL = 'record_title';

/** The request shape the app uses: a strict tool, tool_choice auto, low effort, no sampling parameters. */
export function smokeRequest(model) {
  return {
    model,
    max_tokens: 4096,
    output_config: { effort: 'low' },
    system: `Answer only by calling the ${TOOL} tool.`,
    messages: [{ role: 'user', content: 'In five words or fewer, title an alternate history in which a fictional town council votes against building a bridge.' }],
    tools: [
      {
        name: TOOL,
        description: 'Record the title.',
        strict: true,
        input_schema: { type: 'object', properties: { title: { type: 'string', description: 'Five words or fewer.' } }, required: ['title'], additionalProperties: false },
      },
    ],
    tool_choice: { type: 'auto' },
  };
}

/** Probes for each rule in MODEL_RULES: a request that the rule says the model refuses (or, for forcedToolChoice, accepts). */
export function ruleProbes(model) {
  const base = smokeRequest(model);
  return {
    forcedToolChoice: { ...base, max_tokens: 200, output_config: undefined, tool_choice: { type: 'tool', name: TOOL } },
    // max_tokens kept small: if the real API accepts these after all, the answer costs little.
    samplingParams: { ...base, max_tokens: 64, temperature: 0.5 },
    prefill: { ...base, max_tokens: 64, messages: [...base.messages, { role: 'assistant', content: 'The title is' }] },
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

  const toolCall = (r) => (Array.isArray(r.body?.content) ? r.body.content.find((b) => b?.type === 'tool_use') : undefined);
  const refused = (r) => r.status === 400 && errorType(r) === 'invalid_request_error';
  const withRetries = async (body) => {
    let r;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      r = await call('POST', '/v1/messages', { body: JSON.parse(JSON.stringify(body)) });
      if (r.status !== 429 && r.status !== 529) break;
      if (attempt < 3) await wait(Math.min(Number(r.headers['retry-after']) || 10, 30) * 1000);
    }
    return r;
  };

  // The newest model of each family.
  const models = await call('GET', '/v1/models?limit=1000');
  const newest = {};
  if (models.status !== 200 || !Array.isArray(models.body?.data)) {
    fail(`models list: expected 200 with data, got ${models.status} (${errorType(models)})`);
  } else {
    for (const family of FAMILIES) {
      const found = models.body.data
        .filter((m) => typeof m?.id === 'string' && m.id.includes(family) && typeof m.created_at === 'string')
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
      if (!found) fail(`models list: no ${family} model with an id and created_at`);
      else newest[family] = found.id;
    }
    pass(`models list: ${models.body.data.length} models; newest: ${FAMILIES.map((f) => `\`${newest[f] ?? '?'}\``).join(', ')}`);
  }

  for (const family of FAMILIES) {
    const model = newest[family];
    if (!model) continue;
    const rules = MODEL_RULES[model];
    if (!rules) {
      fail(`${model}: no entry in shape.mjs's MODEL_RULES. Add one from Anthropic's migration guide for this model, so the fake knows what it refuses`);
      continue;
    }

    // The app's request shape.
    const request = smokeRequest(model);
    const own = checkRequest(request);
    if (own.length > 0) {
      fail(`${model}: the smoke request breaks shape.mjs's own rules: ${own.join('; ')}`);
    } else {
      let r = await withRetries(request);
      // With tool_choice auto the model may answer in text; the app treats that as malformed and retries once, and so do we.
      if (r.status === 200 && !toolCall(r)) r = await withRetries(request);
      const problems = checkResponse(r);
      const tool = toolCall(r);
      if (r.status !== 200) fail(`${model}: the app's request shape: expected 200, got ${r.status} (${errorType(r)})`);
      else if (problems.length > 0) fail(`${model}: the real response breaks shape.mjs's rules: ${problems.join('; ')}`);
      else if (r.body.stop_reason !== 'tool_use' || tool?.name !== TOOL || typeof tool.input !== 'object') fail(`${model}: expected a ${TOOL} tool call, got stop_reason ${r.body.stop_reason} twice`);
      else pass(`${model}: the app's request shape (strict tool, tool_choice auto, low effort) is answered with a tool call; ${r.body.usage.input_tokens} input and ${r.body.usage.output_tokens} output tokens; the response passes shape.mjs`);
    }

    // Each rule in its MODEL_RULES entry.
    const probes = ruleProbes(model);
    for (const [rule, accepted] of Object.entries(rules)) {
      if (accepted && rule !== 'forcedToolChoice') continue; // an accepted setting costs tokens and the app doesn't use it: nothing to prove
      const r = await withRetries(probes[rule]);
      if (!accepted) {
        if (refused(r)) pass(`${model}: ${rule} is refused (400), as MODEL_RULES says`);
        else fail(`${model}: MODEL_RULES says ${rule} is refused, but the real API answered ${r.status} (${errorType(r)}): shape.mjs is stricter than the real API`);
      } else if (r.status === 200 && toolCall(r) && checkResponse(r).length === 0) {
        pass(`${model}: a forced tool call is answered, as MODEL_RULES says`);
      } else {
        fail(`${model}: MODEL_RULES says a forced tool call is accepted, but the real API answered ${r.status} (${errorType(r)})${refused(r) ? ': the fake lets through a request the real API refuses' : ''}`);
      }
    }
  }

  // Unknown fields are refused (shape.mjs refuses them too).
  const anyModel = newest.haiku ?? Object.values(newest)[0];
  if (anyModel) {
    const extra = await call('POST', '/v1/messages', { body: { ...smokeRequest(anyModel), fixture_unknown_field: true } });
    if (refused(extra)) pass('an unknown request field is refused with 400 invalid_request_error, as shape.mjs assumes');
    else fail(`an unknown request field: expected 400 invalid_request_error, got ${extra.status} (${errorType(extra)}); shape.mjs is stricter than the real API`);
  }

  // 4. An invalid key.
  const denied = await call('POST', '/v1/messages', { apiKey: INVALID_KEY, body: smokeRequest(anyModel ?? 'claude-haiku-5-5') });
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

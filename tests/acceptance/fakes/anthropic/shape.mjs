// The shape of Messages API requests and responses, as the fake Anthropic API
// enforces it (docs/verification.md, section 9). One copy, used in three places:
//
// - fakes/anthropic/server.mjs checks every request the app sends (the
//   contract tests' first line) and every response a test scripts, so fixtures
//   can't drift into shapes the real API never returns;
// - fakes/anthropic/server.test.mjs checks every fixture in tests/fixtures/claude;
// - .github/live-smoke/smoke.mjs checks a real request and real responses
//   against it every week, so this file can't drift from the real API either.
//
// Each check returns a list of problems; an empty list means the shape is fine.
// Unknown response fields are allowed (the API adds fields over time); unknown
// request fields are not (the API rejects them too).
//
// Some rules depend on the model (MODEL_RULES): what one model accepts, another
// refuses. Every model the fake serves has an entry, and the weekly smoke test
// checks the newest real model of each family against its entry.

const REQUEST_FIELDS = new Set([
  'model', 'max_tokens', 'messages', 'system', 'tools', 'tool_choice', 'temperature', 'top_p', 'top_k',
  'stop_sequences', 'metadata', 'stream', 'thinking', 'service_tier', 'output_config',
]);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * What each model refuses with a 400, beyond the shape every model shares:
 * - forcedToolChoice: accepts tool_choice of type "tool" or "any";
 * - samplingParams: accepts temperature, top_p and top_k;
 * - prefill: accepts a conversation that ends with an assistant turn.
 * Sources: Anthropic's migration guides for Claude Opus 5.5, Sonnet 5.5 and
 * Haiku 5.5. The 5.5 entries are the real models' IDs, and the weekly smoke
 * test checks them against the real API. The rest are models only the fake
 * serves (several per family, for the newest-model tests), with the older
 * generation's rules.
 */
export const MODEL_RULES = {
  'claude-opus-5-5': { forcedToolChoice: false, samplingParams: false, prefill: false },
  'claude-sonnet-5-5': { forcedToolChoice: false, samplingParams: false, prefill: false },
  'claude-haiku-5-5': { forcedToolChoice: true, samplingParams: false, prefill: false },
  'claude-opus-5-1': { forcedToolChoice: true, samplingParams: true, prefill: true },
  'claude-sonnet-5-1': { forcedToolChoice: true, samplingParams: true, prefill: true },
  'claude-sonnet-5-0': { forcedToolChoice: true, samplingParams: true, prefill: true },
  'claude-haiku-5-0': { forcedToolChoice: true, samplingParams: true, prefill: true },
  'claude-opus-4-9': { forcedToolChoice: true, samplingParams: true, prefill: true },
};

/** JSON Schema keywords a strict tool can't use. Anthropic's SDKs strip them before sending, and the API documents no support for them. */
const STRICT_UNSUPPORTED = ['minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'maxItems'];

/** Problems with a strict tool's input_schema: every object closed, and no keyword strict mode can't honour. */
function strictSchemaProblems(schema, at, problems) {
  if (!isObject(schema)) return;
  if (schema.type === 'object' && schema.additionalProperties !== false) problems.push(`${at}: strict tool schemas need additionalProperties: false on every object`);
  for (const k of STRICT_UNSUPPORTED) if (k in schema) problems.push(`${at}.${k}: not supported in a strict tool's schema`);
  if (isInt(schema.minItems) && schema.minItems > 1) problems.push(`${at}.minItems: a strict tool's schema supports only 0 or 1`);
  for (const [k, v] of Object.entries(isObject(schema.properties) ? schema.properties : {})) strictSchemaProblems(v, `${at}.properties.${k}`, problems);
  if (schema.items !== undefined) strictSchemaProblems(schema.items, `${at}.items`, problems);
}
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded']);
/** HTTP status for each error type the API documents. */
export const ERROR_STATUS = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529,
};

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v) => Number.isInteger(v);
const nonEmptyString = (v) => typeof v === 'string' && v.length > 0;

function checkContentBlocks(blocks, where, problems, { request }) {
  if (!Array.isArray(blocks)) return problems.push(`${where} must be an array of content blocks`);
  blocks.forEach((b, i) => {
    const at = `${where}[${i}]`;
    if (!isObject(b) || typeof b.type !== 'string') return problems.push(`${at} must be an object with a type`);
    switch (b.type) {
      case 'text':
        if (typeof b.text !== 'string') problems.push(`${at}.text must be a string`);
        if (request && b.text === '') problems.push(`${at}.text must not be empty`);
        break;
      case 'tool_use':
        if (!nonEmptyString(b.id)) problems.push(`${at}.id must be a non-empty string`);
        else if (!request && !b.id.startsWith('toolu_')) problems.push(`${at}.id must start with toolu_`);
        if (!nonEmptyString(b.name)) problems.push(`${at}.name must be a non-empty string`);
        if (!isObject(b.input)) problems.push(`${at}.input must be an object`);
        break;
      case 'tool_result':
        if (!request) problems.push(`${at}: tool_result blocks appear only in requests`);
        if (!nonEmptyString(b.tool_use_id)) problems.push(`${at}.tool_use_id must be a non-empty string`);
        break;
      case 'thinking':
        if (typeof b.thinking !== 'string' || typeof b.signature !== 'string') problems.push(`${at} needs string thinking and signature`);
        break;
      case 'redacted_thinking':
        if (typeof b.data !== 'string') problems.push(`${at}.data must be a string`);
        break;
      default:
        // Images, documents, server tools and so on: allowed, but the shape isn't checked here.
        break;
    }
  });
}

/** Problems with a Messages API request body (POST /v1/messages). */
export function checkRequest(body) {
  const problems = [];
  if (!isObject(body)) return ['the request body must be a JSON object'];
  for (const k of Object.keys(body)) {
    if (!REQUEST_FIELDS.has(k)) problems.push(`${k}: Extra inputs are not permitted (if the real API now accepts it, add it to shape.mjs)`);
  }
  if (!nonEmptyString(body.model)) problems.push('model must be a non-empty string');
  if (!isInt(body.max_tokens) || body.max_tokens < 1) problems.push('max_tokens must be an integer of at least 1');
  if (body.stream === true) problems.push('stream: the fake Anthropic API does not stream; extend it first if the app needs streaming');

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    problems.push('messages must be a non-empty array');
  } else {
    body.messages.forEach((m, i) => {
      const at = `messages[${i}]`;
      if (!isObject(m)) return problems.push(`${at} must be an object`);
      if (m.role !== 'user' && m.role !== 'assistant') problems.push(`${at}.role must be "user" or "assistant"`);
      if (typeof m.content === 'string') {
        if (m.content === '') problems.push(`${at}.content must not be empty`);
      } else {
        checkContentBlocks(m.content, `${at}.content`, problems, { request: true });
      }
    });
  }

  if (body.system !== undefined) {
    if (Array.isArray(body.system)) {
      body.system.forEach((b, i) => {
        if (!isObject(b) || b.type !== 'text' || !nonEmptyString(b.text)) problems.push(`system[${i}] must be a non-empty text block`);
      });
    } else if (typeof body.system !== 'string') {
      problems.push('system must be a string or an array of text blocks');
    }
  }

  const toolNames = new Set();
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) {
      problems.push('tools must be an array');
    } else {
      body.tools.forEach((t, i) => {
        const at = `tools[${i}]`;
        if (!isObject(t)) return problems.push(`${at} must be an object`);
        if (t.type !== undefined && t.type !== 'custom') return; // a server tool: not checked here
        if (typeof t.name !== 'string' || !TOOL_NAME.test(t.name)) problems.push(`${at}.name must match ${TOOL_NAME}`);
        else if (toolNames.has(t.name)) problems.push(`${at}.name "${t.name}" is used twice`);
        toolNames.add(t.name);
        if (t.description !== undefined && typeof t.description !== 'string') problems.push(`${at}.description must be a string`);
        if (!isObject(t.input_schema) || t.input_schema.type !== 'object') problems.push(`${at}.input_schema must be a JSON schema with type "object"`);
        if (t.strict !== undefined && typeof t.strict !== 'boolean') problems.push(`${at}.strict must be true or false`);
        if (t.strict === true) strictSchemaProblems(t.input_schema, `${at}.input_schema`, problems);
      });
    }
  }

  if (body.tool_choice !== undefined) {
    const c = body.tool_choice;
    if (!isObject(c) || !['auto', 'any', 'tool', 'none'].includes(c.type)) {
      problems.push('tool_choice.type must be auto, any, tool or none');
    } else if (c.type === 'tool' && !toolNames.has(c.name)) {
      problems.push(`tool_choice names tool "${c.name}", which is not in tools`);
    } else if (c.type !== 'none' && toolNames.size === 0) {
      problems.push('tool_choice needs tools');
    }
  }

  if (body.output_config !== undefined) {
    const o = body.output_config;
    if (!isObject(o)) problems.push('output_config must be an object');
    else {
      for (const k of Object.keys(o)) if (k !== 'effort' && k !== 'format') problems.push(`output_config.${k}: Extra inputs are not permitted`);
      if (o.effort !== undefined && !EFFORTS.has(o.effort)) problems.push(`output_config.effort must be one of ${[...EFFORTS].join(', ')}`);
      if (o.format !== undefined && !(isObject(o.format) && o.format.type === 'json_schema' && isObject(o.format.schema))) problems.push('output_config.format must be { type: "json_schema", schema }');
    }
  }

  // Rules that depend on the model (MODEL_RULES). An unknown model is the server's 404, not a shape problem.
  const rules = MODEL_RULES[body.model];
  if (rules) {
    const c = body.tool_choice;
    if (!rules.forcedToolChoice && isObject(c) && (c.type === 'tool' || c.type === 'any')) {
      problems.push('tool_choice: type "tool" and "any" are not supported for this model.');
    }
    if (!rules.samplingParams) {
      for (const k of ['temperature', 'top_p', 'top_k']) if (body[k] !== undefined) problems.push(`${k}: sampling parameters are not supported for this model.`);
    }
    const last = Array.isArray(body.messages) ? body.messages[body.messages.length - 1] : undefined;
    if (!rules.prefill && isObject(last) && last.role === 'assistant') {
      problems.push('This model does not support assistant message prefill. The conversation must end with a user message.');
    }
  }

  if (body.temperature !== undefined && !(typeof body.temperature === 'number' && body.temperature >= 0 && body.temperature <= 1)) {
    problems.push('temperature must be a number from 0 to 1');
  }
  if (body.stop_sequences !== undefined && !(Array.isArray(body.stop_sequences) && body.stop_sequences.every(nonEmptyString))) {
    problems.push('stop_sequences must be an array of non-empty strings');
  }
  return problems;
}

/**
 * Problems with a Messages API response: { status, headers, body }.
 * Header names are case-insensitive.
 */
export function checkResponse({ status, headers = {}, body }) {
  const problems = [];
  const header = (name) => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
  if (!isInt(status)) return ['status must be an integer'];
  if (!isObject(body)) return ['body must be a JSON object'];

  if (status === 200) {
    if (body.type !== 'message') problems.push('type must be "message"');
    if (!nonEmptyString(body.id) || !body.id.startsWith('msg_')) problems.push('id must start with msg_');
    if (body.role !== 'assistant') problems.push('role must be "assistant"');
    if (!nonEmptyString(body.model)) problems.push('model must be a non-empty string');
    checkContentBlocks(body.content, 'content', problems, { request: false });
    if (!STOP_REASONS.has(body.stop_reason)) problems.push(`stop_reason must be one of ${[...STOP_REASONS].join(', ')}`);
    if (body.stop_sequence !== null && typeof body.stop_sequence !== 'string') problems.push('stop_sequence must be a string or null');
    if (body.stop_reason === 'tool_use' && !(Array.isArray(body.content) && body.content.some((b) => b?.type === 'tool_use'))) {
      problems.push('stop_reason "tool_use" needs a tool_use block in content');
    }
    if (!isObject(body.usage) || !isInt(body.usage.input_tokens) || !isInt(body.usage.output_tokens)) {
      problems.push('usage must have integer input_tokens and output_tokens');
    }
    return problems;
  }

  if (body.type !== 'error' || !isObject(body.error)) return ['an error response must be { type: "error", error: { type, message } }'];
  const expected = ERROR_STATUS[body.error.type];
  if (expected === undefined) problems.push(`error.type "${body.error.type}" is not one the API documents`);
  else if (expected !== status) problems.push(`error.type "${body.error.type}" comes with status ${expected}, not ${status}`);
  if (typeof body.error.message !== 'string') problems.push('error.message must be a string');
  if (status === 429 && !/^\d+$/.test(String(header('retry-after') ?? ''))) problems.push('a 429 needs a retry-after header in whole seconds');
  return problems;
}

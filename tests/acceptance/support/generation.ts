// Generation: the API contract the tests use, the request contract the app
// must send to Claude, inline Claude answers, and database checks. See
// README.md, "Generation", for the contract in prose.
//
//   POST /api/trees/{treeId}/generate                    { idempotencyKey? }  start: 202 { projectedNodes, projectedCalls }
//   POST /api/trees/{treeId}/nodes/{nodeId}/expand        lazy trees: generate one node's children; 202
//   POST /api/trees/{treeId}/nodes/{nodeId}/retry         a node in status error: generate again; 202
//   GET  /api/trees/{treeId}/events                       server-sent events: `node` events with a NodeDto
import pg from 'pg';
import { describe as describeRes, type ApiClient, type ApiResult } from './api.ts';
import { query } from './db.ts';
import { databaseUrl } from './env.ts';
import { messageRequestsWithKey, newValidKey, type MessagesStep, type ReceivedRequest } from './fake-anthropic.ts';
import { randomUUID } from './ids.ts';
import { signIn, type Session } from './session.ts';
import type { Browser } from './test.ts';
import { NODE_CAP, type NodeDto } from './trees.ts';

// ------------------------------------------------------------------ contract

/** Values SPEC.md doesn't set, proposed here (listed in the PR). Change them here and the tests follow. */
export const GENERATION = {
  /**
   * The tool every generation call offers, marked strict, with tool_choice auto
   * and a prompt that says to call it. Claude Opus 5.5 and Sonnet 5.5 refuse a
   * forced tool_choice (400), so no model gets one.
   */
  toolName: 'record_children',
  /** output_config.effort on every call: these models think before answering, and the user pays for it with their own key. */
  effort: 'low',
  /** max_tokens must be a whole number in this range. It covers the model's thinking as well as its answer. */
  maxTokens: { min: 4096, max: 32000 },
  /** Ancestors sent in full; older ones are sent as one line (SPEC.md, "Context sent with each call"). */
  ancestorsInFull: 4,
  /** Claude calls in flight at once, per user (SPEC.md, "Limits"). */
  maxInFlightPerUser: 4,
  /** Anthropic__TimeoutSeconds in compose.test.yml: the app gives up on a Claude call after this long. */
  callTimeoutSeconds: 6,
  /** Calls per job: the first, plus one automatic retry for malformed output or a transient failure. */
  maxCallsPerJob: 2,
  /** How long an abandoned job may stay unresolved after the app restarts. */
  abandonedJobSeconds: 60,
  /** Request headers the app may send to the Anthropic API; nothing else identifying. */
  allowedHeaders: ['accept', 'accept-encoding', 'anthropic-version', 'connection', 'content-length', 'content-type', 'host', 'transfer-encoding', 'user-agent', 'x-api-key'],
};

/** Field limits from SPEC.md, "Limits (starting values)". */
export const FIELD_LIMITS = { title: 120, summary: 1200, divergence: 200, timeLabel: 60 };

export interface Projection {
  projectedNodes: number;
  projectedCalls: number;
}

/** A node as GET /api/trees/{id} returns it once generation exists: NodeDto plus the error shown for status error. */
export interface GenNodeDto extends NodeDto {
  /** For status error: a short, generic message for the user. Otherwise null. */
  error: string | null;
}

/** b + b² + … + b^d nodes and 1 + b + … + b^(d−1) calls (SPEC.md, "Generation > Size"). */
export function fullSize(b: number, d: number): Projection {
  let projectedNodes = 0;
  let projectedCalls = 0;
  for (let level = 1; level <= d; level++) {
    projectedNodes += b ** level;
    projectedCalls += b ** (level - 1);
  }
  return { projectedNodes, projectedCalls };
}

/** Lazy mode's first step: two levels (one if the tree's depth is 1). */
export function lazySize(b: number, d: number): Projection {
  return fullSize(b, Math.min(d, 2));
}

// ---------------------------------------------------------------- HTTP calls

export const startGeneration = (api: ApiClient, treeId: string, body: unknown = {}) => api.call('POST', `/api/trees/${treeId}/generate`, body);
export const expandNode = (api: ApiClient, treeId: string, nodeId: string) => api.call('POST', `/api/trees/${treeId}/nodes/${nodeId}/expand`, {});
export const retryNode = (api: ApiClient, treeId: string, nodeId: string) => api.call('POST', `/api/trees/${treeId}/nodes/${nodeId}/retry`, {});
export const eventsPath = (treeId: string) => `/api/trees/${treeId}/events`;

/** Problems with a 202 start/expand/retry response: its status and projection. */
export function acceptedProblems(res: ApiResult, expected: Projection, what: string): string[] {
  if (res.status !== 202) return [`${what}: expected 202, got ${describeRes(res)}`];
  const body = (res.json ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  if (body.projectedNodes !== expected.projectedNodes) problems.push(`${what}: projectedNodes should be ${expected.projectedNodes}, got ${JSON.stringify(body.projectedNodes)}`);
  if (body.projectedCalls !== expected.projectedCalls) problems.push(`${what}: projectedCalls should be ${expected.projectedCalls}, got ${JSON.stringify(body.projectedCalls)}`);
  return problems;
}

// --------------------------------------------------------- Claude answers

let answerIds = 0;

export interface ChildContent {
  title: string;
  summary: string;
  timeLabel: string;
  timeOffset: number;
  divergence: string;
}

/**
 * The content of child `i` (from 1) of an answer labelled `label`. Every field
 * carries the label and a field tag, so a test can find each one in a later
 * request and tell full text (summary, divergence) from a one-line mention (title).
 */
export function childContent(label: string, i: number): ChildContent {
  const tag = `${label}.k${i}`;
  return {
    title: `Event [${tag}]`,
    summary: `A synthetic alternate event. Summary text <${tag}:summary>.`,
    timeLabel: `Year ${i}`,
    timeOffset: i,
    divergence: `Divergence text <${tag}:divergence>`,
  };
}

/**
 * A valid answer from the generation tool with exactly `n` children (an inline
 * response the fake checks against the real API's shape). Optionally delayed.
 */
export function childrenAnswer(n: number, label = `a${++answerIds}`, delayMs = 0): MessagesStep {
  const children = Array.from({ length: n }, (_, i) => childContent(label, i + 1));
  const step: MessagesStep = {
    response: {
      status: 200,
      body: {
        id: 'msg_inline',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        // The 5.5 models think first by default; the API leaves the thinking text out, so the block arrives empty.
        content: [
          { type: 'thinking', thinking: '', signature: 'sig_fixture' },
          { type: 'tool_use', id: `toolu_inline_${label.replace(/[^A-Za-z0-9_]/g, '_')}`, name: GENERATION.toolName, input: { children } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 900, output_tokens: 150 * n },
      },
    },
  };
  return delayMs > 0 ? { ...step, delayMs } : step;
}

/** The label of call number `i` (from 0) in a script built by numberedAnswers. */
export const callLabel = (i: number) => `c${String(i).padStart(3, '0')}`;

/** `count` answers of `n` children each, labelled by position (callLabel), so request i got answer i. */
export function numberedAnswers(count: number, n: number, delayMs = 0, label: (i: number) => string = callLabel): MessagesStep[] {
  return Array.from({ length: count }, (_, i) => childrenAnswer(n, label(i), delayMs));
}

// ------------------------------------------------------- what the app sent

export interface ToolRequest {
  model: string;
  max_tokens: number;
  system?: string | { type: string; text: string }[];
  messages: { role: string; content: string | { type: string; text?: string }[] }[];
  tools?: { name: string; description?: string; strict?: boolean; input_schema: Record<string, unknown> }[];
  tool_choice?: { type: string; name?: string };
  output_config?: { effort?: string; format?: unknown };
  metadata?: unknown;
  stream?: unknown;
  thinking?: unknown;
  temperature?: unknown;
  top_p?: unknown;
  top_k?: unknown;
}

/** All the text of a request: system prompt and every message, joined. */
export function requestText(body: unknown): string {
  const b = (body ?? {}) as ToolRequest;
  const parts: string[] = [];
  if (typeof b.system === 'string') parts.push(b.system);
  else if (Array.isArray(b.system)) parts.push(...b.system.map((s) => s.text ?? ''));
  for (const m of b.messages ?? []) {
    if (typeof m.content === 'string') parts.push(m.content);
    else for (const block of m.content ?? []) if (typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** The Messages API calls the fake received with this key, in order of arrival. */
export const claudeCalls = (key: string) => messageRequestsWithKey(key);

/**
 * Problems with one generation request against the request contract:
 * the forced tool, its schema asking for exactly `n` children with SPEC.md's
 * field limits, a bounded max_tokens, and nothing identifying.
 */
export function requestContractProblems(req: ReceivedRequest, n: number, what: string): string[] {
  const problems: string[] = [];
  const b = (req.body ?? {}) as ToolRequest;
  if (req.problems?.length) problems.push(`${what}: the fake refused the request: ${req.problems.join('; ')}`);
  const tools = b.tools ?? [];
  const tool = tools.find((t) => t.name === GENERATION.toolName);
  if (tools.length !== 1 || !tool) problems.push(`${what}: tools should be exactly one tool named "${GENERATION.toolName}", got ${JSON.stringify(tools.map((t) => t.name))}`);
  if (tool && tool.strict !== true) problems.push(`${what}: the ${GENERATION.toolName} tool should be marked strict: true`);
  if (b.tool_choice !== undefined && b.tool_choice.type !== 'auto') {
    problems.push(`${what}: tool_choice should be { type: "auto" } (or left out): Opus 5.5 and Sonnet 5.5 refuse a forced tool call, got ${JSON.stringify(b.tool_choice)}`);
  }
  if (!requestText(b).includes(GENERATION.toolName)) problems.push(`${what}: the prompt should tell the model to answer by calling ${GENERATION.toolName}`);
  if (b.output_config?.effort !== GENERATION.effort) problems.push(`${what}: output_config.effort should be "${GENERATION.effort}", got ${JSON.stringify(b.output_config?.effort)}`);
  if (!Number.isInteger(b.max_tokens) || b.max_tokens < GENERATION.maxTokens.min || b.max_tokens > GENERATION.maxTokens.max) {
    problems.push(`${what}: max_tokens should be a whole number from ${GENERATION.maxTokens.min} to ${GENERATION.maxTokens.max}, got ${JSON.stringify(b.max_tokens)}`);
  }
  if (b.metadata !== undefined) problems.push(`${what}: the request carries metadata (nothing identifying may be sent)`);
  for (const k of ['stream', 'thinking', 'temperature', 'top_p', 'top_k'] as const) {
    if (b[k] !== undefined) problems.push(`${what}: the request sets ${k}, which the contract leaves out`);
  }
  if (b.messages?.at(-1)?.role !== 'user') problems.push(`${what}: the last message should be the user's (no prefilled answer)`);
  if (tool) problems.push(...schemaProblems(tool.input_schema, n).map((p) => `${what}: input_schema ${p}`));
  return problems;
}

/**
 * The tool's input schema: { children: [{ title, summary, timeLabel, timeOffset, divergence }] }, every field
 * required and every object closed (additionalProperties: false), as strict tools need. Strict schemas can't
 * carry length limits or item counts, so the count and SPEC.md's limits go in the prompt and descriptions, and
 * the app checks them on every answer (see Validation). `n` is kept for the callers; the count isn't in the schema.
 */
export function schemaProblems(schema: Record<string, unknown>, _n: number): string[] {
  const problems: string[] = [];
  const obj = (v: unknown) => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});
  if (schema.type !== 'object') problems.push(`type should be "object"`);
  if (schema.additionalProperties !== false) problems.push(`should set additionalProperties: false`);
  if (!(Array.isArray(schema.required) && schema.required.includes('children'))) problems.push(`should require "children"`);
  const children = obj(obj(schema.properties).children);
  if (children.type !== 'array') problems.push(`children.type should be "array", got ${JSON.stringify(children.type)}`);
  const item = obj(children.items);
  if (item.type !== 'object') problems.push(`children.items.type should be "object"`);
  if (item.additionalProperties !== false) problems.push(`children.items should set additionalProperties: false`);
  const required = Array.isArray(item.required) ? item.required : [];
  const props = obj(item.properties);
  for (const field of ['title', 'summary', 'timeLabel', 'timeOffset', 'divergence']) {
    if (!required.includes(field)) problems.push(`children.items should require "${field}"`);
  }
  for (const field of Object.keys(FIELD_LIMITS)) {
    const p = obj(props[field]);
    if (p.type !== 'string') problems.push(`${field}.type should be "string", got ${JSON.stringify(p.type)}`);
  }
  if (obj(props.timeOffset).type !== 'number') problems.push(`timeOffset.type should be "number", got ${JSON.stringify(obj(props.timeOffset).type)}`);
  return problems;
}

/** Problems with the request's headers: only the user's own key, no Authorization, nothing outside the allowlist. */
export function headerProblems(req: ReceivedRequest, key: string, what: string): string[] {
  const problems: string[] = [];
  if (req.apiKey !== key) problems.push(`${what}: x-api-key is not the tree owner's key`);
  if (req.authorization !== null) problems.push(`${what}: an Authorization header was sent`);
  const extra = req.headerNames.filter((h) => !GENERATION.allowedHeaders.includes(h));
  if (extra.length) problems.push(`${what}: headers outside the allowlist: ${extra.join(', ')}`);
  return problems;
}

/** The largest number of calls in flight at once ([at, closedAt]; a call not yet closed counts as open until now). */
export function maxInFlight(requests: ReceivedRequest[]): number {
  const edges: [number, number][] = [];
  for (const r of requests) {
    edges.push([Date.parse(r.at), 1]);
    edges.push([r.closedAt ? Date.parse(r.closedAt) : Number.MAX_SAFE_INTEGER, -1]);
  }
  // Ends sort before starts at the same instant, so back-to-back calls don't count as overlapping.
  edges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let open = 0;
  let max = 0;
  for (const [, d] of edges) {
    open += d;
    max = Math.max(max, open);
  }
  return max;
}

/** Calls open at instant t. */
export function inFlightAt(requests: ReceivedRequest[], t: number): number {
  return requests.filter((r) => Date.parse(r.at) <= t && (r.closedAt === null || Date.parse(r.closedAt) > t)).length;
}

// ---------------------------------------------------------------- database

export interface GenNodeRow {
  Id: string;
  TreeId: string;
  ParentId: string | null;
  Title: string;
  Summary: string;
  TimeLabel: string;
  TimeOffset: number;
  Divergence: string;
  Origin: string;
  Status: string;
  Pinned: boolean;
  Version: number;
  SortOrder: number;
  depth: number;
}

export interface JobRow {
  Id: string;
  TreeId: string;
  ParentNodeId: string;
  ParentVersion: number;
  Status: string;
  Attempts: number;
  Error: string | null;
  CreatedAt: Date;
}

/** Every node of a tree with its depth, seed first, then by depth. */
export async function nodesWithDepth(treeId: string): Promise<GenNodeRow[]> {
  return query<GenNodeRow>(
    `WITH RECURSIVE t AS (
       SELECT n.*, 0 AS depth FROM nodes n WHERE n."TreeId" = $1 AND n."ParentId" IS NULL
       UNION ALL
       SELECT c.*, t.depth + 1 FROM nodes c JOIN t ON c."ParentId" = t."Id"
     )
     SELECT "Id","TreeId","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Status","Pinned","Version","SortOrder", depth
     FROM t ORDER BY depth, "SortOrder", "Id"`,
    [treeId],
  );
}

export async function generatedNodes(treeId: string): Promise<GenNodeRow[]> {
  return (await nodesWithDepth(treeId)).filter((n) => n.Origin === 'Generated');
}

export async function jobsOfTree(treeId: string): Promise<JobRow[]> {
  return query<JobRow>(`SELECT * FROM generation_jobs WHERE "TreeId" = $1 ORDER BY "CreatedAt", "Id"`, [treeId]);
}

export async function jobsOfUser(userId: string): Promise<JobRow[]> {
  return query<JobRow>(
    `SELECT j.* FROM generation_jobs j JOIN trees t ON t."Id" = j."TreeId" WHERE t."UserId" = $1 ORDER BY j."CreatedAt", j."Id"`,
    [userId],
  );
}

const ACTIVE = ['Queued', 'Running'];

/**
 * Waits until none of the given trees has a queued or running job, on two
 * reads half a second apart (so a job that is about to enqueue its children's
 * jobs isn't mistaken for the end). Returns the jobs. Throws after the timeout.
 */
export async function settle(treeIds: string[], timeoutMs = 60_000): Promise<JobRow[]> {
  const deadline = Date.now() + timeoutMs;
  let quietOnce = false;
  for (;;) {
    const jobs = (await Promise.all(treeIds.map(jobsOfTree))).flat();
    const active = jobs.filter((j) => ACTIVE.includes(j.Status));
    if (active.length === 0) {
      if (quietOnce) return jobs;
      quietOnce = true;
    } else quietOnce = false;
    if (Date.now() > deadline) {
      throw new Error(`Generation didn't finish within ${timeoutMs / 1000} s: ${active.length} job(s) still ${[...new Set(active.map((j) => j.Status))].join(' or ')}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Waits for a condition read from the database or the fake; throws with `what` after the timeout. */
export async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, what: string, timeoutMs = 30_000, everyMs = 250): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs / 1000} s waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Stored nodes that break SPEC.md's limits (nothing invalid may ever be stored), or that carry a fixture's RAWMARK. */
export function invalidNodeProblems(nodes: GenNodeRow[]): string[] {
  const problems: string[] = [];
  for (const n of nodes) {
    const at = `node ${n.Id} (depth ${n.depth})`;
    if (n.Title.trim() === '') problems.push(`${at}: empty title`);
    for (const [field, max] of [['Title', FIELD_LIMITS.title], ['Summary', FIELD_LIMITS.summary], ['Divergence', FIELD_LIMITS.divergence], ['TimeLabel', FIELD_LIMITS.timeLabel]] as const) {
      if ((n[field] ?? '').length > max) problems.push(`${at}: ${field} is ${n[field].length} characters (limit ${max})`);
    }
    if (!Number.isFinite(Number(n.TimeOffset))) problems.push(`${at}: TimeOffset is not a number`);
    for (const field of ['Title', 'Summary', 'Divergence', 'TimeLabel'] as const) {
      if ((n[field] ?? '').includes('RAWMARK')) problems.push(`${at}: ${field} holds text from malformed output (RAWMARK)`);
    }
  }
  return problems;
}

/**
 * Shape after generation, for one tree: every parent has either no generated
 * children or exactly `breadth` (a call's children are saved together or not
 * at all); no generated node is deeper than the tree's depth.
 */
export function childCountProblems(nodes: GenNodeRow[], breadth: number, depth: number): string[] {
  const problems: string[] = [];
  const counts = new Map<string, number>();
  for (const n of nodes) if (n.Origin === 'Generated' && n.ParentId) counts.set(n.ParentId, (counts.get(n.ParentId) ?? 0) + 1);
  for (const [parent, c] of counts) if (c !== breadth) problems.push(`node ${parent} has ${c} generated children (expected 0 or ${breadth})`);
  for (const n of nodes) if (n.depth > depth) problems.push(`node ${n.Id} is at depth ${n.depth}, deeper than the tree's ${depth}`);
  return problems;
}

/**
 * The tree's node rows, without Status (a failed call changes only its parent's
 * status), for a before/after comparison: a failed call must write no node.
 */
export async function nodeContentSnapshot(treeId: string): Promise<string> {
  const rows = await query<{ r: string }>(
    `SELECT json_build_array("Id","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Pinned","Version","SortOrder")::text AS r
     FROM nodes WHERE "TreeId" = $1 ORDER BY "Id"`,
    [treeId],
  );
  return rows.map((x) => x.r).join('\n');
}

/**
 * One consistent read (a single statement, so one snapshot) of the user's
 * NodeCount, node rows, and generated-children count per parent.
 */
export async function consistentCounts(userId: string): Promise<{ nodeCount: number; rows: number; perParent: number[] }> {
  const [r] = await query<{ nc: number; rows: string; per: number[] | null }>(
    `SELECT (SELECT "NodeCount" FROM users WHERE "Id" = $1) AS nc,
            (SELECT count(*) FROM nodes n JOIN trees t ON t."Id" = n."TreeId" WHERE t."UserId" = $1) AS rows,
            (SELECT array_agg(c) FROM (SELECT count(*)::int AS c FROM nodes n JOIN trees t ON t."Id" = n."TreeId"
               WHERE t."UserId" = $1 AND n."Origin" = 'Generated' GROUP BY n."ParentId") x) AS per`,
    [userId],
  );
  return { nodeCount: Number(r!.nc), rows: Number(r!.rows), perParent: r!.per ?? [] };
}

/**
 * Seeds, directly in the database, a lazy tree whose branch is a chain of
 * `length` generated nodes below the seed (each status Ready), and raises
 * NodeCount to match, in one transaction. Every node's fields carry tags
 * `chain.d{depth}` like childContent's. The tree's depth setting is `depth`,
 * which may be beyond what the API accepts: the ancestor rule (4 in full,
 * older ones in one line) needs a branch longer than 5 to be observable.
 */
export async function seedChainTree(
  userId: string,
  options: { length: number; depth: number; breadth: number; seed: string },
): Promise<{ treeId: string; nodeIds: string[] }> {
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  const treeId = randomUUID();
  const nodeIds: string[] = [];
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO trees ("Id","UserId","Title","Breadth","Depth","TimeMode","TimeStep","MinJump","MaxJump","Tone","GenerationMode","Model","CreatedAt","UpdatedAt")
       VALUES ($1,$2,'Chain tree',$3,$4,'Fixed',1,0,0,50,'Lazy','Sonnet',now(),now())`,
      [treeId, userId, options.breadth, options.depth],
    );
    let parent: string | null = null;
    for (let d = 0; d <= options.length; d++) {
      const id = randomUUID();
      const c = childContent(`chain.d${d}`, 1);
      await client.query(
        `INSERT INTO nodes ("Id","TreeId","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Status","Pinned","Version","SortOrder","CreatedAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Ready',false,1,0,now())`,
        d === 0
          ? [id, treeId, null, 'Chain tree', options.seed, 'Year 0', 0, '', 'Custom']
          : [id, treeId, parent, c.title, c.summary, `Year ${d}`, d, c.divergence, 'Generated'],
      );
      nodeIds.push(id);
      parent = id;
    }
    await client.query(`UPDATE users SET "NodeCount" = "NodeCount" + $2 WHERE "Id" = $1`, [userId, options.length + 1]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
  return { treeId, nodeIds };
}

// ------------------------------------------------------------- user-facing

/**
 * Problems with a message shown to the user after a failure (ASVS
 * v5.0.0-16.5.1): present, short, and generic. No stack trace, exception or
 * SQL; no key; no raw model output (RAWMARK) and no upstream error details.
 */
export function genericMessageProblems(message: unknown, what: string): string[] {
  if (typeof message !== 'string' || message.trim() === '') return [`${what}: expected a message for the user, got ${JSON.stringify(message)}`];
  const problems: string[] = [];
  if (message.length > 300) problems.push(`${what}: the message is ${message.length} characters; expected a short one`);
  for (const [bad, why] of [
    [/\n\s+at |Exception|Npgsql|SELECT |INSERT |UPDATE |DELETE FROM/, 'a stack trace, exception or SQL'],
    [/sk-ant-/, 'a key'],
    [/RAWMARK|tool_use|stop_reason|"children"/, 'raw model output'],
    [/rate_limit_error|overloaded_error|authentication_error|api_error|request_id|req_fixture|invalid x-api-key/, 'upstream error details'],
  ] as const) {
    if (bad.test(message)) problems.push(`${what}: the message contains ${why}: "${message.slice(0, 200)}"`);
  }
  return problems;
}

/** The node with this ID from GET /api/trees/{id}, or undefined. */
export function nodeIn(tree: { nodes?: GenNodeDto[] } | undefined, id: string): GenNodeDto | undefined {
  return tree?.nodes?.find((n) => n.id === id);
}

/** Room left under the node cap for a user with this NodeCount. */
export const remainingFor = (nodeCount: number) => NODE_CAP - nodeCount;

/** A signed-in user with a registered key, and the key itself (tests script the fake's answers by key). */
export async function userWithKey(browser: Browser): Promise<{ s: Session; key: string }> {
  const s = await signIn(browser);
  const key = await newValidKey();
  const res = await s.api.putKey(s.id, key);
  if (res.status !== 200) throw new Error(`Registering a key: expected 200, got ${describeRes(res)}`);
  return { s, key };
}

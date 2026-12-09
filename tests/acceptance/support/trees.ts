// Trees and nodes: the API contract the tests use, plus database seeding and
// invariant checks (docs/verification.md, sections 6 and 7). See README.md,
// "Trees and nodes", for the contract in prose.
//
//   POST   /api/trees                                      create; 201 tree (with its seed node)
//   GET    /api/trees                                      200 [{ id, title, createdAt, updatedAt }]
//   GET    /api/trees/{treeId}                             200 tree with nodes
//   PATCH  /api/trees/{treeId}             { title }       200 tree
//   DELETE /api/trees/{treeId}                             204
//   GET    /api/trees/{treeId}/export                      200 JSON download
//   POST   /api/trees/{treeId}/nodes/{nodeId}/children     add a custom child; 201 node
//   DELETE /api/trees/{treeId}/nodes/{nodeId}              204; removes the node and its subtree
import pg from 'pg';
import { ApiClient, describe, type ApiResult } from './api.ts';
import { databaseUrl } from './env.ts';
import { newValidKey } from './fake-anthropic.ts';
import { randomUUID } from './ids.ts';
import { query } from './db.ts';
import { signIn, type Session } from './session.ts';
import type { Browser } from './test.ts';

/** SPEC.md, "Limits (starting values)". */
export const NODE_CAP = 5000;
export const RATE_LIMIT_PER_MINUTE = 60;

// Proposed values where SPEC.md is silent (listed as questions in the PR).
// Change them here and the tests follow.
export const PROPOSED = {
  breadth: { min: 1, max: 5 },
  depth: { min: 1, max: 5 },
  tone: { min: 0, max: 100 },
  /** Fixed time step and adaptive jumps, in years: greater than 0, at most this. */
  maxYears: 1000,
  seedMaxLength: 1200,
  titleMaxLength: 120,
  /** Status for "would exceed the node cap". */
  capStatus: 409,
  /** Status for "this account has no key, so it can't create anything". */
  notActivatedStatus: 403,
};

export type TimeMode = 'fixed' | 'adaptive';
export type GenerationMode = 'full' | 'lazy';
export type Model = 'haiku' | 'sonnet' | 'opus';

export interface TreeSettings {
  title: string;
  seed: string;
  breadth: number;
  depth: number;
  timeMode: TimeMode;
  timeStep?: number;
  minJump?: number;
  maxJump?: number;
  tone: number;
  generationMode: GenerationMode;
  model?: Model;
}

export interface NodeDto {
  id: string;
  parentId: string | null;
  depth: number;
  title: string;
  summary: string;
  timeLabel: string;
  timeOffset: number;
  divergence: string;
  origin: string;
  status: string;
  pinned: boolean;
  version: number;
  sortOrder: number;
}

export interface TreeDto {
  id: string;
  title: string;
  breadth: number;
  depth: number;
  timeMode: TimeMode;
  timeStep: number;
  minJump: number;
  maxJump: number;
  tone: number;
  generationMode: GenerationMode;
  model: Model;
  createdAt: string;
  updatedAt: string;
  nodes: NodeDto[];
}

export interface CustomNodeInput {
  title: string;
  summary?: string;
  timeLabel?: string;
  timeOffset?: number;
  divergence?: string;
}

/** Valid settings for a small tree. Override any field. */
export function treeSettings(overrides: Partial<TreeSettings> = {}): TreeSettings {
  return {
    title: `Fixture tree ${randomUUID().slice(0, 8)}`,
    seed: 'A synthetic seed event: the fixture town council votes on a new bridge.',
    breadth: 3,
    depth: 2,
    timeMode: 'fixed',
    timeStep: 1,
    tone: 50,
    generationMode: 'full',
    model: 'sonnet',
    ...overrides,
  };
}

// ---------------------------------------------------------------- HTTP calls

export const createTree = (api: ApiClient, body: unknown) => api.call('POST', '/api/trees', body);
export const listTrees = (api: ApiClient) => api.call('GET', '/api/trees');
export const getTree = (api: ApiClient, treeId: string) => api.call('GET', `/api/trees/${treeId}`);
export const renameTree = (api: ApiClient, treeId: string, body: unknown) => api.call('PATCH', `/api/trees/${treeId}`, body);
export const deleteTree = (api: ApiClient, treeId: string) => api.call('DELETE', `/api/trees/${treeId}`);
export const exportTree = (api: ApiClient, treeId: string) => api.call('GET', `/api/trees/${treeId}/export`);
export const addChild = (api: ApiClient, treeId: string, parentId: string, body: unknown) =>
  api.call('POST', `/api/trees/${treeId}/nodes/${parentId}/children`, body);
export const deleteNode = (api: ApiClient, treeId: string, nodeId: string) => api.call('DELETE', `/api/trees/${treeId}/nodes/${nodeId}`);

export function expectedStatus(res: ApiResult, status: number, what: string): string | undefined {
  return res.status === status ? undefined : `${what}: expected ${status}, got ${describe(res)}`;
}

/** Creates a tree and returns it; throws (a setup failure for the caller's test) unless 201. */
export async function mustCreateTree(api: ApiClient, overrides: Partial<TreeSettings> = {}): Promise<TreeDto> {
  const res = await createTree(api, treeSettings(overrides));
  if (res.status !== 201) throw new Error(`Creating a tree: expected 201, got ${describe(res)}`);
  return res.json as TreeDto;
}

/** The seed node of a tree response. */
export function seedOf(tree: TreeDto): NodeDto {
  const roots = (tree.nodes ?? []).filter((n) => n.parentId === null);
  if (roots.length !== 1) throw new Error(`Expected one seed node in the tree response, found ${roots.length}`);
  return roots[0]!;
}

/** A signed-in user with a registered (valid) key: an activated account. */
export async function activatedUser(browser: Browser): Promise<Session> {
  const session = await signIn(browser);
  const res = await session.api.putKey(session.id, await newValidKey());
  if (res.status !== 200) throw new Error(`Registering a key: expected 200, got ${describe(res)}`);
  return session;
}

/** The message of a JSON error response, or the raw body. */
export function errorText(res: ApiResult): string {
  const body = res.json as Record<string, unknown> | undefined;
  for (const field of ['error', 'message', 'detail', 'title']) {
    if (body && typeof body[field] === 'string') return body[field] as string;
  }
  return res.text;
}

/** Problems with a cap refusal: its status, and both numbers (requested and remaining) in the body and message. */
export function capRefusalProblems(res: ApiResult, requested: number, remaining: number): string[] {
  const problems: string[] = [];
  if (res.status !== PROPOSED.capStatus) problems.push(`expected ${PROPOSED.capStatus}, got ${describe(res)}`);
  const body = (res.json ?? {}) as Record<string, unknown>;
  if (body.requested !== requested) problems.push(`body.requested should be ${requested}, got ${JSON.stringify(body.requested)}`);
  if (body.remaining !== remaining) problems.push(`body.remaining should be ${remaining}, got ${JSON.stringify(body.remaining)}`);
  const message = errorText(res);
  const numbers = (message.replace(/(\d),(\d)/g, '$1$2').match(/\d+/g) ?? []).map(Number);
  if (!numbers.includes(requested)) problems.push(`the message should name the ${requested} node(s) requested: "${message}"`);
  if (!numbers.includes(remaining)) problems.push(`the message should name the ${remaining} node(s) remaining: "${message}"`);
  return problems;
}

// ----------------------------------------------------- pacing (rate limit)

/**
 * Keeps one user's requests under the per-user rate limit, for tests that
 * make many requests but aren't testing the limit. Waits when the user has
 * made `perMinute` calls in the last 61 seconds.
 */
export class Pacer {
  private readonly times: number[] = [];
  constructor(private readonly perMinute = 45) {}

  async wait(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (this.times.length && now - this.times[0]! > 61_000) this.times.shift();
      if (this.times.length < this.perMinute) {
        this.times.push(now);
        return;
      }
      await new Promise((r) => setTimeout(r, 61_000 - (now - this.times[0]!) + 50));
    }
  }
}

// ------------------------------------------------------------- database

export interface NodeRow {
  Id: string;
  TreeId: string;
  ParentId: string | null;
  Title: string;
  Origin: string;
  Status: string;
}

export interface TreeRow {
  Id: string;
  UserId: string;
  Title: string;
  Breadth: number;
  Depth: number;
  TimeMode: string;
  TimeStep: number;
  MinJump: number;
  MaxJump: number;
  Tone: number;
  GenerationMode: string;
  Model: string;
  CreatedAt: Date;
  UpdatedAt: Date;
}

export async function nodeCountOf(userId: string): Promise<number> {
  const rows = await query<{ NodeCount: number }>(`SELECT "NodeCount" FROM users WHERE "Id" = $1`, [userId]);
  if (!rows[0]) throw new Error(`No users row for ${userId}`);
  return Number(rows[0].NodeCount);
}

export async function nodeRowsOf(userId: string): Promise<number> {
  const rows = await query<{ n: string }>(
    `SELECT count(*) AS n FROM nodes n JOIN trees t ON t."Id" = n."TreeId" WHERE t."UserId" = $1`,
    [userId],
  );
  return Number(rows[0]!.n);
}

export async function treesOf(userId: string): Promise<TreeRow[]> {
  return query<TreeRow>(`SELECT * FROM trees WHERE "UserId" = $1 ORDER BY "CreatedAt", "Id"`, [userId]);
}

export async function treeRow(treeId: string): Promise<TreeRow | undefined> {
  return (await query<TreeRow>(`SELECT * FROM trees WHERE "Id" = $1`, [treeId]))[0];
}

export async function nodesOfTree(treeId: string): Promise<NodeRow[]> {
  return query<NodeRow>(`SELECT "Id","TreeId","ParentId","Title","Origin","Status" FROM nodes WHERE "TreeId" = $1`, [treeId]);
}

export async function nodeRow(nodeId: string): Promise<NodeRow | undefined> {
  return (await query<NodeRow>(`SELECT "Id","TreeId","ParentId","Title","Origin","Status" FROM nodes WHERE "Id" = $1`, [nodeId]))[0];
}

/**
 * Seeds a valid tree for the user directly in the database: a seed node plus
 * `nodes - 1` custom children of it (depth 1; the tree's depth setting is
 * `options.depth`, default 1), and raises users.NodeCount by
 * `nodes`, in one transaction. Used to bring an account near the node cap
 * without thousands of HTTP calls. Returns the tree and seed IDs.
 */
export async function seedFillerTree(
  userId: string,
  nodes: number,
  options: { depth?: number } = {},
): Promise<{ treeId: string; seedId: string }> {
  if (nodes < 1) throw new Error('A filler tree needs at least its seed node');
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  const treeId = randomUUID();
  const seedId = randomUUID();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO trees ("Id","UserId","Title","Breadth","Depth","TimeMode","TimeStep","MinJump","MaxJump","Tone","GenerationMode","Model","CreatedAt","UpdatedAt")
       VALUES ($1,$2,'Filler tree',3,$3,'Fixed',1,0,0,50,'Full','Sonnet',now(),now())`,
      [treeId, userId, options.depth ?? 1],
    );
    await client.query(
      `INSERT INTO nodes ("Id","TreeId","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Status","Pinned","Version","SortOrder","CreatedAt")
       VALUES ($1,$2,NULL,'Filler seed','A synthetic seed event.','Year 0',0,'','Custom','Ready',false,1,0,now())`,
      [seedId, treeId],
    );
    if (nodes > 1) {
      await client.query(
        `INSERT INTO nodes ("Id","TreeId","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Status","Pinned","Version","SortOrder","CreatedAt")
         SELECT gen_random_uuid(), $1, $2, 'Filler ' || i, '', 'Year 1', 1, '', 'Custom', 'Ready', false, 1, i, now()
         FROM generate_series(1, $3::int) AS i`,
        [treeId, seedId, nodes - 1],
      );
    }
    await client.query(`UPDATE users SET "NodeCount" = "NodeCount" + $2 WHERE "Id" = $1`, [userId, nodes]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
  return { treeId, seedId };
}

/** Removes nodes directly (they must be leaves) and lowers NodeCount to match, in one transaction. */
export async function removeLeavesDirectly(userId: string, nodeIds: string[]): Promise<void> {
  if (nodeIds.length === 0) return;
  const client = new pg.Client({ connectionString: databaseUrl() });
  await client.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(`DELETE FROM nodes WHERE "Id" = ANY($1::uuid[])`, [nodeIds]);
    await client.query(`UPDATE users SET "NodeCount" = "NodeCount" - $2 WHERE "Id" = $1`, [userId, res.rowCount ?? 0]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
}

/**
 * Invariant checks for one user (docs/verification.md, section 6), straight
 * from the database. Returns a list of problems; empty means all hold:
 *   - node cap: NodeCount <= 5,000, and the node rows <= 5,000
 *   - NodeCount equals the user's actual node rows
 *   - every tree is a valid tree: exactly one seed (no parent); every parent
 *     exists in the same tree (so the same account); every node is reachable
 *     from the seed (no orphans, no cycles); depth stays within the tree's setting
 */
export async function invariantProblems(userId: string): Promise<string[]> {
  const problems: string[] = [];
  const count = await nodeCountOf(userId);
  const rows = await nodeRowsOf(userId);
  if (count !== rows) problems.push(`user ${userId}: NodeCount is ${count} but the user has ${rows} node rows`);
  if (count > NODE_CAP || rows > NODE_CAP) problems.push(`user ${userId}: over the cap (NodeCount ${count}, rows ${rows})`);

  for (const tree of await treesOf(userId)) {
    problems.push(...treeShapeProblems(tree, await nodesOfTree(tree.Id)));
  }
  // A node whose parent is in another tree (and so maybe another account).
  const crossTree = await query<{ Id: string }>(
    `SELECT n."Id" FROM nodes n JOIN trees t ON t."Id" = n."TreeId" JOIN nodes p ON p."Id" = n."ParentId"
     WHERE t."UserId" = $1 AND p."TreeId" <> n."TreeId"`,
    [userId],
  );
  for (const r of crossTree) problems.push(`node ${r.Id}: its parent is in a different tree`);
  return problems;
}

export function treeShapeProblems(tree: Pick<TreeRow, 'Id' | 'Depth'>, nodes: Pick<NodeRow, 'Id' | 'ParentId'>[]): string[] {
  const problems: string[] = [];
  const byId = new Map(nodes.map((n) => [n.Id, n]));
  const roots = nodes.filter((n) => n.ParentId === null);
  if (roots.length !== 1) problems.push(`tree ${tree.Id}: ${roots.length} seed nodes (expected 1)`);
  for (const n of nodes) {
    if (n.ParentId !== null && !byId.has(n.ParentId)) problems.push(`tree ${tree.Id}: node ${n.Id} has a parent outside the tree`);
  }
  // Depth by walking up; also finds cycles and orphans.
  for (const n of nodes) {
    let depth = 0;
    let cur: Pick<NodeRow, 'Id' | 'ParentId'> | undefined = n;
    const seen = new Set<string>();
    while (cur && cur.ParentId !== null) {
      if (seen.has(cur.Id)) {
        problems.push(`tree ${tree.Id}: node ${n.Id} is in a cycle`);
        break;
      }
      seen.add(cur.Id);
      cur = byId.get(cur.ParentId);
      depth++;
    }
    if (!cur) continue; // reported above as a missing parent
    if (depth > tree.Depth) problems.push(`tree ${tree.Id}: node ${n.Id} is at depth ${depth}, deeper than the tree's depth ${tree.Depth}`);
  }
  return problems;
}

/** Checks an API tree response: depth 0 for the seed and parent's depth + 1 for every other node. */
export function responseDepthProblems(tree: TreeDto): string[] {
  const problems: string[] = [];
  const byId = new Map((tree.nodes ?? []).map((n) => [n.id, n]));
  for (const n of tree.nodes ?? []) {
    if (n.parentId === null) {
      if (n.depth !== 0) problems.push(`the seed node ${n.id} has depth ${n.depth} (expected 0)`);
      continue;
    }
    const parent = byId.get(n.parentId);
    if (!parent) problems.push(`node ${n.id}: parent ${n.parentId} is not in the response`);
    else if (n.depth !== parent.depth + 1) problems.push(`node ${n.id}: depth ${n.depth}, but its parent's depth is ${parent.depth}`);
  }
  return problems;
}

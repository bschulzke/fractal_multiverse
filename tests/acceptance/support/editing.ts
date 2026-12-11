// Editing and regeneration: the API contract the tests use, a reference model
// of what an edit or reroll keeps, removes and regenerates, and database
// checks. See README.md, "Editing and regeneration", for the contract in prose.
//
//   PATCH  /api/trees/{treeId}/nodes/{nodeId}               { version, title?, … }  edit; 202 { node, projectedNodes, projectedCalls, removedNodes }
//   GET    /api/trees/{treeId}/nodes/{nodeId}/regeneration                          200 { projectedNodes, projectedCalls, removedNodes }
//   POST   /api/trees/{treeId}/nodes/{nodeId}/reroll                                202 { projectedNodes, projectedCalls, removedNodes }
//   PUT    /api/trees/{treeId}/nodes/{nodeId}/pin                                   200 node
//   DELETE /api/trees/{treeId}/nodes/{nodeId}/pin                                   200 node
//   POST   /api/trees/{treeId}/nodes/{nodeId}/keep                                  200 node (clears stale)
import { describe as describeRes, type ApiClient, type ApiResult } from './api.ts';
import { query } from './db.ts';
import { scriptMessages, type MessagesStep } from './fake-anthropic.ts';
import { acceptedProblems, childrenAnswer, fullSize, invalidNodeProblems, lazySize, nodesWithDepth, settle, startGeneration, type GenNodeDto, type GenNodeRow, type Projection } from './generation.ts';
import type { Session } from './session.ts';
import { getTree, mustCreateTree, treeRow, type TreeDto, type TreeSettings } from './trees.ts';

// ------------------------------------------------------------------ contract

/** A node as GET /api/trees/{id} returns it once editing exists: GenNodeDto plus the stale flag. */
export interface EditNodeDto extends GenNodeDto {
  /** True for a kept node whose branch was edited above it, until the user resolves it (keep, or edit it). */
  stale: boolean;
}

/** What an edit, a reroll or the size preview reports. */
export interface RegenerationSize extends Projection {
  /** Nodes below the edited node that the regeneration deletes. */
  removedNodes: number;
}

export interface NodeEdit {
  /** The node's version the edit was made from. A different current version gets 409. */
  version: number;
  title?: string;
  summary?: string;
  timeLabel?: string;
  timeOffset?: number;
  divergence?: string;
}

// ---------------------------------------------------------------- HTTP calls

export const editNode = (api: ApiClient, treeId: string, nodeId: string, body: unknown) => api.call('PATCH', `/api/trees/${treeId}/nodes/${nodeId}`, body);
export const regenerationSizeOf = (api: ApiClient, treeId: string, nodeId: string) => api.call('GET', `/api/trees/${treeId}/nodes/${nodeId}/regeneration`);
export const rerollNode = (api: ApiClient, treeId: string, nodeId: string) => api.call('POST', `/api/trees/${treeId}/nodes/${nodeId}/reroll`, {});
export const pinNode = (api: ApiClient, treeId: string, nodeId: string) => api.call('PUT', `/api/trees/${treeId}/nodes/${nodeId}/pin`);
export const unpinNode = (api: ApiClient, treeId: string, nodeId: string) => api.call('DELETE', `/api/trees/${treeId}/nodes/${nodeId}/pin`);
export const keepNode = (api: ApiClient, treeId: string, nodeId: string) => api.call('POST', `/api/trees/${treeId}/nodes/${nodeId}/keep`, {});

/** Problems with a size report (202 from an edit or reroll, 200 from the preview): its status and all three numbers. */
export function sizeProblems(res: ApiResult, status: number, expected: RegenerationSize, what: string): string[] {
  if (res.status !== status) return [`${what}: expected ${status}, got ${describeRes(res)}`];
  const body = (res.json ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  for (const field of ['projectedNodes', 'projectedCalls', 'removedNodes'] as const) {
    if (body[field] !== expected[field]) problems.push(`${what}: ${field} should be ${expected[field]}, got ${JSON.stringify(body[field])}`);
  }
  return problems;
}

/** Problems with an accepted edit: 202, the size, and the edited node in the body. */
export function editAcceptedProblems(res: ApiResult, expected: RegenerationSize, what: string): string[] {
  const problems = sizeProblems(res, 202, expected, what);
  if (res.status !== 202) return problems;
  problems.push(...acceptedProblems(res, expected, what));
  const node = (res.json as { node?: EditNodeDto }).node;
  if (!node || typeof node.id !== 'string') problems.push(`${what}: the body should include the edited node, got ${res.text.slice(0, 200)}`);
  return [...new Set(problems)];
}

// ------------------------------------------------------- reference model

export interface TreeShape {
  Breadth: number;
  Depth: number;
  GenerationMode: string; // 'Full' | 'Lazy', as stored
}

export interface Plan extends RegenerationSize {
  /** Nodes below the root that survive: pinned, custom, and every node on the path from the root to one of them. */
  kept: Set<string>;
  /** Nodes below the root that are deleted. */
  removed: Set<string>;
  /** Nodes that get a call for new children (the root and kept nodes), with how many children each call asks for. */
  refills: Map<string, number>;
}

/** A child that counts toward the tree's breadth: generated, or generated and then edited. Custom children never count. */
export const countsTowardBreadth = (n: Pick<GenNodeRow, 'Origin'>) => n.Origin !== 'Custom';

/**
 * What editing or rerolling `rootId` does to the tree as it is now (README.md,
 * "Editing and regeneration"):
 *   kept:    every pinned or custom node below the root, and every node on the path from the root to one of them
 *   removed: every other node below the root
 *   refills: the root and each kept node, if before the edit it had generated children, or its children were being
 *            generated or had failed (status Pending, Generating or Error), and it is above the tree's depth. Each gets one call asking
 *            for breadth minus its kept generated children (custom children don't count); none if that is 0.
 *            In full mode every new child is then generated down to the tree's depth; in lazy mode nothing deeper.
 */
export function regenerationPlan(nodes: GenNodeRow[], tree: TreeShape, rootId: string): Plan {
  const byId = new Map(nodes.map((n) => [n.Id, n]));
  const children = new Map<string, GenNodeRow[]>();
  for (const n of nodes) if (n.ParentId) children.set(n.ParentId, [...(children.get(n.ParentId) ?? []), n]);
  const below: GenNodeRow[] = [];
  const walk = (id: string) => {
    for (const c of children.get(id) ?? []) {
      below.push(c);
      walk(c.Id);
    }
  };
  walk(rootId);

  const kept = new Set<string>();
  for (const n of below) {
    if (!n.Pinned && n.Origin !== 'Custom') continue;
    for (let cur: GenNodeRow | undefined = n; cur && cur.Id !== rootId; cur = cur.ParentId ? byId.get(cur.ParentId) : undefined) kept.add(cur.Id);
  }
  const removed = new Set(below.filter((n) => !kept.has(n.Id)).map((n) => n.Id));

  const refills = new Map<string, number>();
  let projectedNodes = 0;
  let projectedCalls = 0;
  for (const id of [rootId, ...below.filter((n) => kept.has(n.Id)).map((n) => n.Id)]) {
    const node = byId.get(id)!;
    if (node.depth >= tree.Depth) continue;
    const own = children.get(id) ?? [];
    const hadGenerated = own.some(countsTowardBreadth) || ['Pending', 'Generating', 'Error'].includes(node.Status);
    if (!hadGenerated) continue;
    const missing = tree.Breadth - own.filter((c) => kept.has(c.Id) && countsTowardBreadth(c)).length;
    if (missing <= 0) continue;
    refills.set(id, missing);
    projectedCalls += 1;
    projectedNodes += missing;
    if (tree.GenerationMode === 'Full') {
      const sub = fullSize(tree.Breadth, tree.Depth - node.depth - 1);
      projectedNodes += missing * sub.projectedNodes;
      projectedCalls += missing * sub.projectedCalls;
    }
  }
  return { kept, removed, refills, projectedNodes, projectedCalls, removedNodes: removed.size };
}

export const sizeOf = (p: Plan): RegenerationSize => ({ projectedNodes: p.projectedNodes, projectedCalls: p.projectedCalls, removedNodes: p.removedNodes });

// ---------------------------------------------------------------- database

export interface EditNodeRow extends GenNodeRow {
  Stale: boolean;
}

/** Every node of a tree with its depth and stale flag (nodes."Stale"), seed first, then by depth. */
export async function editNodesWithDepth(treeId: string): Promise<EditNodeRow[]> {
  const read = () => query<EditNodeRow>(
    `WITH RECURSIVE t AS (
       SELECT n.*, 0 AS depth FROM nodes n WHERE n."TreeId" = $1 AND n."ParentId" IS NULL
       UNION ALL
       SELECT c.*, t.depth + 1 FROM nodes c JOIN t ON c."ParentId" = t."Id"
     )
     SELECT "Id","TreeId","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Status","Pinned","Stale","Version","SortOrder", depth
     FROM t ORDER BY depth, "SortOrder", "Id"`,
    [treeId],
  );
  try {
    return await read();
  } catch (e) {
    if (/column .*Stale.* does not exist/.test((e as Error).message)) {
      throw new Error('The nodes table has no "Stale" column: the app does not store the stale flag yet (README.md, "Database")');
    }
    throw e;
  }
}

/** Every node of the tree outside `rootId`'s subtree, and not the root itself, as stored, for a before/after comparison. */
export async function outsideSnapshot(treeId: string, rootId: string): Promise<string> {
  const rows = await query<{ r: string }>(
    `WITH RECURSIVE sub AS (
       SELECT "Id" FROM nodes WHERE "ParentId" = $2
       UNION ALL
       SELECT c."Id" FROM nodes c JOIN sub ON c."ParentId" = sub."Id"
     )
     SELECT json_build_array("Id","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Status","Pinned","Version","SortOrder")::text AS r
     FROM nodes WHERE "TreeId" = $1 AND "Id" <> $2 AND "Id" NOT IN (SELECT "Id" FROM sub) ORDER BY "Id"`,
    [treeId, rootId],
  );
  return rows.map((x) => x.r).join('\n');
}

/** Each kept node's content as stored (not its status or stale flag), for checking it survived unchanged. */
export async function contentOf(ids: string[]): Promise<Map<string, string>> {
  const rows = await query<{ Id: string; r: string }>(
    `SELECT "Id", json_build_array("ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Pinned","Version")::text AS r FROM nodes WHERE "Id" = ANY($1::uuid[])`,
    [ids],
  );
  return new Map(rows.map((r) => [r.Id, r.r]));
}

/**
 * Problems with a tree after a regeneration from `rootId` settled, against the
 * plan made before it: every removed node is gone; every kept node is still
 * there with the same content; every node now below the root is kept or new;
 * each refilled node has exactly the planned number of new generated
 * children; in full mode every new node above the tree's depth has `breadth`
 * generated children, and in lazy mode new nodes have none.
 */
export function afterRegenerationProblems(before: GenNodeRow[], after: GenNodeRow[], plan: Plan, tree: TreeShape, rootId: string): string[] {
  const problems: string[] = [];
  const beforeIds = new Set(before.map((n) => n.Id));
  const afterById = new Map(after.map((n) => [n.Id, n]));
  for (const id of plan.removed) if (afterById.has(id)) problems.push(`node ${id} should have been removed, but is still there`);
  for (const id of plan.kept) if (!afterById.has(id)) problems.push(`kept node ${id} was removed`);

  const children = new Map<string, GenNodeRow[]>();
  for (const n of after) if (n.ParentId) children.set(n.ParentId, [...(children.get(n.ParentId) ?? []), n]);
  const fresh = new Set<string>();
  const walk = (id: string) => {
    for (const c of children.get(id) ?? []) {
      if (!beforeIds.has(c.Id)) fresh.add(c.Id);
      else if (!plan.kept.has(c.Id)) problems.push(`node ${c.Id} below the edited node is neither kept nor new`);
      walk(c.Id);
    }
  };
  walk(rootId);

  for (const [id, n] of plan.refills) {
    const got = (children.get(id) ?? []).filter((c) => fresh.has(c.Id)).length;
    if (got !== n) problems.push(`node ${id} should have ${n} new generated children, has ${got}`);
  }
  for (const id of [rootId, ...plan.kept]) {
    if (plan.refills.has(id)) continue;
    const got = (children.get(id) ?? []).filter((c) => fresh.has(c.Id)).length;
    if (got !== 0) problems.push(`node ${id} was not to be refilled, but has ${got} new children`);
  }
  for (const id of fresh) {
    const n = afterById.get(id)!;
    if (n.Origin !== 'Generated') problems.push(`new node ${id} has origin ${n.Origin}, expected Generated`);
    if (n.Pinned) problems.push(`new node ${id} is pinned`);
    const own = (children.get(id) ?? []).length;
    const expected = tree.GenerationMode === 'Full' && n.depth < tree.Depth ? tree.Breadth : 0;
    if (own !== expected) problems.push(`new node ${id} at depth ${n.depth} has ${own} children, expected ${expected}`);
  }
  const newCount = fresh.size;
  if (newCount !== plan.projectedNodes) problems.push(`${newCount} new nodes below the edited node, but ${plan.projectedNodes} were projected`);
  return problems;
}

/** The tree's breadth, depth and mode as stored. */
export async function shapeOf(treeId: string): Promise<TreeShape> {
  const t = await treeRow(treeId);
  if (!t) throw new Error(`No trees row for ${treeId}`);
  return { Breadth: Number(t.Breadth), Depth: Number(t.Depth), GenerationMode: t.GenerationMode };
}

/** What a regeneration test records before the edit or reroll. */
export interface Before {
  rows: EditNodeRow[];
  plan: Plan;
  shape: TreeShape;
  outside: string;
  outsideStale: Map<string, boolean>;
  keptContent: Map<string, string>;
  /** Every node but the root, as stored (stale flag included): what a failed regeneration must leave exactly as it was. */
  others: string;
}

/** Reads the tree and plans the regeneration from `rootId`, before the edit or reroll is sent. */
export async function beforeRegeneration(treeId: string, rootId: string): Promise<Before> {
  const rows = await editNodesWithDepth(treeId);
  const shape = await shapeOf(treeId);
  const plan = regenerationPlan(rows, shape, rootId);
  const inside = new Set([rootId, ...plan.kept, ...plan.removed]);
  return {
    rows,
    plan,
    shape,
    outside: await outsideSnapshot(treeId, rootId),
    outsideStale: new Map(rows.filter((n) => !inside.has(n.Id)).map((n) => [n.Id, n.Stale])),
    keptContent: await contentOf([...plan.kept]),
    others: await othersSnapshot(treeId, rootId),
  };
}

/** Every node of the tree except `rootId`, as stored, stale flag included. */
export async function othersSnapshot(treeId: string, rootId: string): Promise<string> {
  await editNodesWithDepth(treeId); // reports a missing Stale column plainly
  const rows = await query<{ r: string }>(
    `SELECT json_build_array("Id","ParentId","Title","Summary","TimeLabel","TimeOffset","Divergence","Origin","Status","Pinned","Stale","Version","SortOrder")::text AS r
     FROM nodes WHERE "TreeId" = $1 AND "Id" <> $2 ORDER BY "Id"`,
    [treeId, rootId],
  );
  return rows.map((x) => x.r).join('\n');
}

/**
 * Problems with a tree whose regeneration from `rootId` failed: every node
 * other than the root is exactly as it was before the edit or reroll (no node
 * removed, none added, none changed, stale flags included), as stored. The
 * root is checked by the test.
 */
export async function unchangedBelowProblems(treeId: string, rootId: string, before: Before): Promise<string[]> {
  const now = await othersSnapshot(treeId, rootId);
  if (now === before.others) return [];
  const was = new Set(before.others.split('\n'));
  const is = new Set(now.split('\n'));
  return [
    'the tree outside the regenerated node changed, though its regeneration failed',
    ...[...was].filter((r) => !is.has(r)).map((r) => `  was: ${r}`),
    ...[...is].filter((r) => !was.has(r)).map((r) => `  now: ${r}`),
  ];
}

/**
 * Problems with what GET /api/trees/{id} shows while a regeneration from
 * `rootId` is under way: exactly the nodes that were there before (nothing
 * removed, nothing new), each below or beside the root with its title,
 * summary, parent, status, pin and stale flag as they were.
 */
export async function apiShowsOldTreeProblems(api: ApiClient, treeId: string, rootId: string, before: Before): Promise<string[]> {
  const nodes = await nodesFromApi(api, treeId);
  const problems: string[] = [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) if (!before.rows.some((r) => r.Id === n.id)) problems.push(`node ${n.id} ("${n.title}") is shown before the regeneration finished`);
  for (const r of before.rows) {
    const n = byId.get(r.Id);
    if (!n) {
      problems.push(`node ${r.Id} ("${r.Title}") is no longer shown, though the regeneration hasn't finished`);
      continue;
    }
    if (r.Id === rootId) continue;
    const was = { parentId: r.ParentId, title: r.Title, summary: r.Summary, status: r.Status.toLowerCase(), pinned: r.Pinned, stale: r.Stale };
    const is = { parentId: n.parentId, title: n.title, summary: n.summary, status: n.status, pinned: n.pinned, stale: n.stale };
    if (JSON.stringify(was) !== JSON.stringify(is)) problems.push(`node ${r.Id} changed before the regeneration finished: ${JSON.stringify(was)} became ${JSON.stringify(is)}`);
  }
  return problems;
}

/**
 * Problems with the tree once a regeneration from `rootId` has settled:
 * afterRegenerationProblems; nothing outside the root's subtree changed (stale
 * flags included); every kept node's content is as it was; no node is left
 * pending or generating; nothing invalid is stored; and the stale flags:
 *   'edit':   every kept node is stale; the root and every new node are not
 *   'reroll': every kept node's flag is as it was; the root's too; new nodes are not stale
 */
export async function regenerationProblems(treeId: string, rootId: string, before: Before, kind: 'edit' | 'reroll'): Promise<string[]> {
  const after = await editNodesWithDepth(treeId);
  const problems = afterRegenerationProblems(before.rows, after, before.plan, before.shape, rootId);
  if ((await outsideSnapshot(treeId, rootId)) !== before.outside) problems.push('a node outside the regenerated subtree changed');
  const afterContent = await contentOf([...before.plan.kept]);
  for (const [id, c] of before.keptContent) if (afterContent.has(id) && afterContent.get(id) !== c) problems.push(`kept node ${id} changed: ${before.keptContent.get(id)} became ${afterContent.get(id)}`);
  problems.push(...invalidNodeProblems(after));
  const beforeIds = new Set(before.rows.map((n) => n.Id));
  const beforeStale = new Map(before.rows.map((n) => [n.Id, n.Stale]));
  for (const n of after) {
    if (n.Status === 'Pending' || n.Status === 'Generating') problems.push(`node ${n.Id} is left ${n.Status}`);
    if (before.outsideStale.has(n.Id)) {
      if (n.Stale !== before.outsideStale.get(n.Id)) problems.push(`node ${n.Id} outside the regenerated subtree had its stale flag changed to ${n.Stale}`);
      continue;
    }
    let expected: boolean;
    if (!beforeIds.has(n.Id)) expected = false;
    else if (n.Id === rootId) expected = kind === 'edit' ? false : beforeStale.get(n.Id)!;
    else if (before.plan.kept.has(n.Id)) expected = kind === 'edit' ? true : beforeStale.get(n.Id)!;
    else continue; // a removed node still there: reported above
    if (n.Stale !== expected) problems.push(`node ${n.Id} (${beforeIds.has(n.Id) ? (n.Id === rootId ? 'the regenerated node' : 'kept') : 'new'}) should ${expected ? '' : 'not '}be stale`);
  }
  return problems;
}

/** The tree's nodes as GET /api/trees/{id} shows them. Throws unless 200. */
export async function nodesFromApi(api: ApiClient, treeId: string): Promise<EditNodeDto[]> {
  const res = await getTree(api, treeId);
  if (res.status !== 200) throw new Error(`Opening the tree: expected 200, got ${describeRes(res)}`);
  return (res.json as { nodes: EditNodeDto[] }).nodes;
}

// --------------------------------------------------------------- set-up

/**
 * Creates a tree and generates it (full, or lazy's first step) with the fake
 * answering every call with `breadth` children; call i's are labelled
 * `{label}.c{i}`, so every node's text is unique. Waits for it to finish.
 * Returns the tree and its nodes.
 */
export async function generatedTree(
  s: Session,
  key: string,
  settings: Partial<TreeSettings> & { breadth: number; depth: number },
  label = 'orig',
): Promise<{ tree: TreeDto; nodes: GenNodeRow[] }> {
  const lazy = settings.generationMode === 'lazy';
  const expected = lazy ? lazySize(settings.breadth, settings.depth) : fullSize(settings.breadth, settings.depth);
  const answers = Array.from({ length: expected.projectedCalls }, (_, i) => childrenAnswer(settings.breadth, `${label}.c${i}`));
  await scriptMessages(key, answers, childrenAnswer(settings.breadth, `${label}.extra`));
  const tree = await mustCreateTree(s.api, settings);
  const problems = acceptedProblems(await startGeneration(s.api, tree.id), expected, 'generating the tree to edit');
  if (problems.length) throw new Error(problems.join('; '));
  await settle([tree.id]);
  return { tree, nodes: await nodesWithDepth(tree.id) };
}

/** Sets a node's Pinned flag directly in the database (for set-up; the pin endpoints are tested on their own). */
export async function pinDirectly(nodeIds: string[]): Promise<void> {
  await query(`UPDATE nodes SET "Pinned" = true WHERE "Id" = ANY($1::uuid[])`, [nodeIds]);
}

/** Answers labelled `label.r{i}`, one per planned refill call (all asking `n` children), for scripting the fake. */
export const refillAnswers = (counts: number[], label: string, delayMs = 0): MessagesStep[] => counts.map((n, i) => childrenAnswer(n, `${label}.r${i}`, delayMs));

/** The node with this ID, or throws. */
export function mustFind<T extends { Id: string }>(nodes: T[], id: string, what = 'node'): T {
  const n = nodes.find((x) => x.Id === id);
  if (!n) throw new Error(`${what} ${id} not found`);
  return n;
}

/** A node's children in a row list. */
export const childrenOf = <T extends { ParentId: string | null }>(nodes: T[], id: string) => nodes.filter((n) => n.ParentId === id);

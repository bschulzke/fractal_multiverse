// Live updates over server-sent events (SPEC.md, "Architecture": the worker
// NOTIFYs, the API pushes new nodes to the open tree). Contract:
// GET /api/trees/{treeId}/events is text/event-stream; each time a node of
// that tree is added or its status changes it sends `event: node` with the
// node as GET /api/trees/{treeId} shows it. Owner only (others get 404,
// anonymous callers 401), and nothing about any other tree.
import { describe } from './support/api.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  acceptedProblems,
  childrenAnswer,
  eventsPath,
  fullSize,
  genericMessageProblems,
  nodesWithDepth,
  settle,
  startGeneration,
  userWithKey,
  type GenNodeDto,
} from './support/generation.ts';
import { randomUUID } from './support/ids.ts';
import { EventStream } from './support/sse.ts';
import { expect, test } from './support/test.ts';
import { mustCreateTree, seedOf } from './support/trees.ts';

test("the owner's event stream sends every new node and every status change of that tree, and nothing from any other tree", async ({ browser }) => {
  test.setTimeout(120_000);
  const a = await userWithKey(browser);
  const b = await userWithKey(browser);
  await scriptMessages(a.key, [], childrenAnswer(2, 'liveA', 400));
  await scriptMessages(b.key, [], childrenAnswer(2, 'liveB', 400));
  const treeA = await mustCreateTree(a.s.api, { breadth: 2, depth: 2 });
  const otherOfA = await mustCreateTree(a.s.api, { breadth: 2, depth: 2 });
  const treeB = await mustCreateTree(b.s.api, { breadth: 2, depth: 2 });

  const stream = await EventStream.open(eventsPath(treeA.id), a.s);
  try {
    expect(stream.status, 'the owner opens the stream').toBe(200);
    expect(stream.headers['content-type'] ?? '', 'as server-sent events').toContain('text/event-stream');
    const starts = await Promise.all([startGeneration(a.s.api, treeA.id), startGeneration(a.s.api, otherOfA.id), startGeneration(b.s.api, treeB.id)]);
    for (const r of starts) expect(acceptedProblems(r, fullSize(2, 2), 'starting generation'), describe(r)).toEqual([]);

    // Until all 6 generated nodes have arrived and every node's latest event is ready.
    const latest = () => {
      const m = new Map<string, GenNodeDto>();
      for (const n of stream.nodeEvents<GenNodeDto>()) m.set(n.id, n);
      return m;
    };
    await stream.waitFor(() => {
      const m = latest();
      const generated = [...m.values()].filter((n) => n.origin === 'generated');
      return generated.length === 6 && [...m.values()].every((n) => n.status === 'ready');
    }, 'all six nodes, each ready', 60_000);
    await settle([treeA.id, otherOfA.id, treeB.id]);

    const events = stream.nodeEvents<GenNodeDto>();
    const rows = await nodesWithDepth(treeA.id);
    const own = new Set(rows.map((n) => n.Id));
    const foreign = events.filter((e) => !own.has(e.id));
    expect(foreign.length, 'events about nodes of other trees (the same owner’s, or another user’s)').toBe(0);

    // Every generated node arrived as it is stored.
    const m = latest();
    for (const row of rows.filter((n) => n.Origin === 'Generated')) {
      const e = m.get(row.Id);
      expect(e, `an event for node ${row.Title}`).toBeDefined();
      expect({ parentId: e!.parentId, title: e!.title, depth: e!.depth, origin: e!.origin, status: e!.status }).toEqual({
        parentId: row.ParentId,
        title: row.Title,
        depth: row.depth,
        origin: 'generated',
        status: 'ready',
      });
    }
    // Status changes: every parent was seen pending or generating, then ready.
    for (const parent of rows.filter((n) => n.depth < 2)) {
      const statuses = events.filter((e) => e.id === parent.Id).map((e) => e.status);
      expect(statuses.some((st) => st === 'pending' || st === 'generating'), `node at depth ${parent.depth} shown pending or generating (got ${statuses.join(', ')})`).toBe(true);
      expect(statuses.at(-1), `node at depth ${parent.depth} ends ready`).toBe('ready');
    }
  } finally {
    stream.close();
  }
});

test('another user gets 404 for a tree’s event stream, an anonymous caller 401, and a tree that does not exist 404', async ({ browser }) => {
  const a = await userWithKey(browser);
  const b = await userWithKey(browser);
  const tree = await mustCreateTree(a.s.api, { breadth: 2, depth: 1 });
  const checks: [string, { ip: string; cookies: typeof a.s.cookies }, string, number][] = [
    ["another user, on A's tree", b.s, eventsPath(tree.id), 404],
    ["an anonymous caller, on A's tree", { ip: a.s.ip, cookies: [] }, eventsPath(tree.id), 401],
    ['the owner, on a tree that does not exist', a.s, eventsPath(randomUUID()), 404],
  ];
  const problems: string[] = [];
  for (const [who, auth, path, status] of checks) {
    const s = await EventStream.open(path, auth);
    s.close();
    if (s.status !== status) problems.push(`${who}: expected ${status}, got ${s.status || 'no response'}`);
    if (s.events.length) problems.push(`${who}: received ${s.events.length} event(s)`);
    if (s.raw.includes(tree.title) || s.raw.includes(a.s.email)) problems.push(`${who}: the response shows A's data`);
  }
  const own = await EventStream.open(eventsPath(tree.id), a.s);
  own.close();
  if (own.status !== 200) problems.push(`the owner: expected 200, got ${own.status || 'no response'}`);
  expect(problems).toEqual([]);
});

test("a failed generation reaches the stream as the parent's error status, with a generic message saying the key was rejected", async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  await scriptMessages(key, ['invalid-key']);
  const tree = await mustCreateTree(s.api, { breadth: 2, depth: 1 });
  const seed = seedOf(tree);
  const stream = await EventStream.open(eventsPath(tree.id), s);
  try {
    expect(stream.status).toBe(200);
    expect(acceptedProblems(await startGeneration(s.api, tree.id), fullSize(2, 1), 'starting generation')).toEqual([]);
    await stream.waitFor((st) => st.nodeEvents<GenNodeDto>().some((n) => n.id === seed.id && n.status === 'error'), "the seed's error status");
    const event = stream.nodeEvents<GenNodeDto>().filter((n) => n.id === seed.id && n.status === 'error').at(-1)!;
    expect(genericMessageProblems(event.error, 'the error in the event')).toEqual([]);
    expect(event.error ?? '', 'the message says the key was rejected').toMatch(/key/i);
    expect(event.error ?? '').toMatch(/reject|invalid|not accepted|not valid/i);
  } finally {
    stream.close();
  }
});

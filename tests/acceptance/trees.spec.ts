// Trees without generation: create, list, open, rename, delete and export a
// tree, and add or delete custom nodes (SPEC.md, "Features", "Data model",
// "Limits and abuse protection"). The API contract is in support/trees.ts and
// README.md. Values SPEC.md doesn't set are in PROPOSED (support/trees.ts).
import { describe, type ApiResult } from './support/api.ts';
import { accountSnapshot, query, userById } from './support/db.ts';
import { requestsWithKey } from './support/fake-anthropic.ts';
import { randomUUID } from './support/ids.ts';
import { signIn, type Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import {
  activatedUser,
  addChild,
  createTree,
  deleteNode,
  deleteTree,
  errorText,
  exportTree,
  getTree,
  listTrees,
  mustCreateTree,
  nodeCountOf,
  nodeRow,
  nodeRowsOf,
  nodesOfTree,
  PROPOSED,
  renameTree,
  responseDepthProblems,
  seedOf,
  treeRow,
  treeSettings,
  treesOf,
  type NodeDto,
  type TreeDto,
} from './support/trees.ts';
import { newValidKey } from './support/fake-anthropic.ts';

function expectStatus(res: ApiResult, status: number, what: string) {
  expect(res.status, `${what}: got ${describe(res)}`).toBe(status);
}

/** No stack trace, exception name or SQL in an error response (ASVS v5.0.0-16.5.1). */
function expectGenericError(res: ApiResult) {
  expect(res.text).not.toMatch(/\n\s+at |Exception|Npgsql|SELECT |INSERT |UPDATE |DELETE FROM/);
}

/** Adds a custom child and returns it; fails the test unless 201. */
async function mustAddChild(s: Session, treeId: string, parentId: string, title = `Custom ${randomUUID().slice(0, 8)}`): Promise<NodeDto> {
  const res = await addChild(s.api, treeId, parentId, { title });
  expectStatus(res, 201, 'adding a custom child');
  return res.json as NodeDto;
}

/** Requests the fake Anthropic API received with this key, other than the models-list check at registration. */
async function claudeCallsWith(key: string) {
  return (await requestsWithKey(key)).filter((r) => !(r.method === 'GET' && r.path === '/v1/models'));
}

// ------------------------------------------------------------------ create

test('an activated user creates a tree from seed text and settings, and gets it back with its seed node', async ({ browser }) => {
  const s = await signIn(browser);
  const key = await newValidKey();
  expectStatus(await s.api.putKey(s.id, key), 200, 'registering a key');
  const settings = treeSettings({ breadth: 4, depth: 3, timeMode: 'fixed', timeStep: 2.5, tone: 80, generationMode: 'lazy', model: 'opus' });
  const before = Date.now();

  const res = await createTree(s.api, settings);
  expectStatus(res, 201, 'creating a tree');
  const tree = res.json as TreeDto;
  expect(tree).toMatchObject({
    title: settings.title,
    breadth: 4,
    depth: 3,
    timeMode: 'fixed',
    timeStep: 2.5,
    tone: 80,
    generationMode: 'lazy',
    model: 'opus',
  });
  expect(typeof tree.id).toBe('string');
  expect(Date.parse(tree.createdAt), 'createdAt is the time of creation').toBeGreaterThanOrEqual(before - 60_000);
  expect(tree.nodes, 'the new tree holds only its seed node').toHaveLength(1);
  expect(seedOf(tree)).toMatchObject({ parentId: null, depth: 0, title: settings.title, summary: settings.seed, origin: 'custom' });

  const row = await treeRow(tree.id);
  expect(row, 'a trees row').toBeDefined();
  expect(row).toMatchObject({ UserId: s.id, Title: settings.title, Breadth: 4, Depth: 3, TimeMode: 'Fixed', Tone: 80, GenerationMode: 'Lazy', Model: 'Opus' });
  expect(Number(row!.TimeStep)).toBe(2.5);
  expect(await nodesOfTree(tree.id), 'one node row: the seed').toHaveLength(1);
  expect(await nodeCountOf(s.id), 'NodeCount counts the seed').toBe(1);
  expect(await nodeRowsOf(s.id)).toBe(1);
  expect(await claudeCallsWith(key), 'creating a tree makes no Claude calls in this slice').toEqual([]);
});

test('an adaptive tree stores its jump range, and the model defaults to Sonnet when not given', async ({ browser }) => {
  const s = await activatedUser(browser);
  const { model: _omit, ...settings } = treeSettings({ timeMode: 'adaptive', timeStep: undefined, minJump: 0.5, maxJump: 25 });
  const res = await createTree(s.api, settings);
  expectStatus(res, 201, 'creating an adaptive tree without a model');
  expect(res.json).toMatchObject({ timeMode: 'adaptive', minJump: 0.5, maxJump: 25, model: 'sonnet' });
  const row = await treeRow((res.json as TreeDto).id);
  expect(row).toMatchObject({ TimeMode: 'Adaptive', Model: 'Sonnet' });
  expect([Number(row!.MinJump), Number(row!.MaxJump)]).toEqual([0.5, 25]);
});

test('breadth and depth are accepted across their whole allowed range', async ({ browser }) => {
  const s = await activatedUser(browser);
  const { breadth, depth } = PROPOSED;
  for (const [b, d] of [
    [breadth.min, depth.min],
    [breadth.max, depth.max],
    [breadth.min, depth.max],
    [breadth.max, depth.min],
  ] as const) {
    const res = await createTree(s.api, treeSettings({ breadth: b, depth: d }));
    expectStatus(res, 201, `creating a tree with breadth ${b} and depth ${d}`);
  }
  for (const mode of ['full', 'lazy'] as const) {
    for (const model of ['haiku', 'sonnet', 'opus'] as const) {
      const res = await createTree(s.api, treeSettings({ generationMode: mode, model }));
      expectStatus(res, 201, `creating a ${mode} tree with ${model}`);
    }
  }
  expect(await treesOf(s.id)).toHaveLength(10);
});

test('every invalid setting is refused with 400 and a clear message, and nothing is written', async ({ browser }) => {
  const s = await activatedUser(browser);
  const before = await accountSnapshot(s.id);
  const { breadth, depth, tone, maxYears } = PROPOSED;
  const valid = treeSettings();
  const { title: _t, ...noTitle } = valid;
  const { seed: _s, ...noSeed } = valid;
  const { breadth: _b, ...noBreadth } = valid;
  const { depth: _d, ...noDepth } = valid;
  const { timeMode: _m, ...noTimeMode } = valid;
  const { tone: _n, ...noTone } = valid;
  const { generationMode: _g, ...noGenerationMode } = valid;
  const { timeStep: _st, ...fixedWithoutStep } = valid;

  const cases: [string, unknown][] = [
    ['no body fields', {}],
    ['a body that is not an object', [valid]],
    ['no title', noTitle],
    ['no seed', noSeed],
    ['no breadth', noBreadth],
    ['no depth', noDepth],
    ['no time mode', noTimeMode],
    ['no tone', noTone],
    ['no generation mode', noGenerationMode],
    [`breadth ${breadth.min - 1}`, { ...valid, breadth: breadth.min - 1 }],
    [`breadth ${breadth.max + 1}`, { ...valid, breadth: breadth.max + 1 }],
    ['breadth 2.5', { ...valid, breadth: 2.5 }],
    [`depth ${depth.min - 1}`, { ...valid, depth: depth.min - 1 }],
    [`depth ${depth.max + 1}`, { ...valid, depth: depth.max + 1 }],
    ['depth 1.5', { ...valid, depth: 1.5 }],
    [`tone ${tone.min - 1}`, { ...valid, tone: tone.min - 1 }],
    [`tone ${tone.max + 1}`, { ...valid, tone: tone.max + 1 }],
    ['tone 50.5', { ...valid, tone: 50.5 }],
    ['time mode "weekly"', { ...valid, timeMode: 'weekly' }],
    ['generation mode "eager"', { ...valid, generationMode: 'eager' }],
    ['model "gpt"', { ...valid, model: 'gpt' }],
    ['fixed mode without a time step', fixedWithoutStep],
    ['fixed mode with time step 0', { ...valid, timeStep: 0 }],
    ['fixed mode with a negative time step', { ...valid, timeStep: -1 }],
    [`fixed mode with time step ${maxYears + 1}`, { ...valid, timeStep: maxYears + 1 }],
    ['adaptive mode without jumps', { ...valid, timeMode: 'adaptive', timeStep: undefined }],
    ['adaptive mode with min jump 0', { ...valid, timeMode: 'adaptive', minJump: 0, maxJump: 5 }],
    ['adaptive mode with min jump above max jump', { ...valid, timeMode: 'adaptive', minJump: 10, maxJump: 5 }],
    [`adaptive mode with max jump ${maxYears + 1}`, { ...valid, timeMode: 'adaptive', minJump: 1, maxJump: maxYears + 1 }],
  ];
  const failures: string[] = [];
  for (const [label, body] of cases) {
    const res = await createTree(s.api, body);
    if (res.status !== 400) failures.push(`${label}: expected 400, got ${describe(res)}`);
    else if (!errorText(res).trim()) failures.push(`${label}: 400 without a message`);
    else if (/\n\s+at |Exception|Npgsql|SELECT |INSERT /.test(res.text)) failures.push(`${label}: the error shows internals: ${describe(res)}`);
  }
  expect(failures, 'invalid settings that were not refused cleanly').toEqual([]);
  expect(await accountSnapshot(s.id), 'the account rows after the refused requests').toBe(before);
});

test("the seed and title length limits are enforced at the boundary, and refusals write nothing", async ({ browser }) => {
  const s = await activatedUser(browser);
  const { seedMaxLength, titleMaxLength } = PROPOSED;

  for (const [label, overrides] of [
    [`a ${seedMaxLength}-character seed`, { seed: 's'.repeat(seedMaxLength) }],
    ['a 1-character seed', { seed: 's' }],
    [`a ${titleMaxLength}-character title`, { title: 't'.repeat(titleMaxLength) }],
    ['a 1-character title', { title: 't' }],
  ] as const) {
    const res = await createTree(s.api, treeSettings(overrides));
    expectStatus(res, 201, `creating a tree with ${label}`);
    const seed = seedOf(res.json as TreeDto);
    if ('seed' in overrides) expect(seed.summary).toBe(overrides.seed);
    else expect(seed.title).toBe(overrides.title);
  }

  const before = await accountSnapshot(s.id);
  const failures: string[] = [];
  for (const [label, overrides] of [
    [`a ${seedMaxLength + 1}-character seed`, { seed: 's'.repeat(seedMaxLength + 1) }],
    ['an empty seed', { seed: '' }],
    ['a whitespace-only seed', { seed: '   \n\t ' }],
    [`a ${titleMaxLength + 1}-character title`, { title: 't'.repeat(titleMaxLength + 1) }],
    ['an empty title', { title: '' }],
    ['a whitespace-only title', { title: '    ' }],
  ] as const) {
    const res = await createTree(s.api, treeSettings(overrides));
    if (res.status !== 400) failures.push(`${label}: expected 400, got ${describe(res)}`);
  }
  expect(failures, 'over-long or empty text that was not refused').toEqual([]);
  expect(await accountSnapshot(s.id), 'the account rows after the refused requests').toBe(before);
});

test("an account without a key can't create a tree, and is told to add one; nothing is written", async ({ browser }) => {
  const s = await signIn(browser); // signed in, never activated
  const before = await accountSnapshot(s.id);
  const res = await createTree(s.api, treeSettings());
  expectStatus(res, PROPOSED.notActivatedStatus, 'creating a tree without a key');
  expect(errorText(res), 'the message points the user to their API key').toMatch(/key/i);
  expectGenericError(res);
  expect(await accountSnapshot(s.id)).toBe(before);
  expect((await userById(s.id))!.ActivatedAt).toBeNull();
});

test("an account whose key was deleted can still read, rename, export and delete its trees, but can't create trees or nodes", async ({
  browser,
}) => {
  const s = await activatedUser(browser);
  const keep = await mustCreateTree(s.api);
  const remove = await mustCreateTree(s.api);
  expectStatus(await s.api.deleteKey(s.id), 204, 'deleting the key');

  const before = await accountSnapshot(s.id);
  expectStatus(await createTree(s.api, treeSettings()), PROPOSED.notActivatedStatus, 'creating a tree after deleting the key');
  expectStatus(await addChild(s.api, keep.id, seedOf(keep).id, { title: 'No key' }), PROPOSED.notActivatedStatus, 'adding a custom node after deleting the key');
  expect(await accountSnapshot(s.id), 'nothing written by the refused requests').toBe(before);

  expectStatus(await listTrees(s.api), 200, 'listing trees');
  expectStatus(await getTree(s.api, keep.id), 200, 'opening a tree');
  expectStatus(await renameTree(s.api, keep.id, { title: 'Renamed without a key' }), 200, 'renaming a tree');
  expectStatus(await exportTree(s.api, keep.id), 200, 'exporting a tree');
  expectStatus(await deleteTree(s.api, remove.id), 204, 'deleting a tree');
});

test('server-owned fields sent when creating a tree are ignored or refused, never stored', async ({ browser }) => {
  const s = await activatedUser(browser);
  const other = await activatedUser(browser);
  const otherBefore = await accountSnapshot(other.id);
  const forgedId = randomUUID();
  const res = await createTree(s.api, {
    ...treeSettings(),
    id: forgedId,
    userId: other.id,
    nodeCount: 4000,
    createdAt: '2000-01-01T00:00:00Z',
    updatedAt: '2000-01-01T00:00:00Z',
    nodes: [{ id: randomUUID(), parentId: null, title: 'Smuggled node', summary: '' }],
  });
  expect([201, 400], `creating a tree with server-owned fields: got ${describe(res)}`).toContain(res.status);

  expect(await treeRow(forgedId), 'no tree with the forged ID').toBeUndefined();
  expect(await accountSnapshot(other.id), "the other account's rows").toBe(otherBefore);
  if (res.status === 201) {
    const tree = res.json as TreeDto;
    expect((await treeRow(tree.id))!.UserId, 'the tree belongs to the caller').toBe(s.id);
    expect(Date.parse(tree.createdAt), 'createdAt set by the server').toBeGreaterThan(Date.parse('2020-01-01'));
    expect(tree.nodes, 'only the seed node, no smuggled nodes').toHaveLength(1);
  }
  expect(await nodeCountOf(s.id), 'NodeCount set by the server').toBe(await nodeRowsOf(s.id));
});

// ------------------------------------------------------- list, open, rename

test('a user lists only their own trees', async ({ browser }) => {
  const a = await activatedUser(browser);
  const b = await activatedUser(browser);
  const a1 = await mustCreateTree(a.api);
  const a2 = await mustCreateTree(a.api);
  const b1 = await mustCreateTree(b.api);

  const res = await listTrees(a.api);
  expectStatus(res, 200, "listing A's trees");
  const list = res.json as { id: string; title: string }[];
  expect(list.map((t) => t.id).sort()).toEqual([a1.id, a2.id].sort());
  expect(list.find((t) => t.id === a1.id)).toMatchObject({ title: a1.title });
  expect(res.text).not.toContain(b1.id);
  expect(res.text).not.toContain(b1.title);

  const empty = await listTrees((await activatedUser(browser)).api);
  expectStatus(empty, 200, 'listing trees for a user with none');
  expect(empty.json).toEqual([]);
});

test('opening a tree returns its settings and every node, with each node one level deeper than its parent', async ({ browser }) => {
  const s = await activatedUser(browser);
  const created = await mustCreateTree(s.api, { depth: 3 });
  const seed = seedOf(created);
  const child = await mustAddChild(s, created.id, seed.id);
  const grandchild = await mustAddChild(s, created.id, child.id);
  await mustAddChild(s, created.id, seed.id);

  const res = await getTree(s.api, created.id);
  expectStatus(res, 200, 'opening the tree');
  const tree = res.json as TreeDto;
  expect(tree).toMatchObject({ id: created.id, title: created.title, breadth: created.breadth, depth: 3 });
  expect(tree.nodes.map((n) => n.id).sort()).toEqual((await nodesOfTree(created.id)).map((n) => n.Id).sort());
  expect(tree.nodes.find((n) => n.id === grandchild.id)).toMatchObject({ parentId: child.id, depth: 2 });
  expect(responseDepthProblems(tree), 'depth problems in the response').toEqual([]);

  expectStatus(await getTree(s.api, randomUUID()), 404, 'opening a tree that does not exist');
});

test('renaming a tree changes only its title and updatedAt; an invalid title is refused and changes nothing', async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api);
  const before = (await treeRow(tree.id))!;
  const nodesBefore = await nodesOfTree(tree.id);

  const res = await renameTree(s.api, tree.id, { title: 'Renamed fixture tree' });
  expectStatus(res, 200, 'renaming the tree');
  expect(res.json).toMatchObject({ id: tree.id, title: 'Renamed fixture tree' });
  const after = (await treeRow(tree.id))!;
  expect(after.Title).toBe('Renamed fixture tree');
  expect(after.UpdatedAt.getTime(), 'updatedAt moves forward').toBeGreaterThan(before.UpdatedAt.getTime());
  const { Title: _a, UpdatedAt: _b, ...restAfter } = after;
  const { Title: _c, UpdatedAt: _d, ...restBefore } = before;
  expect(restAfter, 'no other tree field changes').toEqual(restBefore);
  expect(await nodesOfTree(tree.id), 'the nodes are untouched').toEqual(nodesBefore);
  expect((await listTrees(s.api)).json).toEqual([expect.objectContaining({ id: tree.id, title: 'Renamed fixture tree' })]);

  const snapshot = await accountSnapshot(s.id);
  const failures: string[] = [];
  for (const [label, body] of [
    ['an empty title', { title: '' }],
    ['a whitespace-only title', { title: '   ' }],
    [`a ${PROPOSED.titleMaxLength + 1}-character title`, { title: 'x'.repeat(PROPOSED.titleMaxLength + 1) }],
    ['no title', {}],
    ['a numeric title', { title: 42 }],
  ] as const) {
    const r = await renameTree(s.api, tree.id, body);
    if (r.status !== 400) failures.push(`${label}: expected 400, got ${describe(r)}`);
  }
  // Settings other than the title can't be changed by a rename (they change through regeneration, a later slice).
  const sneaky = await renameTree(s.api, tree.id, { title: 'Renamed fixture tree', breadth: 5, userId: randomUUID() });
  if (![200, 400].includes(sneaky.status)) failures.push(`a rename with extra fields: expected 200 or 400, got ${describe(sneaky)}`);
  expect(failures).toEqual([]);
  const final = (await treeRow(tree.id))!;
  expect([final.Breadth, final.UserId, final.Title], 'breadth, owner and title after the refused or partial renames').toEqual([
    before.Breadth,
    s.id,
    'Renamed fixture tree',
  ]);
  if (sneaky.status === 400) expect(await accountSnapshot(s.id)).toBe(snapshot);
});

// ------------------------------------------------------------------ delete

test("deleting a tree removes it with all its nodes and jobs, and lowers NodeCount by the tree's node count", async ({ browser }) => {
  const s = await activatedUser(browser);
  const keep = await mustCreateTree(s.api);
  const tree = await mustCreateTree(s.api, { depth: 3 });
  const child = await mustAddChild(s, tree.id, seedOf(tree).id);
  await mustAddChild(s, tree.id, child.id);
  await mustAddChild(s, tree.id, seedOf(tree).id);
  expect(await nodeCountOf(s.id)).toBe(5);

  const res = await deleteTree(s.api, tree.id);
  expectStatus(res, 204, 'deleting the tree');
  expect(await treeRow(tree.id), 'the trees row is gone').toBeUndefined();
  expect(await nodesOfTree(tree.id), 'its nodes are gone').toEqual([]);
  expect(await query(`SELECT 1 FROM generation_jobs WHERE "TreeId" = $1`, [tree.id]), 'its jobs are gone').toEqual([]);
  expect(await nodeCountOf(s.id), 'NodeCount after the delete').toBe(1);
  expect(await nodeRowsOf(s.id)).toBe(1);
  expect(await treeRow(keep.id), 'the other tree is untouched').toBeDefined();

  expectStatus(await getTree(s.api, tree.id), 404, 'opening the deleted tree');
  expectStatus(await deleteTree(s.api, tree.id), 404, 'deleting it again');
  expect(await nodeCountOf(s.id), 'NodeCount after the repeated delete').toBe(1);
});

// ------------------------------------------------------------------ export

test('exporting a tree downloads JSON with its settings and every node, and nothing about the account', async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api, { depth: 2, timeMode: 'adaptive', timeStep: undefined, minJump: 1, maxJump: 10 });
  const child = await mustAddChild(s, tree.id, seedOf(tree).id, 'Exported child');
  await mustAddChild(s, tree.id, child.id, 'Exported grandchild');

  const res = await exportTree(s.api, tree.id);
  expectStatus(res, 200, 'exporting the tree');
  expect(res.contentType, 'served as JSON').toContain('application/json');
  const exported = res.json as Record<string, unknown> & { nodes?: Partial<NodeDto>[] };
  expect(exported, 'the export parses as a JSON object').toBeInstanceOf(Object);
  expect(exported).toMatchObject({
    title: tree.title,
    breadth: tree.breadth,
    depth: 2,
    timeMode: 'adaptive',
    minJump: 1,
    maxJump: 10,
    tone: tree.tone,
    generationMode: tree.generationMode,
    model: tree.model,
  });
  const rows = await nodesOfTree(tree.id);
  expect((exported.nodes ?? []).map((n) => [n.id, n.parentId, n.title]).sort(), 'every node, with its parent').toEqual(
    rows.map((n) => [n.Id, n.ParentId, n.Title]).sort(),
  );
  for (const n of exported.nodes ?? []) {
    expect(Object.keys(n), 'each exported node has its content fields').toEqual(
      expect.arrayContaining(['id', 'parentId', 'title', 'summary', 'timeLabel', 'timeOffset', 'divergence', 'origin', 'pinned']),
    );
  }
  expect(res.text, "the account's ID is not in the export").not.toContain(s.id);
  expect(res.text, "the account's email is not in the export").not.toContain(s.email);
  expect(res.text).not.toMatch(/"(userId|email|keyHash|encryptedKey|keyHint|nodeCount)"/i);
});

test('the export is offered as a .json file download', async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api);
  const { page } = s.visitor;
  const response = await page.request.get(`/api/trees/${tree.id}/export`);
  expect(response.status()).toBe(200);
  const disposition = response.headers()['content-disposition'] ?? '';
  expect(disposition, 'Content-Disposition').toMatch(/^attachment/i);
  expect(disposition, 'a .json file name').toMatch(/filename\*?=[^;]*\.json/i);
});

// ------------------------------------------------------------ custom nodes

test('adding a custom child creates one node one level below its parent, counts toward NodeCount, and calls no model', async ({
  browser,
}) => {
  const s = await signIn(browser);
  const key = await newValidKey();
  expectStatus(await s.api.putKey(s.id, key), 200, 'registering a key');
  const tree = await mustCreateTree(s.api, { depth: 3 });
  const seed = seedOf(tree);

  const res = await addChild(s.api, tree.id, seed.id, {
    title: 'The bridge is built a year early',
    summary: 'A synthetic alternate event.',
    timeLabel: 'Year 1',
    timeOffset: 1,
    divergence: 'The vote passes unanimously.',
  });
  expectStatus(res, 201, 'adding a custom child');
  const node = res.json as NodeDto;
  expect(node).toMatchObject({
    parentId: seed.id,
    depth: 1,
    title: 'The bridge is built a year early',
    summary: 'A synthetic alternate event.',
    timeLabel: 'Year 1',
    timeOffset: 1,
    divergence: 'The vote passes unanimously.',
    origin: 'custom',
    status: 'ready',
    pinned: false,
  });
  expect(await nodeRow(node.id)).toMatchObject({ TreeId: tree.id, ParentId: seed.id, Origin: 'Custom' });
  expect(await nodeCountOf(s.id)).toBe(2);
  expect(await nodeRowsOf(s.id)).toBe(2);
  expect(await claudeCallsWith(key), 'adding a custom node makes no Claude calls').toEqual([]);

  // Only the title is required.
  const minimal = await addChild(s.api, tree.id, node.id, { title: 'Minimal custom node' });
  expectStatus(minimal, 201, 'adding a custom child with only a title');
  expect(minimal.json).toMatchObject({ parentId: node.id, depth: 2, title: 'Minimal custom node', origin: 'custom' });
  expect(await nodeCountOf(s.id)).toBe(3);
});

test('custom node field limits are enforced at the boundary, and refusals write nothing', async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api);
  const seedId = seedOf(tree).id;

  const atLimit = await addChild(s.api, tree.id, seedId, {
    title: 't'.repeat(120),
    summary: 's'.repeat(1200),
    timeLabel: 'l'.repeat(60),
    divergence: 'd'.repeat(200),
    timeOffset: 3,
  });
  expectStatus(atLimit, 201, 'adding a custom child with every field at its length limit');

  const before = await accountSnapshot(s.id);
  const failures: string[] = [];
  for (const [label, body] of [
    ['a 121-character title', { title: 't'.repeat(121) }],
    ['a 1,201-character summary', { title: 'ok', summary: 's'.repeat(1201) }],
    ['a 61-character time label', { title: 'ok', timeLabel: 'l'.repeat(61) }],
    ['a 201-character divergence', { title: 'ok', divergence: 'd'.repeat(201) }],
    ['no title', { summary: 'no title' }],
    ['an empty title', { title: '' }],
    ['a whitespace-only title', { title: '  ' }],
    ['a time offset that is not a number', { title: 'ok', timeOffset: 'soon' }],
  ] as const) {
    const res = await addChild(s.api, tree.id, seedId, body);
    if (res.status !== 400) failures.push(`${label}: expected 400, got ${describe(res)}`);
  }
  expect(failures, 'invalid custom nodes that were not refused').toEqual([]);
  expect(await accountSnapshot(s.id), 'the account rows after the refused requests').toBe(before);
});

test("server-owned node fields sent when adding a custom child are ignored or refused", async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api);
  const other = await mustCreateTree(s.api);
  const forgedId = randomUUID();
  const res = await addChild(s.api, tree.id, seedOf(tree).id, {
    title: 'Forged fields',
    id: forgedId,
    treeId: other.id,
    parentId: seedOf(other).id,
    origin: 'generated',
    status: 'stale',
    pinned: true,
    version: 7,
  });
  expect([201, 400], `adding a child with server-owned fields: got ${describe(res)}`).toContain(res.status);
  expect(await nodeRow(forgedId), 'no node with the forged ID').toBeUndefined();
  expect(await nodesOfTree(other.id), 'nothing added to the other tree').toHaveLength(1);
  if (res.status === 201) {
    const node = res.json as NodeDto;
    expect(await nodeRow(node.id)).toMatchObject({ TreeId: tree.id, ParentId: seedOf(tree).id, Origin: 'Custom', Status: 'Ready' });
    expect(node).toMatchObject({ pinned: false, version: 1 });
  }
  expect(await nodeCountOf(s.id)).toBe(await nodeRowsOf(s.id));
});

test("a custom child below the tree's depth is refused, and nothing is written", async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api, { depth: 1 });
  const leaf = await mustAddChild(s, tree.id, seedOf(tree).id);
  const before = await accountSnapshot(s.id);

  const res = await addChild(s.api, tree.id, leaf.id, { title: 'Too deep' });
  expectStatus(res, 400, "adding a child below the tree's depth");
  expect(errorText(res), 'the message mentions the depth').toMatch(/depth/i);
  expect(await accountSnapshot(s.id)).toBe(before);
});

test("custom children don't count toward breadth: a breadth-1 tree takes several custom children", async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api, { breadth: 1, depth: 2 });
  for (let i = 0; i < 3; i++) await mustAddChild(s, tree.id, seedOf(tree).id);
  expect(await nodesOfTree(tree.id)).toHaveLength(4);
  expect(await nodeCountOf(s.id)).toBe(4);
});

test('deleting a node removes it and its whole subtree, and lowers NodeCount by the subtree size', async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api, { depth: 3 });
  const seed = seedOf(tree);
  const a = await mustAddChild(s, tree.id, seed.id);
  const a1 = await mustAddChild(s, tree.id, a.id);
  const a1x = await mustAddChild(s, tree.id, a1.id);
  const a2 = await mustAddChild(s, tree.id, a.id);
  const b = await mustAddChild(s, tree.id, seed.id);
  expect(await nodeCountOf(s.id)).toBe(6);

  const res = await deleteNode(s.api, tree.id, a.id);
  expectStatus(res, 204, 'deleting a node with descendants');
  for (const gone of [a, a1, a1x, a2]) expect(await nodeRow(gone.id), `node ${gone.title} is gone`).toBeUndefined();
  expect((await nodesOfTree(tree.id)).map((n) => n.Id).sort()).toEqual([seed.id, b.id].sort());
  expect(await nodeCountOf(s.id), 'NodeCount after removing a 4-node subtree').toBe(2);
  expect(await nodeRowsOf(s.id)).toBe(2);

  expectStatus(await deleteNode(s.api, tree.id, b.id), 204, 'deleting a leaf');
  expect(await nodeCountOf(s.id)).toBe(1);
  expectStatus(await deleteNode(s.api, tree.id, b.id), 404, 'deleting the same node again');
  expect(await nodeCountOf(s.id)).toBe(1);
});

test("deleting a tree's seed node is refused (delete the tree instead), and nothing is written", async ({ browser }) => {
  const s = await activatedUser(browser);
  const tree = await mustCreateTree(s.api);
  await mustAddChild(s, tree.id, seedOf(tree).id);
  const before = await accountSnapshot(s.id);
  const res = await deleteNode(s.api, tree.id, seedOf(tree).id);
  expectStatus(res, 400, 'deleting the seed node');
  expectGenericError(res);
  expect(await accountSnapshot(s.id)).toBe(before);
});

test("a node addressed through another of the user's trees is not found, and nothing is written", async ({ browser }) => {
  const s = await activatedUser(browser);
  const t1 = await mustCreateTree(s.api);
  const t2 = await mustCreateTree(s.api);
  const n1 = await mustAddChild(s, t1.id, seedOf(t1).id);
  const before = await accountSnapshot(s.id);

  const failures = [
    [await addChild(s.api, t2.id, n1.id, { title: 'Wrong tree' }), 'adding a child to a node of tree 1 through tree 2'],
    [await deleteNode(s.api, t2.id, n1.id), 'deleting a node of tree 1 through tree 2'],
    [await addChild(s.api, t1.id, randomUUID(), { title: 'No parent' }), 'adding a child to a node that does not exist'],
    [await addChild(s.api, randomUUID(), seedOf(t1).id, { title: 'No tree' }), 'adding a child through a tree that does not exist'],
  ]
    .filter(([res]) => (res as ApiResult).status !== 404)
    .map(([res, label]) => `${label}: expected 404, got ${describe(res as ApiResult)}`);
  expect(failures).toEqual([]);
  expect(await accountSnapshot(s.id)).toBe(before);
});

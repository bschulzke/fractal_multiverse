// Editing a node and regenerating below it (SPEC.md, "Editing and
// regeneration"): what an edit saves, what it keeps, removes and regenerates,
// in full and lazy mode, that nothing below the node changes until the new
// generations are all done, the size it reports before and after, the quota,
// the version check, validation, and an edit that lands while the node's
// children are being generated. The contract is in support/editing.ts and README.md,
// "Editing and regeneration".
//
// Every test scripts the fake Anthropic API's answers for its own key and
// waits for generation by reading generation_jobs. The fake answers calls in
// the order they arrive, with a fixed number of children, so each test is
// built so that every call in one wave asks for the same number of children.
import { describe, type ApiResult } from './support/api.ts';
import { accountSnapshot, query } from './support/db.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  apiShowsOldTreeProblems,
  beforeRegeneration,
  childrenOf,
  editAcceptedProblems,
  editNode,
  editNodesWithDepth,
  generatedTree,
  mustFind,
  nodesFromApi,
  pinDirectly,
  regenerationProblems,
  regenerationSizeOf,
  sizeOf,
  sizeProblems,
  type EditNodeDto,
  type RegenerationSize,
} from './support/editing.ts';
import {
  childrenAnswer,
  claudeCalls,
  FIELD_LIMITS,
  jobsOfTree,
  nodeContentSnapshot,
  numberedAnswers,
  requestText,
  settle,
  startGeneration,
  userWithKey,
  waitFor,
} from './support/generation.ts';
import { expect, test } from './support/test.ts';
import {
  addChild,
  capRefusalProblems,
  deleteNode,
  invariantProblems,
  mustCreateTree,
  NODE_CAP,
  nodeCountOf,
  nodesOfTree,
  PROPOSED,
  removeLeavesDirectly,
  seedFillerTree,
} from './support/trees.ts';

function expectStatus(res: ApiResult, status: number, what: string) {
  expect(res.status, `${what}: got ${describe(res)}`).toBe(status);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const NOTHING: RegenerationSize = { projectedNodes: 0, projectedCalls: 0, removedNodes: 0 };

/** Edited text that is easy to find in a later request, and in no fixture answer. */
const edited = (tag: string) => ({
  title: `Edited event [${tag}]`,
  summary: `An edited synthetic event. Summary text <${tag}:summary>.`,
  divergence: `Edited divergence <${tag}:divergence>`,
});

// ------------------------------------------------------------- the basics

test('editing a generated node saves the new text, marks it edited with the next version, keeps the old branch in place until new generations are all done, then replaces it, and changes nothing else', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 3 }, 'base');
  const a = nodes.find((n) => n.depth === 1)!;
  const oldSummary = a.Summary;
  const before = await beforeRegeneration(tree.id, a.Id);
  // Below A: 2 children and 4 grandchildren, all removed. A gets 2 new children (1 call), each of them 2 (2 calls).
  const size = { projectedNodes: 6, projectedCalls: 3, removedNodes: 6 };
  expect(sizeOf(before.plan), 'the reference model agrees with the numbers written here').toEqual(size);

  // The preview reports the size and changes nothing.
  const account = await accountSnapshot(s.id);
  const calls = (await claudeCalls(key)).length;
  expect(sizeProblems(await regenerationSizeOf(s.api, tree.id, a.Id), 200, size, 'the regeneration preview'), 'GET …/regeneration reports the size').toEqual([]);
  expect(await accountSnapshot(s.id), 'the preview changes nothing').toBe(account);
  expect((await claudeCalls(key)).length, 'the preview makes no Claude call').toBe(calls);

  // Each call takes 2.5 s, so the test can look at the tree while the regeneration is under way.
  await scriptMessages(key, numberedAnswers(3, 2, 2_500, (i) => `regen.c${i}`));
  const text = edited('edit.A');
  const res = await editNode(s.api, tree.id, a.Id, { version: 1, ...text });
  expect(editAcceptedProblems(res, size, 'editing A'), 'PATCH answers 202 with the size and the edited node').toEqual([]);
  const node = (res.json as { node: EditNodeDto }).node;
  expect({ id: node.id, title: node.title, summary: node.summary, divergence: node.divergence, origin: node.origin, version: node.version, stale: node.stale }).toEqual({
    id: a.Id,
    ...text,
    origin: 'edited',
    version: 2,
    stale: false,
  });
  expect({ timeLabel: node.timeLabel, timeOffset: node.timeOffset }, 'fields left out of the edit keep their values').toEqual({ timeLabel: a.TimeLabel, timeOffset: Number(a.TimeOffset) });

  // While the new children are being generated, the old branch is still there, unchanged, and nothing new shows.
  await waitFor(() => claudeCalls(key), (c) => c.length > calls, "the call for A's new children");
  expect(await apiShowsOldTreeProblems(s.api, tree.id, a.Id, before), 'GET /api/trees/{id} during the regeneration').toEqual([]);
  const during = (await nodesFromApi(s.api, tree.id)).find((n) => n.id === a.Id)!;
  expect({ title: during.title, status: during.status }, 'A shows its new text, and that its children are being generated').toEqual({ title: text.title, status: expect.stringMatching(/^(pending|generating)$/) });
  await waitFor(() => claudeCalls(key), (c) => c.length > calls + 1, 'the second wave of calls');
  expect(await apiShowsOldTreeProblems(s.api, tree.id, a.Id, before), "after A's new children were generated, but before theirs were").toEqual([]);

  await settle([tree.id]);
  expect(await regenerationProblems(tree.id, a.Id, before, 'edit')).toEqual([]);
  const after = mustFind(await editNodesWithDepth(tree.id), a.Id, 'A');
  expect({ Title: after.Title, Summary: after.Summary, Divergence: after.Divergence, Origin: after.Origin, Version: Number(after.Version), Status: after.Status, Stale: after.Stale }).toEqual({
    Title: text.title,
    Summary: text.summary,
    Divergence: text.divergence,
    Origin: 'Edited',
    Version: 2,
    Status: 'Ready',
    Stale: false,
  });

  const newCalls = (await claudeCalls(key)).slice(calls);
  expect(newCalls.length, 'Claude calls for the regeneration').toBe(size.projectedCalls);
  expect(newCalls.filter((c) => !requestText(c.body).includes(text.summary)).length, "every new call carries A's new summary (A is the parent or a near ancestor)").toBe(0);
  expect(newCalls.filter((c) => requestText(c.body).includes(oldSummary)).length, "no new call carries A's old summary").toBe(0);
  const jobs = (await jobsOfTree(tree.id)).filter((j) => j.ParentNodeId === a.Id && Number(j.ParentVersion) === 2);
  expect(jobs.length, "one job for A's new children, made from version 2").toBe(1);
  expect(await invariantProblems(s.id)).toEqual([]);

  const dto = (await nodesFromApi(s.api, tree.id)).find((n) => n.id === a.Id)!;
  expect({ origin: dto.origin, version: dto.version, stale: dto.stale, title: dto.title }).toEqual({ origin: 'edited', version: 2, stale: false, title: text.title });
  expect((await nodesFromApi(s.api, tree.id)).filter((n) => typeof n.stale !== 'boolean').length, 'every node in GET /api/trees/{id} has a boolean stale').toBe(0);
});

test('an edit keeps pinned and custom nodes and every node on the way to them, and once the new generations are done marks them stale, removes everything else below, and fills each kept node back up to the breadth', async ({ browser }) => {
  test.setTimeout(150_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 3 }, 'keep');
  const seed = nodes.find((n) => n.depth === 0)!;
  const [x, y] = childrenOf(nodes, seed.Id);
  const [x1, x2] = childrenOf(nodes, x!.Id);
  const [y1] = childrenOf(nodes, y!.Id);
  const [x1a] = childrenOf(nodes, x1!.Id);
  const [y1a] = childrenOf(nodes, y1!.Id);
  // Kept below the seed: X1a (pinned), and X1 and X on its way; Y1 and Y1a (pinned), and Y; C (custom), under Y.
  await pinDirectly([x1a!.Id, y1!.Id, y1a!.Id]);
  expectStatus(await addChild(s.api, tree.id, y!.Id, { title: 'Custom event C', summary: 'A custom synthetic event.' }), 201, 'adding custom node C under Y');
  // X2 was edited earlier, but isn't pinned: an edit above it removes it.
  await query(`UPDATE nodes SET "Origin" = 'Edited', "Version" = 2 WHERE "Id" = $1`, [x2!.Id]);

  const before = await beforeRegeneration(tree.id, seed.Id);
  const c = (await nodesOfTree(tree.id)).find((n) => n.Title === 'Custom event C')!;
  expect([...before.plan.kept].sort(), 'kept').toEqual([x!.Id, x1!.Id, x1a!.Id, y!.Id, y1!.Id, y1a!.Id, c.Id].sort());
  expect(before.plan.removed.has(x2!.Id), 'the edited, unpinned X2 is removed').toBe(true);
  // Refills: X, X1, Y and Y1 each lack one generated child (C doesn't count toward Y's breadth). X's and Y's new
  // children are at depth 2 and get 2 children each. The seed keeps X and Y, so it gets no call; C has no
  // generated children to replace; X1a and Y1a are at the tree's depth.
  const size = { projectedNodes: 8, projectedCalls: 6, removedNodes: 8 };
  expect(sizeOf(before.plan), 'the reference model agrees with the numbers written here').toEqual(size);
  expect([...before.plan.refills.entries()].sort(), 'one new child each for X, X1, Y and Y1').toEqual([[x!.Id, 1], [x1!.Id, 1], [y!.Id, 1], [y1!.Id, 1]].sort());
  expect(sizeProblems(await regenerationSizeOf(s.api, tree.id, seed.Id), 200, size, 'the preview')).toEqual([]);

  // The first wave (4 calls, 1 child each) arrives before any answer; then 2 calls for 2 children each.
  await scriptMessages(key, Array.from({ length: 4 }, (_, i) => childrenAnswer(1, `keep.w1.${i}`, 1_500)), childrenAnswer(2, 'keep.w2'));
  const calls = (await claudeCalls(key)).length;
  const newSeed = 'An edited synthetic seed: the fixture town council votes against the bridge <edit.seed>.';
  expect(editAcceptedProblems(await editNode(s.api, tree.id, seed.Id, { version: 1, summary: newSeed }), size, 'editing the seed')).toEqual([]);
  await waitFor(() => claudeCalls(key), (c) => c.length >= calls + 4, 'the first wave of calls');
  expect(await apiShowsOldTreeProblems(s.api, tree.id, seed.Id, before), 'nothing is removed or marked stale while the regeneration is under way').toEqual([]);
  await settle([tree.id]);

  expect(await regenerationProblems(tree.id, seed.Id, before, 'edit')).toEqual([]);
  const after = await editNodesWithDepth(tree.id);
  const s0 = mustFind(after, seed.Id, 'seed');
  expect({ Summary: s0.Summary, Origin: s0.Origin, Version: Number(s0.Version) }, 'the seed stays custom, with the new text and the next version').toEqual({ Summary: newSeed, Origin: 'Custom', Version: 2 });
  expect(after.filter((n) => n.Stale).map((n) => n.Id).sort(), 'exactly the kept nodes are stale').toEqual([...before.plan.kept].sort());
  expect(childrenOf(after, y!.Id).filter((n) => n.Origin !== 'Custom').length, "Y has its breadth of generated children, besides C").toBe(2);
  const newCalls = (await claudeCalls(key)).slice(calls);
  expect(newCalls.length).toBe(size.projectedCalls);
  expect(newCalls.filter((r) => !requestText(r.body).includes('<edit.seed>')).length, 'every new call carries the new seed text').toBe(0);
  expect(await invariantProblems(s.id)).toEqual([]);

  const dto = await nodesFromApi(s.api, tree.id);
  expect(dto.filter((n) => n.stale).map((n) => n.id).sort(), 'GET /api/trees/{id} shows the same nodes as stale').toEqual([...before.plan.kept].sort());
});

test('editing the seed with nothing pinned regenerates the whole tree from the new seed text', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'whole');
  const seed = nodes.find((n) => n.depth === 0)!;
  const before = await beforeRegeneration(tree.id, seed.Id);
  const size = { projectedNodes: 6, projectedCalls: 3, removedNodes: 6 };
  expect(sizeOf(before.plan)).toEqual(size);

  await scriptMessages(key, numberedAnswers(3, 2, 0, (i) => `whole2.c${i}`));
  const calls = (await claudeCalls(key)).length;
  const newSeed = 'A rewritten synthetic seed <edit.whole>.';
  expect(editAcceptedProblems(await editNode(s.api, tree.id, seed.Id, { version: 1, summary: newSeed }), size, 'editing the seed')).toEqual([]);
  await settle([tree.id]);
  expect(await regenerationProblems(tree.id, seed.Id, before, 'edit')).toEqual([]);
  const after = await editNodesWithDepth(tree.id);
  expect(after.filter((n) => nodes.some((o) => o.Id === n.Id && o.depth > 0)).length, 'no node of the old tree is left').toBe(0);
  expect(after.length, 'the seed and a whole new tree').toBe(7);
  expect((await claudeCalls(key)).slice(calls).filter((r) => !requestText(r.body).includes('<edit.whole>')).length, 'every new call carries the new seed text').toBe(0);
});

test('in lazy mode an edit regenerates one level of children, and editing a node that was never expanded generates nothing', async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 3, generationMode: 'lazy' }, 'lazy');
  const a = nodes.find((n) => n.depth === 1)!;
  const before = await beforeRegeneration(tree.id, a.Id);
  const size = { projectedNodes: 2, projectedCalls: 1, removedNodes: 2 };
  expect(sizeOf(before.plan)).toEqual(size);

  await scriptMessages(key, [childrenAnswer(2, 'lazy2')]);
  const calls = (await claudeCalls(key)).length;
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a.Id, { version: 1, ...edited('lazy.A') }), size, 'editing a level-1 node in a lazy tree')).toEqual([]);
  await settle([tree.id]);
  expect(await regenerationProblems(tree.id, a.Id, before, 'edit')).toEqual([]);
  expect((await claudeCalls(key)).length - calls, 'one call').toBe(1);

  // A level-2 node that was never expanded: nothing below it, so nothing to regenerate.
  const leaf = (await editNodesWithDepth(tree.id)).find((n) => n.depth === 2 && n.ParentId !== a.Id)!;
  expect(sizeProblems(await regenerationSizeOf(s.api, tree.id, leaf.Id), 200, NOTHING, 'the preview for an unexpanded node')).toEqual([]);
  const res = await editNode(s.api, tree.id, leaf.Id, { version: 1, title: 'Edited, never expanded' });
  expect(editAcceptedProblems(res, NOTHING, 'editing an unexpanded node')).toEqual([]);
  await sleep(1_500);
  await settle([tree.id]);
  expect((await claudeCalls(key)).length - calls, 'no call for it').toBe(1);
  const after = mustFind(await editNodesWithDepth(tree.id), leaf.Id);
  expect({ Title: after.Title, Origin: after.Origin, Version: Number(after.Version), Status: after.Status }).toEqual({ Title: 'Edited, never expanded', Origin: 'Edited', Version: 2, Status: 'Ready' });
  expect(childrenOf(await editNodesWithDepth(tree.id), leaf.Id).length, 'it still has no children, and can be expanded as before').toBe(0);
});

test('editing a leaf at the tree’s depth, or a custom node with no generated children, saves the text and generates nothing', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'leaf');
  const seed = nodes.find((n) => n.depth === 0)!;
  const leaf = nodes.find((n) => n.depth === 2)!;
  const custom = await addChild(s.api, tree.id, seed.Id, { title: 'A custom branch' });
  expectStatus(custom, 201, 'adding a custom child of the seed');
  const customId = (custom.json as { id: string }).id;
  const calls = (await claudeCalls(key)).length;
  const snapshot = await nodeContentSnapshot(tree.id);

  expect(editAcceptedProblems(await editNode(s.api, tree.id, leaf.Id, { version: 1, ...edited('leaf') }), NOTHING, 'editing a leaf')).toEqual([]);
  const customRes = await editNode(s.api, tree.id, customId, { version: 1, title: 'A custom branch, renamed', timeLabel: 'Year 9', timeOffset: 9 });
  expect(editAcceptedProblems(customRes, NOTHING, 'editing a custom node')).toEqual([]);
  expect((customRes.json as { node: EditNodeDto }).node.origin, 'a custom node stays custom when edited').toBe('custom');
  await sleep(1_500);
  await settle([tree.id]);
  expect((await claudeCalls(key)).length, 'no Claude call').toBe(calls);
  const after = await editNodesWithDepth(tree.id);
  expect(after.length, 'no node added or removed').toBe(snapshot.split('\n').length);
  const c = mustFind(after, customId);
  expect({ Title: c.Title, TimeLabel: c.TimeLabel, TimeOffset: Number(c.TimeOffset), Origin: c.Origin, Version: Number(c.Version) }).toEqual({
    Title: 'A custom branch, renamed',
    TimeLabel: 'Year 9',
    TimeOffset: 9,
    Origin: 'Custom',
    Version: 2,
  });
  expect(mustFind(after, leaf.Id).Origin).toBe('Edited');
  expect(after.filter((n) => n.Stale).length, 'nothing is stale').toBe(0);
});

// --------------------------------------------------------------- refusals

test('an edit made from an old version is refused with 409 and changes nothing; so is any edit without a version', async ({ browser }) => {
  test.setTimeout(90_000);
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 2 }, 'ver');
  const a = nodes.find((n) => n.depth === 1)!;
  const calls = (await claudeCalls(key)).length;
  const account = await accountSnapshot(s.id);
  for (const [body, status, what] of [
    [{ version: 2, title: 'From the future' }, 409, 'a version that is not the current one'],
    [{ title: 'No version' }, 400, 'no version'],
    [{ version: '1', title: 'A string version' }, 400, 'a version that is a string'],
    [{ version: 1.5, title: 'A fractional version' }, 400, 'a version that is not a whole number'],
  ] as [unknown, number, string][]) {
    expectStatus(await editNode(s.api, tree.id, a.Id, body), status, `an edit with ${what}`);
  }
  await sleep(1_500);
  expect(await accountSnapshot(s.id), 'refused edits change nothing').toBe(account);
  expect((await claudeCalls(key)).length, 'and make no Claude call').toBe(calls);

  // After an accepted edit, the old version is refused.
  await scriptMessages(key, [], childrenAnswer(2, 'ver2'));
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a.Id, { version: 1, title: 'First edit' }), { projectedNodes: 2, projectedCalls: 1, removedNodes: 2 }, 'the first edit')).toEqual([]);
  await settle([tree.id]);
  const between = await accountSnapshot(s.id);
  const conflict = await editNode(s.api, tree.id, a.Id, { version: 1, title: 'Second edit, from the old version' });
  expectStatus(conflict, 409, 'an edit from the version before the first edit');
  await sleep(1_000);
  expect(await accountSnapshot(s.id), 'the conflict changes nothing').toBe(between);
  expect(mustFind(await editNodesWithDepth(tree.id), a.Id).Title).toBe('First edit');
});

test('edits with invalid fields, or no field to change, are refused with 400 and change nothing', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 1 }, 'val');
  const a = nodes.find((n) => n.depth === 1)!;
  const account = await accountSnapshot(s.id);
  const over = (n: number) => 'x'.repeat(n + 1);
  for (const [body, what] of [
    [{ version: 1 }, 'no field to change'],
    [{ version: 1, title: '' }, 'an empty title'],
    [{ version: 1, title: '   ' }, 'a blank title'],
    [{ version: 1, title: over(FIELD_LIMITS.title) }, `a ${FIELD_LIMITS.title + 1}-character title`],
    [{ version: 1, summary: over(FIELD_LIMITS.summary) }, `a ${FIELD_LIMITS.summary + 1}-character summary`],
    [{ version: 1, timeLabel: over(FIELD_LIMITS.timeLabel) }, `a ${FIELD_LIMITS.timeLabel + 1}-character time label`],
    [{ version: 1, divergence: over(FIELD_LIMITS.divergence) }, `a ${FIELD_LIMITS.divergence + 1}-character divergence`],
    [{ version: 1, timeOffset: 'soon' }, 'a time offset that is not a number'],
    [{ version: 1, title: 42 }, 'a title that is not a string'],
  ] as [unknown, string][]) {
    expectStatus(await editNode(s.api, tree.id, a.Id, body), 400, `an edit with ${what}`);
  }
  expect(await accountSnapshot(s.id), 'refused edits change nothing').toBe(account);

  // At the limits exactly, the edit is accepted.
  const max = (n: number) => 'y'.repeat(n);
  const res = await editNode(s.api, tree.id, a.Id, {
    version: 1,
    title: max(FIELD_LIMITS.title),
    summary: max(FIELD_LIMITS.summary),
    timeLabel: max(FIELD_LIMITS.timeLabel),
    divergence: max(FIELD_LIMITS.divergence),
    timeOffset: -3.5,
  });
  expect(editAcceptedProblems(res, NOTHING, 'an edit with every field at its limit')).toEqual([]);
});

test('an edit ignores fields the server owns: origin, status, pinned, stale, parent, order and depth', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 1 }, 'owned');
  const [a, b] = nodes.filter((n) => n.depth === 1);
  const res = await editNode(s.api, tree.id, a!.Id, {
    version: 1,
    title: 'Edited, with forged fields',
    origin: 'custom',
    status: 'error',
    pinned: true,
    stale: true,
    parentId: b!.Id,
    sortOrder: 99,
    depth: 4,
    id: b!.Id,
  });
  expect(editAcceptedProblems(res, NOTHING, 'an edit with forged fields')).toEqual([]);
  await settle([tree.id]);
  const after = mustFind(await editNodesWithDepth(tree.id), a!.Id);
  expect({ Title: after.Title, Origin: after.Origin, Status: after.Status, Pinned: after.Pinned, Stale: after.Stale, ParentId: after.ParentId, SortOrder: Number(after.SortOrder), depth: after.depth, Version: Number(after.Version) }).toEqual({
    Title: 'Edited, with forged fields',
    Origin: 'Edited',
    Status: 'Ready',
    Pinned: false,
    Stale: false,
    ParentId: a!.ParentId,
    SortOrder: Number(a!.SortOrder),
    depth: 1,
    Version: 2,
  });
  expect(mustFind(await editNodesWithDepth(tree.id), b!.Id).Title, 'the other node is untouched').toBe(b!.Title);
});

test('without a key an edit is refused like any other creation, and changes nothing', async ({ browser }) => {
  const { s, key } = await userWithKey(browser);
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 1 }, 'nokey');
  const a = nodes.find((n) => n.depth === 1)!;
  expectStatus(await s.api.deleteKey(s.id), 204, 'deleting the key');
  const account = await accountSnapshot(s.id);
  expectStatus(await editNode(s.api, tree.id, a.Id, { version: 1, title: 'No key' }), PROPOSED.notActivatedStatus, 'an edit without a key');
  expect(await accountSnapshot(s.id)).toBe(account);
});

// ------------------------------------------------------------------ quota

test('an edit whose regeneration would go over the node cap is refused with both numbers and changes nothing; the nodes it would remove do not count as room, since they stay until it is done', async ({ browser }) => {
  test.setTimeout(90_000);
  const { s, key } = await userWithKey(browser);
  // Seed, A1, A2; then A2 is deleted, so editing the seed removes A1 and asks for 2 new children.
  const { tree, nodes } = await generatedTree(s, key, { breadth: 2, depth: 1 }, 'cap');
  const seed = nodes.find((n) => n.depth === 0)!;
  const [, a2] = nodes.filter((n) => n.depth === 1);
  expectStatus(await deleteNode(s.api, tree.id, a2!.Id), 204, 'deleting A2');
  const filler = await seedFillerTree(s.id, NODE_CAP - 1 - (await nodeCountOf(s.id)));
  expect(await nodeCountOf(s.id)).toBe(NODE_CAP - 1);

  // remaining = 5,000 − 4,999 = 1, requested 2. A1 stays until the new children exist, so it isn't room.
  const before = await beforeRegeneration(tree.id, seed.Id);
  expect(sizeOf(before.plan)).toEqual({ projectedNodes: 2, projectedCalls: 1, removedNodes: 1 });
  const account = await accountSnapshot(s.id);
  const calls = (await claudeCalls(key)).length;
  const refused = await editNode(s.api, tree.id, seed.Id, { version: 1, summary: 'Over the cap <cap.refused>' });
  expect(capRefusalProblems(refused, 2, 1), 'the refusal names 2 requested and 1 remaining').toEqual([]);
  await sleep(1_500);
  expect(await accountSnapshot(s.id), 'a refused edit saves nothing, removes nothing and starts nothing').toBe(account);
  expect((await claudeCalls(key)).length).toBe(calls);

  // Free one node: now it fits exactly. The account reaches the cap while both branches exist, and ends one below it.
  const [leaf] = await query<{ Id: string }>(`SELECT "Id" FROM nodes WHERE "TreeId" = $1 AND "ParentId" = $2 LIMIT 1`, [filler.treeId, filler.seedId]);
  await removeLeavesDirectly(s.id, [leaf!.Id]);
  await scriptMessages(key, [childrenAnswer(2, 'cap.ok')]);
  const after = await beforeRegeneration(tree.id, seed.Id);
  expect(editAcceptedProblems(await editNode(s.api, tree.id, seed.Id, { version: 1, summary: 'Just fits <cap.ok>' }), sizeOf(after.plan), 'the same edit with room for it')).toEqual([]);
  await settle([tree.id]);
  expect(await regenerationProblems(tree.id, seed.Id, after, 'edit')).toEqual([]);
  expect(await nodeCountOf(s.id), 'A1 is gone and two new children are there: one below the cap').toBe(NODE_CAP - 1);
  expect(await invariantProblems(s.id)).toEqual([]);
});

// ------------------------------------------------------ during generation

test("an edit while the node's children are being generated cancels that job, discards its late answer, and generates them again from the new text", async ({ browser }) => {
  test.setTimeout(120_000);
  const { s, key } = await userWithKey(browser);
  // The seed's call answers at once; the two level-1 calls take 4 s; any later call answers at once.
  await scriptMessages(key, [childrenAnswer(2, 'mid.seed'), childrenAnswer(2, 'mid.old', 4_000), childrenAnswer(2, 'mid.old', 4_000)], childrenAnswer(2, 'mid.new'));
  const tree = await mustCreateTree(s.api, { breadth: 2, depth: 2 });
  expectStatus(await startGeneration(s.api, tree.id), 202, 'starting generation');
  await waitFor(() => claudeCalls(key), (c) => c.length >= 3, 'both level-1 calls in flight');

  const rows = await editNodesWithDepth(tree.id);
  const a = rows.find((n) => n.depth === 1)!;
  const b = rows.find((n) => n.depth === 1 && n.Id !== a.Id)!;
  expect(a.Status, "A's children are being generated").toBe('Generating');
  const before = await beforeRegeneration(tree.id, a.Id);
  const size = { projectedNodes: 2, projectedCalls: 1, removedNodes: 0 };
  expect(sizeOf(before.plan)).toEqual(size);
  const text = edited('mid.A');
  expect(editAcceptedProblems(await editNode(s.api, tree.id, a.Id, { version: 1, ...text }), size, 'editing A mid-generation')).toEqual([]);
  const old = (await jobsOfTree(tree.id)).filter((j) => j.ParentNodeId === a.Id && Number(j.ParentVersion) === 1);
  expect(old.map((j) => j.Status), "A's old job is cancelled when the 202 returns").toEqual(['Cancelled']);

  await sleep(5_000); // the old call answers, and its answer is discarded
  await settle([tree.id]);
  const after = await editNodesWithDepth(tree.id);
  const aKids = childrenOf(after, a.Id);
  expect(aKids.map((n) => n.Title.includes('[mid.new.')), "A's children come from the new call only").toEqual([true, true]);
  expect(childrenOf(after, b.Id).every((n) => n.Title.includes('[mid.old.')), "B's children are B's own answer").toBe(true);
  expect((await claudeCalls(key)).length, 'seed, two level-1 calls, and one for A again').toBe(4);
  const newCall = (await claudeCalls(key))[3]!;
  expect(requestText(newCall.body).includes(text.summary), "the new call carries A's new text").toBe(true);
  expect(after.length, 'the seed and six generated nodes').toBe(7);
  expect(await invariantProblems(s.id)).toEqual([]);
});

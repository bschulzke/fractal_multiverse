// Property test for editing and regeneration (docs/verification.md, section
// 6, invariants 1, 2 and 5; SPEC.md, "Editing and regeneration"): random
// sequences of edits (from the current version or an old one), rerolls,
// pins, unpins, Keep, deletes, custom children, expands, and attempts on
// another user's trees, by two users, all over HTTP. After every step it
// waits for generation to settle, then checks from the database:
//   - every call got the status the state calls for
//   - an accepted edit or reroll reported the size the reference model
//     predicts, and the tree afterwards matches it: what was removed, kept
//     (unchanged, stale after an edit) and regenerated, and nothing else touched
//   - a refused call changed nothing
//   - node limit and NodeCount; tree consistency; no parent with more
//     generated children than the breadth; no node or job left in progress
//   - another user's trees are untouched
//
// Every tree has breadth 1, so every call asks for one child and the fake can
// answer all of them the same way.
import fc from 'fast-check';
import { describe, type ApiResult } from './support/api.ts';
import { accountSnapshot } from './support/db.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  beforeRegeneration,
  editNode,
  editNodesWithDepth,
  generatedTree,
  keepNode,
  pinNode,
  regenerationProblems,
  rerollNode,
  sizeOf,
  sizeProblems,
  unpinNode,
  type EditNodeRow,
} from './support/editing.ts';
import { acceptedProblems, childrenAnswer, expandNode, invalidNodeProblems, jobsOfUser, settle, userWithKey } from './support/generation.ts';
import type { Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import { addChild, deleteNode, invariantProblems, Pacer, treesOf, type TreeRow } from './support/trees.ts';

type Kind = 'edit' | 'staleEdit' | 'reroll' | 'pin' | 'unpin' | 'keep' | 'deleteNode' | 'addCustom' | 'expand' | 'foreign';
const kinds: Kind[] = ['edit', 'edit', 'edit', 'staleEdit', 'reroll', 'reroll', 'pin', 'pin', 'unpin', 'keep', 'keep', 'deleteNode', 'addCustom', 'expand', 'foreign'];

interface Command {
  user: number;
  kind: Kind;
  a: number;
  b: number;
}

const USERS = 2;
const command = fc.record({ user: fc.nat({ max: USERS - 1 }), kind: fc.constantFrom(...kinds), a: fc.nat({ max: 10_000 }), b: fc.nat({ max: 10_000 }) });

interface Actor {
  s: Session;
  key: string;
  pacer: Pacer;
}

const pick = <T,>(items: T[], i: number): T | undefined => (items.length ? items[i % items.length] : undefined);

test('random sequences of edits, rerolls, pins, Keep and node operations by two users match the reference model and keep every invariant after every step', async ({ browser }) => {
  test.setTimeout(900_000);
  const actors: Actor[] = [];
  for (let u = 0; u < USERS; u++) {
    const { s, key } = await userWithKey(browser);
    const actor = { s, key, pacer: new Pacer() };
    actors.push(actor);
    await generatedTree(s, key, { breadth: 1, depth: 4 }, `u${u}.full`);
    await generatedTree(s, key, { breadth: 1, depth: 4, generationMode: 'lazy' }, `u${u}.lazy`);
  }

  const call = async (actor: Actor, f: () => Promise<ApiResult>) => {
    await actor.pacer.wait();
    return f();
  };

  let step = 0;
  async function run(cmd: Command): Promise<string[]> {
    step++;
    const actor = actors[cmd.user]!;
    const { s } = actor;
    await scriptMessages(actor.key, [], childrenAnswer(1, `p${cmd.user}.s${step}`));
    const trees = await treesOf(s.id);
    const tree: TreeRow = pick(trees, cmd.a)!;
    const nodes: EditNodeRow[] = await editNodesWithDepth(tree.Id);
    const node = pick(nodes, cmd.b)!;
    const isSeed = node.ParentId === null;
    const generatedKids = nodes.filter((n) => n.ParentId === node.Id && n.Origin !== 'Custom');
    const what = `step ${step}: user ${cmd.user} ${cmd.kind} on a depth-${node.depth} ${node.Origin.toLowerCase()} node (${node.Status}${node.Pinned ? ', pinned' : ''}${node.Stale ? ', stale' : ''}) in a ${tree.GenerationMode.toLowerCase()} tree`;
    const problems: string[] = [];
    const expectOneOf = (res: ApiResult, ok: number[], label = what) => {
      if (!ok.includes(res.status)) problems.push(`${label}: expected ${ok.join(' or ')}, got ${describe(res)}`);
    };
    let unchanged: string | undefined;
    let regeneration: { before: Awaited<ReturnType<typeof beforeRegeneration>>; rootId: string; kind: 'edit' | 'reroll' } | undefined;

    switch (cmd.kind) {
      case 'edit': {
        const before = await beforeRegeneration(tree.Id, node.Id);
        const res = await call(actor, () => editNode(s.api, tree.Id, node.Id, { version: Number(node.Version), title: `Edited at step ${step}` }));
        problems.push(...sizeProblems(res, 202, sizeOf(before.plan), what));
        if (res.status === 202) regeneration = { before, rootId: node.Id, kind: 'edit' };
        break;
      }
      case 'staleEdit': {
        if (Number(node.Version) < 2) break;
        unchanged = await accountSnapshot(s.id);
        expectOneOf(await call(actor, () => editNode(s.api, tree.Id, node.Id, { version: Number(node.Version) - 1, title: `Stale edit at step ${step}` })), [409]);
        break;
      }
      case 'reroll': {
        const before = await beforeRegeneration(tree.Id, node.Id);
        const snapshot = await accountSnapshot(s.id);
        const res = await call(actor, () => rerollNode(s.api, tree.Id, node.Id));
        if (node.depth >= Number(tree.Depth)) expectOneOf(res, [400], `${what} at the tree's depth`);
        else if (node.Status !== 'Ready' || generatedKids.length === 0) expectOneOf(res, [409], `${what} with nothing generated to replace`);
        else problems.push(...sizeProblems(res, 202, sizeOf(before.plan), what));
        if (res.status === 202) regeneration = { before, rootId: node.Id, kind: 'reroll' };
        else unchanged = snapshot;
        break;
      }
      case 'pin':
      case 'unpin': {
        const snapshot = await accountSnapshot(s.id);
        const res = await call(actor, () => (cmd.kind === 'pin' ? pinNode : unpinNode)(s.api, tree.Id, node.Id));
        if (isSeed || node.Origin === 'Custom') {
          expectOneOf(res, [400], `${what}: the seed and custom nodes have no pin`);
          unchanged = snapshot;
        } else {
          expectOneOf(res, [200]);
          const pinned = (await editNodesWithDepth(tree.Id)).find((n) => n.Id === node.Id)?.Pinned;
          if (pinned !== (cmd.kind === 'pin')) problems.push(`${what}: Pinned is ${pinned}`);
        }
        break;
      }
      case 'keep': {
        const snapshot = await accountSnapshot(s.id);
        const res = await call(actor, () => keepNode(s.api, tree.Id, node.Id));
        if (!node.Stale) {
          expectOneOf(res, [409], `${what}: Keep on a node that isn't stale`);
          unchanged = snapshot;
        } else {
          expectOneOf(res, [200]);
          if ((await editNodesWithDepth(tree.Id)).find((n) => n.Id === node.Id)?.Stale !== false) problems.push(`${what}: still stale after Keep`);
        }
        break;
      }
      case 'deleteNode': {
        if (isSeed) break;
        expectOneOf(await call(actor, () => deleteNode(s.api, tree.Id, node.Id)), [204]);
        break;
      }
      case 'addCustom': {
        const res = await call(actor, () => addChild(s.api, tree.Id, node.Id, { title: `Custom at step ${step}` }));
        expectOneOf(res, [node.depth >= Number(tree.Depth) ? 400 : 201]);
        break;
      }
      case 'expand': {
        const snapshot = await accountSnapshot(s.id);
        const res = await call(actor, () => expandNode(s.api, tree.Id, node.Id));
        if (tree.GenerationMode === 'Full') expectOneOf(res, [409], `${what} in a full tree`);
        else if (node.depth >= Number(tree.Depth)) expectOneOf(res, [400], `${what} at the tree's depth`);
        else if (generatedKids.length > 0 || node.Status !== 'Ready') expectOneOf(res, [409], `${what} on a node with generated children or not ready`);
        else problems.push(...acceptedProblems(res, { projectedNodes: 1, projectedCalls: 1 }, what));
        if (res.status !== 202) unchanged = snapshot;
        break;
      }
      case 'foreign': {
        const victimIndex = (cmd.user + 1) % USERS;
        const victim = actors[victimIndex]!;
        const vt = pick(await treesOf(victim.s.id), cmd.b)!;
        const vn = pick(await editNodesWithDepth(vt.Id), cmd.a)!;
        const before = await accountSnapshot(victim.s.id);
        const attempts: [string, () => Promise<ApiResult>][] = [
          ['edit', () => editNode(s.api, vt.Id, vn.Id, { version: Number(vn.Version), title: 'Not yours' })],
          ['preview', () => s.api.call('GET', `/api/trees/${vt.Id}/nodes/${vn.Id}/regeneration`)],
          ['reroll', () => rerollNode(s.api, vt.Id, vn.Id)],
          ['pin', () => pinNode(s.api, vt.Id, vn.Id)],
          ['unpin', () => unpinNode(s.api, vt.Id, vn.Id)],
          ['keep', () => keepNode(s.api, vt.Id, vn.Id)],
          ['edit their node through an own tree', () => editNode(s.api, tree.Id, vn.Id, { version: Number(vn.Version), title: 'Not yours' })],
          ['reroll their node through an own tree', () => rerollNode(s.api, tree.Id, vn.Id)],
        ];
        const [label, f] = attempts[cmd.b % attempts.length]!;
        const res = await call(actor, f);
        expectOneOf(res, [404], `${what}: ${label} on user ${victimIndex}'s tree`);
        for (const marker of [victim.s.id, victim.s.email]) if (res.text.includes(marker)) problems.push(`${what}: the response shows user ${victimIndex}'s data`);
        await settle([vt.Id]);
        if ((await accountSnapshot(victim.s.id)) !== before) problems.push(`${what}: ${label} changed user ${victimIndex}'s rows`);
        break;
      }
    }

    for (const a of actors) {
      try {
        await settle((await treesOf(a.s.id)).map((t) => t.Id), 60_000);
      } catch (e) {
        problems.push(`after ${what}: user ${actors.indexOf(a)}: ${(e as Error).message}`);
      }
    }
    if (unchanged !== undefined && (await accountSnapshot(s.id)) !== unchanged) problems.push(`${what}: a refused call changed the account's rows`);
    if (regeneration) problems.push(...(await regenerationProblems(tree.Id, regeneration.rootId, regeneration.before, regeneration.kind)).map((p) => `${what}: ${p}`));
    for (const [i, a] of actors.entries()) {
      problems.push(...(await invariantProblems(a.s.id)).map((p) => `after ${what}: user ${i}: ${p}`));
      for (const t of await treesOf(a.s.id)) {
        const rows = await editNodesWithDepth(t.Id);
        problems.push(...invalidNodeProblems(rows).map((p) => `after ${what}: user ${i}: ${p}`));
        const perParent = new Map<string, number>();
        for (const n of rows) if (n.Origin !== 'Custom' && n.ParentId) perParent.set(n.ParentId, (perParent.get(n.ParentId) ?? 0) + 1);
        for (const [parent, c] of perParent) if (c > Number(t.Breadth)) problems.push(`after ${what}: user ${i}: node ${parent} has ${c} generated children, more than the breadth ${t.Breadth}`);
        for (const n of rows) if (n.Status === 'Pending' || n.Status === 'Generating') problems.push(`after ${what}: user ${i}: a node is left ${n.Status}`);
      }
      const active = (await jobsOfUser(a.s.id)).filter((j) => j.Status === 'Queued' || j.Status === 'Running');
      if (active.length) problems.push(`after ${what}: user ${i}: ${active.length} job(s) left in progress`);
    }
    return problems;
  }

  const result = await fc.check(
    fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 10 }), async (cmds) => {
      for (const cmd of cmds) {
        const problems = await run(cmd);
        if (problems.length) throw new Error(problems.join('\n'));
      }
    }),
    { numRuns: 8, endOnFailure: true },
  );
  const reason = result.errorInstance instanceof Error ? result.errorInstance.message : String(result.errorInstance);
  expect(result.failed, result.failed ? `run seed ${result.seed}, after ${result.numRuns} runs:\n${reason}` : '').toBe(false);
});

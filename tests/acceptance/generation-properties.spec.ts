// Property test for generation (docs/verification.md, section 6, invariants
// 1, 2, 4 and 5; ASVS v5.0.0-2.3.2, 2.3.3, 8.4.1): random sequences of
// creating trees, starting generation (fresh, repeated with the same
// idempotency key, or failing), expanding, retrying, adding custom nodes,
// deleting nodes, and attempts on another user's trees, across several users,
// all over HTTP. After every step it waits for generation to settle, then
// checks from the database:
//   1. node limit: no user over the cap; NodeCount equals the node rows
//   2. tree consistency: one seed, parents in the same tree, depth within the
//      setting, no orphans or cycles, and no parent with more generated
//      children than the tree's breadth
//   4. no partial commits: a failed generation leaves the tree's nodes as they were
//   5. idempotency: repeating a start with the same key creates no rows
// plus: every call got the status the state calls for; no node or job is left
// in progress; nothing invalid is stored; another user's trees are untouched.
//
// Each user's trees share one breadth (1, 2 or 3), so the fake can answer all
// of that user's calls with the same number of children. One user starts 30
// nodes short of the cap, so starts and expands cross it.
import fc from 'fast-check';
import { describe, type ApiResult } from './support/api.ts';
import { accountSnapshot } from './support/db.ts';
import { scriptMessages } from './support/fake-anthropic.ts';
import {
  acceptedProblems,
  childrenAnswer,
  expandNode,
  fullSize,
  invalidNodeProblems,
  jobsOfUser,
  lazySize,
  nodeContentSnapshot,
  nodesWithDepth,
  retryNode,
  settle,
  startGeneration,
  userWithKey,
  type GenNodeRow,
  type Projection,
} from './support/generation.ts';
import { randomUUID } from './support/ids.ts';
import type { Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import { addChild, capRefusalProblems, createTree, deleteNode, invariantProblems, NODE_CAP, nodeCountOf, Pacer, seedFillerTree, treeSettings, treesOf, type TreeRow } from './support/trees.ts';

const BREADTHS = [1, 2, 3];
const NEAR_CAP = NODE_CAP - 30;

type Kind = 'createTree' | 'generate' | 'repeat' | 'failGenerate' | 'expand' | 'retry' | 'addCustom' | 'deleteNode' | 'foreign';
const kinds: Kind[] = ['createTree', 'createTree', 'generate', 'generate', 'repeat', 'failGenerate', 'expand', 'expand', 'retry', 'addCustom', 'deleteNode', 'foreign'];

interface Command {
  user: number;
  kind: Kind;
  a: number;
  b: number;
}

const command = fc.record({ user: fc.nat({ max: BREADTHS.length - 1 }), kind: fc.constantFrom(...kinds), a: fc.nat({ max: 10_000 }), b: fc.nat({ max: 10_000 }) });

interface Actor {
  s: Session;
  key: string;
  breadth: number;
  pacer: Pacer;
  /** The last accepted start per tree: its idempotency key and response body. */
  starts: Map<string, { idem: string; body: unknown }>;
}

const pick = <T,>(items: T[], i: number): T | undefined => (items.length ? items[i % items.length] : undefined);
const isFiller = (t: TreeRow) => t.Title === 'Filler tree';

test('random sequences of generation, expansion, retries and node operations by several users keep every invariant after every step', async ({ browser }) => {
  test.setTimeout(900_000);
  const actors: Actor[] = [];
  for (const breadth of BREADTHS) {
    const { s, key } = await userWithKey(browser);
    actors.push({ s, key, breadth, pacer: new Pacer(), starts: new Map() });
  }
  await seedFillerTree(actors[2]!.s.id, NEAR_CAP);

  const call = async (actor: Actor, f: () => Promise<ApiResult>) => {
    await actor.pacer.wait();
    return f();
  };

  let step = 0;
  async function run(cmd: Command): Promise<string[]> {
    step++;
    const actor = actors[cmd.user]!;
    const { s, breadth: b } = actor;
    // Every step starts from a clean script: valid answers of this user's breadth.
    await scriptMessages(actor.key, [], childrenAnswer(b, `p${cmd.user}`));
    const trees = (await treesOf(s.id)).filter((t) => !isFiller(t));
    const count = await nodeCountOf(s.id);
    const remaining = NODE_CAP - count;
    const problems: string[] = [];
    const expectOneOf = (res: ApiResult, ok: number[], what: string) => {
      if (!ok.includes(res.status)) problems.push(`${what}: expected ${ok.join(' or ')}, got ${describe(res)}`);
    };
    /** 202 with the projection, or a cap refusal with both numbers when it doesn't fit. */
    const expectStartOrCap = (res: ApiResult, p: Projection, what: string) => {
      if (p.projectedNodes > remaining) problems.push(...capRefusalProblems(res, p.projectedNodes, remaining).map((x) => `${what} over the quota: ${x}`));
      else problems.push(...acceptedProblems(res, p, what));
    };
    const tree = pick(trees, cmd.a);
    let nodes: GenNodeRow[] = tree ? await nodesWithDepth(tree.Id) : [];
    let kind = cmd.kind;
    if (!tree && kind !== 'foreign') kind = 'createTree';
    const what = `step ${step}: user ${cmd.user} ${kind}`;
    const generated = nodes.filter((n) => n.Origin === 'Generated');
    const customs = nodes.filter((n) => n.Origin === 'Custom' && n.ParentId !== null);
    const projectionOf = (t: TreeRow) => (t.GenerationMode === 'Lazy' ? lazySize(b, t.Depth) : fullSize(b, t.Depth));
    let mustBeUnchanged: { snapshot: string; label: string } | undefined;
    let treeNodesUnchanged: { treeId: string; snapshot: string } | undefined;

    switch (kind) {
      case 'createTree': {
        const res = await call(actor, () => createTree(s.api, treeSettings({ breadth: b, depth: 1 + (cmd.b % 3), generationMode: cmd.a % 2 ? 'lazy' : 'full' })));
        if (remaining >= 1) expectOneOf(res, [201], what);
        else problems.push(...capRefusalProblems(res, 1, remaining).map((p) => `${what} at the cap: ${p}`));
        break;
      }
      case 'generate':
      case 'failGenerate': {
        if (generated.length === 0 && customs.length > 0) break; // how custom nodes are generated under is out of this feature's scope
        if (kind === 'failGenerate') await scriptMessages(actor.key, ['children-missing-field', 'children-missing-field'], childrenAnswer(b, `p${cmd.user}`));
        const before = await nodeContentSnapshot(tree!.Id);
        const idem = randomUUID();
        const res = await call(actor, () => startGeneration(s.api, tree!.Id, { idempotencyKey: idem }));
        if (generated.length > 0) expectOneOf(res, [409], `${what} on a tree that already has generated nodes`);
        else expectStartOrCap(res, projectionOf(tree!), what);
        if (res.status === 202) actor.starts.set(tree!.Id, { idem, body: res.json });
        if (res.status !== 202 || kind === 'failGenerate') treeNodesUnchanged = { treeId: tree!.Id, snapshot: before };
        break;
      }
      case 'repeat': {
        const last = actor.starts.get(tree!.Id);
        if (!last) break;
        await settle(trees.map((t) => t.Id));
        mustBeUnchanged = { snapshot: await accountSnapshot(s.id), label: 'repeating a start with the same idempotency key' };
        const res = await call(actor, () => startGeneration(s.api, tree!.Id, { idempotencyKey: last.idem }));
        expectOneOf(res, [202], what);
        if (res.status === 202 && JSON.stringify(res.json) !== JSON.stringify(last.body)) problems.push(`${what}: returned ${JSON.stringify(res.json)}, not the original ${JSON.stringify(last.body)}`);
        break;
      }
      case 'expand': {
        const node = pick(nodes, cmd.b)!;
        const hasGenerated = nodes.some((n) => n.ParentId === node.Id && n.Origin === 'Generated');
        const before = await accountSnapshot(s.id);
        const res = await call(actor, () => expandNode(s.api, tree!.Id, node.Id));
        if (tree!.GenerationMode === 'Full') expectOneOf(res, [409], `${what} in a full tree`);
        else if (node.depth >= tree!.Depth) expectOneOf(res, [400], `${what} at the tree's depth`);
        else if (hasGenerated || node.Status !== 'Ready') expectOneOf(res, [409], `${what} on a node that has generated children or isn't ready`);
        else expectStartOrCap(res, { projectedNodes: b, projectedCalls: 1 }, what);
        if (res.status !== 202) mustBeUnchanged = { snapshot: before, label: 'a refused expand' };
        break;
      }
      case 'retry': {
        const failed = nodes.filter((n) => n.Status === 'Error');
        const node = cmd.b % 3 === 0 || failed.length === 0 ? pick(nodes, cmd.b)! : pick(failed, cmd.b)!;
        const before = await accountSnapshot(s.id);
        const res = await call(actor, () => retryNode(s.api, tree!.Id, node.Id));
        if (node.Status !== 'Error') expectOneOf(res, [409], `${what} on a node that isn't in error`);
        else {
          const p = tree!.GenerationMode === 'Full' ? fullSize(b, tree!.Depth - node.depth) : node.depth === 0 ? lazySize(b, tree!.Depth) : { projectedNodes: b, projectedCalls: 1 };
          expectStartOrCap(res, p, what);
        }
        if (res.status !== 202) mustBeUnchanged = { snapshot: before, label: 'a refused retry' };
        break;
      }
      case 'addCustom': {
        // Only in lazy trees whose first step is done: there, a custom node gets children only when expanded.
        if (tree!.GenerationMode !== 'Lazy' || generated.length === 0) break;
        const parent = pick(nodes, cmd.b)!;
        const res = await call(actor, () => addChild(s.api, tree!.Id, parent.Id, { title: `Custom ${step}` }));
        const tooDeep = parent.depth >= tree!.Depth;
        if (remaining >= 1) expectOneOf(res, [tooDeep ? 400 : 201], what);
        else expectOneOf(res, tooDeep ? [400, 409] : [409], `${what} at the cap`);
        break;
      }
      case 'deleteNode': {
        const target = pick(nodes.filter((n) => n.ParentId !== null), cmd.b);
        if (!target) break;
        expectOneOf(await call(actor, () => deleteNode(s.api, tree!.Id, target.Id)), [204], what);
        break;
      }
      case 'foreign': {
        const victimIndex = (cmd.user + 1 + (cmd.a % (actors.length - 1))) % actors.length;
        const victim = actors[victimIndex]!;
        const vt = pick((await treesOf(victim.s.id)).filter((t) => !isFiller(t)), cmd.b);
        if (!vt) break;
        const vn = pick(await nodesWithDepth(vt.Id), cmd.a)!;
        const before = await accountSnapshot(victim.s.id);
        const attempts: [string, () => Promise<ApiResult>][] = [
          ['start generation', () => startGeneration(s.api, vt.Id, { idempotencyKey: randomUUID() })],
          ['repeat their start', () => startGeneration(s.api, vt.Id, { idempotencyKey: victim.starts.get(vt.Id)?.idem ?? randomUUID() })],
          ['expand', () => expandNode(s.api, vt.Id, vn.Id)],
          ['retry', () => retryNode(s.api, vt.Id, vn.Id)],
          ['open the event stream', () => s.api.call('GET', `/api/trees/${vt.Id}/events`)],
        ];
        if (tree) attempts.push(['expand their node through an own tree', () => expandNode(s.api, tree!.Id, vn.Id)]);
        const [label, f] = attempts[cmd.b % attempts.length]!;
        const res = await call(actor, f);
        expectOneOf(res, [404], `${what}: ${label} on user ${victimIndex}'s tree`);
        for (const marker of [victim.s.id, victim.s.email]) if (res.text.includes(marker)) problems.push(`${what}: the response shows user ${victimIndex}'s data`);
        await settle([vt.Id]);
        if ((await accountSnapshot(victim.s.id)) !== before) problems.push(`${what}: ${label} changed user ${victimIndex}'s rows`);
        break;
      }
    }

    // Let every user's generation finish, then check everything.
    for (const a of actors) {
      try {
        await settle((await treesOf(a.s.id)).map((t) => t.Id), 60_000);
      } catch (e) {
        problems.push(`after ${what}: user ${actors.indexOf(a)}: ${(e as Error).message}`);
      }
    }
    if (mustBeUnchanged && (await accountSnapshot(s.id)) !== mustBeUnchanged.snapshot) problems.push(`${what}: ${mustBeUnchanged.label} changed the account's rows`);
    if (treeNodesUnchanged && (await nodeContentSnapshot(treeNodesUnchanged.treeId)) !== treeNodesUnchanged.snapshot) problems.push(`${what}: a refused or failed start changed the tree's nodes`);
    for (const [i, a] of actors.entries()) {
      problems.push(...(await invariantProblems(a.s.id)).map((p) => `after ${what}: user ${i}: ${p}`));
      for (const t of await treesOf(a.s.id)) {
        if (isFiller(t)) continue;
        nodes = await nodesWithDepth(t.Id);
        problems.push(...invalidNodeProblems(nodes).map((p) => `after ${what}: user ${i}: ${p}`));
        const perParent = new Map<string, number>();
        for (const n of nodes) if (n.Origin === 'Generated' && n.ParentId) perParent.set(n.ParentId, (perParent.get(n.ParentId) ?? 0) + 1);
        for (const [parent, c] of perParent) if (c > t.Breadth) problems.push(`after ${what}: user ${i}: node ${parent} has ${c} generated children, more than the breadth ${t.Breadth}`);
        for (const n of nodes) if (n.Status === 'Pending' || n.Status === 'Generating') problems.push(`after ${what}: user ${i}: a node is left ${n.Status}`);
      }
      const active = (await jobsOfUser(a.s.id)).filter((j) => j.Status === 'Queued' || j.Status === 'Running');
      if (active.length) problems.push(`after ${what}: user ${i}: ${active.length} job(s) left in progress`);
    }
    return problems;
  }

  const result = await fc.check(
    fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 9 }), async (cmds) => {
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

// Property test (docs/verification.md, sections 5 and 6; ASVS v5.0.0-8.4.1 and
// v5.0.0-2.3.2): random sequences of create tree, add custom node, delete
// node, delete tree, read, and attempts on another user's data, across several
// users, all over HTTP. After every step it checks, from the database:
//   - no user is over the node cap, and NodeCount equals the user's node rows
//   - every tree is a valid tree (support/trees.ts, invariantProblems)
//   - every tree still belongs to the user who created it
// and, from the responses:
//   - each call got the status the current state calls for
//   - no response contains another user's data
//
// One user starts a few nodes short of the cap, so sequences cross it.
// The database persists between runs, so fast-check doesn't shrink a failure
// (endOnFailure): the message names the failing step and the run's seed.
import fc from 'fast-check';
import { describe, type ApiResult } from './support/api.ts';
import { accountSnapshot } from './support/db.ts';
import type { Session } from './support/session.ts';
import { expect, test } from './support/test.ts';
import {
  activatedUser,
  addChild,
  capRefusalProblems,
  createTree,
  deleteNode,
  deleteTree,
  exportTree,
  getTree,
  invariantProblems,
  listTrees,
  NODE_CAP,
  nodeCountOf,
  nodesOfTree,
  Pacer,
  renameTree,
  responseDepthProblems,
  seedFillerTree,
  treeSettings,
  treesOf,
  type NodeRow,
  type TreeDto,
  type TreeRow,
} from './support/trees.ts';

const USERS = 5;
const NEAR_CAP = NODE_CAP - 8;

type Kind = 'createTree' | 'addNode' | 'deleteNode' | 'deleteSeed' | 'deleteTree' | 'read' | 'foreign';
const kinds: Kind[] = ['createTree', 'addNode', 'addNode', 'addNode', 'deleteNode', 'deleteSeed', 'deleteTree', 'read', 'foreign'];

interface Command {
  user: number;
  kind: Kind;
  a: number;
  b: number;
}

const command = fc.record({
  user: fc.nat({ max: USERS - 1 }),
  kind: fc.constantFrom(...kinds),
  a: fc.nat({ max: 10_000 }),
  b: fc.nat({ max: 10_000 }),
});

interface Actor {
  s: Session;
  pacer: Pacer;
  /** A marker in every title this user writes, so a leak of their content can be spotted. */
  marker: string;
}

interface State {
  trees: TreeRow[];
  nodes: Map<string, NodeRow[]>;
  count: number;
}

async function stateOf(userId: string): Promise<State> {
  const trees = await treesOf(userId);
  const nodes = new Map<string, NodeRow[]>();
  for (const t of trees) nodes.set(t.Id, await nodesOfTree(t.Id));
  return { trees, nodes, count: await nodeCountOf(userId) };
}

function depthOf(nodes: NodeRow[], id: string): number {
  const byId = new Map(nodes.map((n) => [n.Id, n]));
  let depth = 0;
  for (let n = byId.get(id); n && n.ParentId !== null; n = byId.get(n.ParentId)) depth++;
  return depth;
}

const pick = <T,>(items: T[], i: number): T | undefined => (items.length ? items[i % items.length] : undefined);
const isFiller = (t: TreeRow) => t.Title === 'Filler tree';

test('random sequences of tree and node operations by several users keep every invariant after every step', async ({ browser }) => {
  test.setTimeout(900_000);
  const actors: Actor[] = [];
  for (let i = 0; i < USERS; i++) {
    const s = await activatedUser(browser);
    actors.push({ s, pacer: new Pacer(), marker: `mk${i}x${s.id.slice(0, 8)}` });
  }
  await seedFillerTree(actors[0]!.s.id, NEAR_CAP);
  const owners = new Map<string, string>(); // treeId -> userId, as first seen

  const call = async (actor: Actor, f: () => Promise<ApiResult>) => {
    await actor.pacer.wait();
    return f();
  };

  /** Everything that identifies another user's data, except IDs the caller itself sent in the request. */
  async function foreignMarkers(self: number, sent: string[]): Promise<string[]> {
    const markers: string[] = [];
    for (const [j, other] of actors.entries()) {
      if (j === self) continue;
      markers.push(other.s.id, other.s.email, other.marker);
      for (const t of await treesOf(other.s.id)) {
        markers.push(t.Id);
        if (!isFiller(t)) for (const n of await nodesOfTree(t.Id)) markers.push(n.Id);
      }
    }
    return markers.filter((m) => !sent.includes(m));
  }

  let step = 0;
  async function run(cmd: Command): Promise<string[]> {
    step++;
    const actor = actors[cmd.user]!;
    const api = actor.s.api;
    const st = await stateOf(actor.s.id);
    const remaining = NODE_CAP - st.count;
    const problems: string[] = [];
    const responses: { res: ApiResult; sent: string[] }[] = [];
    const expectOneOf = (res: ApiResult, ok: number[], what: string) => {
      if (!ok.includes(res.status)) problems.push(`${what}: expected ${ok.join(' or ')}, got ${describe(res)}`);
    };
    const tree = pick(st.trees, cmd.a);
    const treeNodes = tree ? st.nodes.get(tree.Id)! : [];
    let kind = cmd.kind;
    if (!tree && kind !== 'foreign' && kind !== 'read') kind = 'createTree';
    const what = `step ${step}: user ${cmd.user} ${kind}`;

    switch (kind) {
      case 'createTree': {
        const settings = treeSettings({ title: `${actor.marker} tree ${step}`, depth: 1 + (cmd.b % 3), breadth: 1 + (cmd.a % 3) });
        const res = await call(actor, () => createTree(api, settings));
        responses.push({ res, sent: [] });
        if (remaining >= 1) {
          expectOneOf(res, [201], what);
          if (res.status === 201) owners.set((res.json as TreeDto).id, actor.s.id);
        } else problems.push(...capRefusalProblems(res, 1, remaining).map((p) => `${what} at the cap: ${p}`));
        break;
      }
      case 'addNode': {
        const parent = pick(treeNodes, cmd.b)!;
        const tooDeep = depthOf(treeNodes, parent.Id) >= tree!.Depth;
        const res = await call(actor, () => addChild(api, tree!.Id, parent.Id, { title: `${actor.marker} node ${step}` }));
        responses.push({ res, sent: [tree!.Id, parent.Id] });
        if (remaining >= 1) expectOneOf(res, [tooDeep ? 400 : 201], what);
        else if (tooDeep) expectOneOf(res, [400, 409], `${what} (too deep and at the cap)`);
        else problems.push(...capRefusalProblems(res, 1, remaining).map((p) => `${what} at the cap: ${p}`));
        break;
      }
      case 'deleteNode': {
        const target = pick(
          treeNodes.filter((n) => n.ParentId !== null),
          cmd.b,
        );
        if (!target) break;
        const res = await call(actor, () => deleteNode(api, tree!.Id, target.Id));
        responses.push({ res, sent: [tree!.Id, target.Id] });
        expectOneOf(res, [204], what);
        break;
      }
      case 'deleteSeed': {
        const seed = treeNodes.find((n) => n.ParentId === null)!;
        const res = await call(actor, () => deleteNode(api, tree!.Id, seed.Id));
        responses.push({ res, sent: [tree!.Id, seed.Id] });
        expectOneOf(res, [400], what);
        break;
      }
      case 'deleteTree': {
        // The filler tree stays, so the near-cap user stays near the cap.
        const target = pick(
          st.trees.filter((t) => !isFiller(t)),
          cmd.b,
        );
        if (!target) break;
        const res = await call(actor, () => deleteTree(api, target.Id));
        responses.push({ res, sent: [target.Id] });
        expectOneOf(res, [204], what);
        break;
      }
      case 'read': {
        const list = await call(actor, () => listTrees(api));
        responses.push({ res: list, sent: [] });
        expectOneOf(list, [200], `${what} (list)`);
        const listed = ((list.json as { id: string }[] | undefined) ?? []).map((t) => t.id).sort();
        const own = st.trees.map((t) => t.Id).sort();
        if (list.status === 200 && JSON.stringify(listed) !== JSON.stringify(own)) problems.push(`${what}: listed ${listed.length} trees, owns ${own.length}`);
        if (tree && !isFiller(tree)) {
          const one = await call(actor, () => (cmd.b % 2 ? exportTree(api, tree.Id) : getTree(api, tree.Id)));
          responses.push({ res: one, sent: [tree.Id] });
          expectOneOf(one, [200], `${what} (open or export)`);
          const nodes = ((one.json as TreeDto | undefined)?.nodes ?? []).map((n) => n.id).sort();
          if (one.status === 200 && JSON.stringify(nodes) !== JSON.stringify(treeNodes.map((n) => n.Id).sort())) {
            problems.push(`${what}: the response has ${nodes.length} nodes, the tree has ${treeNodes.length}`);
          }
          if (one.status === 200 && cmd.b % 2 === 0) problems.push(...responseDepthProblems(one.json as TreeDto).map((p) => `${what}: ${p}`));
        }
        break;
      }
      case 'foreign': {
        // Act on another user's tree or node: always 404, and the victim's rows don't change.
        const victimIndex = (cmd.user + 1 + (cmd.a % (USERS - 1))) % USERS;
        const victim = actors[victimIndex]!;
        const vs = await stateOf(victim.s.id);
        const vt = pick(
          vs.trees.filter((t) => !isFiller(t)),
          cmd.b,
        );
        if (!vt) break;
        const vn = pick(vs.nodes.get(vt.Id)!, cmd.a)!;
        const own = pick(st.trees, cmd.b);
        const before = await accountSnapshot(victim.s.id);
        const attempts: [string, () => Promise<ApiResult>, string[]][] = [
          ['open', () => getTree(api, vt.Id), [vt.Id]],
          ['export', () => exportTree(api, vt.Id), [vt.Id]],
          ['rename', () => renameTree(api, vt.Id, { title: 'Taken over' }), [vt.Id]],
          ['add a child', () => addChild(api, vt.Id, vn.Id, { title: 'Intruder' }), [vt.Id, vn.Id]],
          ['delete a node', () => deleteNode(api, vt.Id, vn.Id), [vt.Id, vn.Id]],
          ['delete the tree', () => deleteTree(api, vt.Id), [vt.Id]],
        ];
        if (own) attempts.push(['add a child to their node through an own tree', () => addChild(api, own.Id, vn.Id, { title: 'Intruder' }), [own.Id, vn.Id]]);
        const [label, f, sent] = attempts[cmd.b % attempts.length]!;
        const res = await call(actor, f);
        responses.push({ res, sent });
        expectOneOf(res, [404], `${what}: ${label} of user ${victimIndex}`);
        if ((await accountSnapshot(victim.s.id)) !== before) problems.push(`${what}: ${label} changed user ${victimIndex}'s rows`);
        break;
      }
    }

    // No response carries another user's data.
    const markers = await Promise.all(responses.map((r) => foreignMarkers(cmd.user, r.sent)));
    responses.forEach(({ res }, k) => {
      const leaked = markers[k]!.filter((m) => res.text.includes(m));
      if (leaked.length) problems.push(`${what}: the response contains another user's data (${leaked.length} identifiers)`);
    });

    // Invariants, for every user.
    for (const [i, a] of actors.entries()) {
      problems.push(...(await invariantProblems(a.s.id)).map((p) => `after ${what}: user ${i}: ${p}`));
      for (const t of await treesOf(a.s.id)) {
        const owner = owners.get(t.Id);
        if (owner === undefined) owners.set(t.Id, a.s.id);
        else if (owner !== a.s.id) problems.push(`after ${what}: tree ${t.Id} changed owner`);
      }
    }
    return problems;
  }

  const result = await fc.check(
    fc.asyncProperty(fc.array(command, { minLength: 5, maxLength: 12 }), async (cmds) => {
      for (const cmd of cmds) {
        const problems = await run(cmd);
        if (problems.length) throw new Error(problems.join('\n'));
      }
    }),
    { numRuns: 15, endOnFailure: true },
  );
  const reason = result.errorInstance instanceof Error ? result.errorInstance.message : String(result.errorInstance);
  expect(result.failed, result.failed ? `run seed ${result.seed}, after ${result.numRuns} runs:\n${reason}` : '').toBe(false);
});

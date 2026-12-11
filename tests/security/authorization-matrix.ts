// The authorization matrix (docs/verification.md, section 5; ASVS v5.0.0-8.1.1).
// Every endpoint the app serves must have exactly one entry here, and every
// entry must match an endpoint: route-inventory.spec.ts checks both ways.
//
//   public  anyone, signed in or not
//   user    any signed-in user, acting on their own account only (no IDs in the route)
//   owner   only the account that owns the {accountId}, {treeId} or {nodeId} in the route;
//           anyone else gets 404, as if it didn't exist
//
// Routes are written with parameter names; constraints such as {id:guid} are ignored when matching.
// "*" as the method means the endpoint accepts any method.
import { randomUUID } from '../acceptance/support/ids.ts';

export type Access = 'public' | 'user' | 'owner';

export interface MatrixEntry {
  method: string;
  route: string;
  access: Access;
  why: string;
  /** For owner entries: a request body that would succeed for the owner. */
  body?: (ctx: { validKey: string }) => unknown;
}

export const matrix: MatrixEntry[] = [
  { method: 'GET', route: '/api/health', access: 'public', why: 'Liveness probe for Docker and monitoring' },
  { method: '*', route: '/{*path:nonfile}', access: 'public', why: 'Serves the client app (index.html) for any other path' },
  { method: 'GET', route: '/api/test/endpoints', access: 'public', why: 'Route inventory for these tests; exists only in the Testing environment' },
  { method: 'GET', route: '/api/auth/signin/{provider}', access: 'public', why: 'Starts sign-in with Google or GitHub' },
  { method: 'POST', route: '/api/auth/signout', access: 'user', why: 'Ends the current session' },
  { method: 'GET', route: '/api/me', access: 'user', why: "The signed-in user's own account" },
  { method: 'GET', route: '/api/accounts/{accountId}/api-key', access: 'owner', why: "The account's key hint" },
  {
    method: 'PUT',
    route: '/api/accounts/{accountId}/api-key',
    access: 'owner',
    why: "Registers or replaces the account's key",
    body: ({ validKey }) => ({ key: validKey }),
  },
  { method: 'DELETE', route: '/api/accounts/{accountId}/api-key', access: 'owner', why: "Deletes the account's key" },
  { method: 'GET', route: '/api/trees', access: 'user', why: "Lists the signed-in user's own trees" },
  {
    method: 'POST',
    route: '/api/trees',
    access: 'user',
    why: 'Creates a tree owned by the signed-in user (needs a registered key)',
    body: () => treeBody(),
  },
  { method: 'GET', route: '/api/trees/{treeId}', access: 'owner', why: 'Opens a tree with its nodes' },
  {
    method: 'PATCH',
    route: '/api/trees/{treeId}',
    access: 'owner',
    why: 'Renames a tree',
    body: () => ({ title: 'Renamed by the matrix test' }),
  },
  { method: 'DELETE', route: '/api/trees/{treeId}', access: 'owner', why: 'Deletes a tree and all its nodes' },
  { method: 'GET', route: '/api/trees/{treeId}/export', access: 'owner', why: 'Exports a tree as JSON' },
  {
    method: 'POST',
    route: '/api/trees/{treeId}/nodes/{nodeId}/children',
    access: 'owner',
    why: 'Adds a custom child node (needs a registered key)',
    body: () => ({ title: 'Added by the matrix test' }),
  },
  { method: 'DELETE', route: '/api/trees/{treeId}/nodes/{nodeId}', access: 'owner', why: 'Deletes a node and its subtree' },
  {
    method: 'POST',
    route: '/api/trees/{treeId}/generate',
    access: 'owner',
    why: "Starts generating the tree (full, or lazy's first two levels) with the owner's key",
    body: () => ({ idempotencyKey: randomUUID() }),
  },
  {
    method: 'POST',
    route: '/api/trees/{treeId}/nodes/{nodeId}/expand',
    access: 'owner',
    why: "Lazy mode: generates one node's children with the owner's key",
    body: () => ({}),
  },
  {
    method: 'POST',
    route: '/api/trees/{treeId}/nodes/{nodeId}/retry',
    access: 'owner',
    why: "Generates a failed node's children again with the owner's key",
    body: () => ({}),
  },
  {
    method: 'PATCH',
    route: '/api/trees/{treeId}/nodes/{nodeId}',
    access: 'owner',
    why: "Edits a node and regenerates below it with the owner's key",
    body: () => ({ version: 1, title: 'Edited by the matrix test' }),
  },
  { method: 'GET', route: '/api/trees/{treeId}/nodes/{nodeId}/regeneration', access: 'owner', why: 'Shows what an edit or reroll of the node would add, remove and call' },
  {
    method: 'POST',
    route: '/api/trees/{treeId}/nodes/{nodeId}/reroll',
    access: 'owner',
    why: "Regenerates below a node, leaving the node as it is, with the owner's key",
    body: () => ({}),
  },
  { method: 'PUT', route: '/api/trees/{treeId}/nodes/{nodeId}/pin', access: 'owner', why: 'Pins a node so regeneration above it keeps it' },
  { method: 'DELETE', route: '/api/trees/{treeId}/nodes/{nodeId}/pin', access: 'owner', why: 'Unpins a node' },
  {
    method: 'POST',
    route: '/api/trees/{treeId}/nodes/{nodeId}/keep',
    access: 'owner',
    why: "Clears a stale node's flag, keeping it as it is",
    body: () => ({}),
  },
  { method: 'GET', route: '/api/trees/{treeId}/events', access: 'owner', why: "Live updates (server-sent events) for the owner's tree: new nodes and status changes" },
];

/** A valid create-tree body. */
function treeBody() {
  return {
    title: 'Matrix test tree',
    seed: 'A synthetic seed event.',
    breadth: 2,
    depth: 2,
    timeMode: 'fixed',
    timeStep: 1,
    tone: 50,
    generationMode: 'full',
    model: 'sonnet',
  };
}

export interface RouteIds {
  accountId: string;
  treeId: string;
  nodeId: string;
}

/** Route shape for matching: parameter names and constraints dropped, leading slash added. */
export function normalizeRoute(route: string): string {
  const withSlash = route.startsWith('/') ? route : `/${route}`;
  return withSlash.replace(/\{[^}]*\}/g, '{}').replace(/(.)\/$/, '$1').toLowerCase();
}

export function entryKey(method: string, route: string): string {
  return `${method.toUpperCase()} ${normalizeRoute(route)}`;
}

/**
 * Fills route parameters: {accountId}, {treeId} and {nodeId} with the given IDs
 * (a string is an account ID), and any of them not given with a fresh UUID.
 */
export function pathFor(entry: MatrixEntry, target: string | Partial<RouteIds>): string {
  const ids = typeof target === 'string' ? { accountId: target } : target;
  return entry.route
    .replace(/\{accountId[^}]*\}/, ids.accountId ?? randomUUID())
    .replace(/\{treeId[^}]*\}/, ids.treeId ?? randomUUID())
    .replace(/\{nodeId[^}]*\}/, ids.nodeId ?? randomUUID())
    .replace(/\{provider[^}]*\}/, 'google')
    .replace(/\{\*[^}]*\}/, 'some/client/route');
}

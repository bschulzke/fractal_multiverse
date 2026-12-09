// The authorization matrix (docs/verification.md, section 5; ASVS v5.0.0-8.1.1).
// Every endpoint the app serves must have exactly one entry here, and every
// entry must match an endpoint: route-inventory.spec.ts checks both ways.
//
//   public  anyone, signed in or not
//   user    any signed-in user, acting on their own account only (no IDs in the route)
//   owner   only the account named by {accountId}; anyone else gets 404, as if it didn't exist
//
// Routes are written with parameter names; constraints such as {id:guid} are ignored when matching.
// "*" as the method means the endpoint accepts any method.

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
];

/** Route shape for matching: parameter names and constraints dropped, leading slash added. */
export function normalizeRoute(route: string): string {
  const withSlash = route.startsWith('/') ? route : `/${route}`;
  return withSlash.replace(/\{[^}]*\}/g, '{}').replace(/(.)\/$/, '$1').toLowerCase();
}

export function entryKey(method: string, route: string): string {
  return `${method.toUpperCase()} ${normalizeRoute(route)}`;
}

/** Fills route parameters: {accountId} with the given account, anything else with a fresh value. */
export function pathFor(entry: MatrixEntry, accountId: string): string {
  return entry.route
    .replace(/\{accountId[^}]*\}/, accountId)
    .replace(/\{provider[^}]*\}/, 'google')
    .replace(/\{\*[^}]*\}/, 'some/client/route');
}

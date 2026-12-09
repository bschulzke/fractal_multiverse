// Control client for the fake Anthropic API (fakes/anthropic/server.mjs).
import { FAKE_ANTHROPIC_URL } from './env.ts';
import { newFixtureKey } from './ids.ts';

export type KeyBehavior = 'valid' | 'server-error';

export interface ReceivedRequest {
  at: string;
  method: string;
  path: string;
  apiKey: string | null;
  authorization: string | null;
  anthropicVersion: string | null;
  /** Every request header's name (values are not kept). */
  headerNames: string[];
  /** POST /v1/messages only: the request body as the app sent it. */
  body?: unknown;
  /** Why the fake refused or couldn't answer the request, if it did (see fakes/anthropic/shape.mjs). */
  problems?: string[];
  /** POST /v1/messages only: the status the fake answered with, or "disconnect". */
  answer?: number | 'disconnect';
}

/** A fake answer to one POST /v1/messages request (see fakes/anthropic/server.mjs). */
export type MessagesStep =
  | string
  | { fixture: string; delayMs?: number }
  | { response: { status: number; headers?: Record<string, string>; body: unknown }; delayMs?: number }
  | { disconnect: true; delayMs?: number };

/**
 * Scripts the fake's answers to this key's next POST /v1/messages requests, in
 * order, then `otherwise` for every request after them. Registers the key as
 * valid. A fixture name refers to tests/fixtures/claude/<name>.json. The fake
 * refuses fixtures and inline responses that the real API couldn't send.
 */
export async function scriptMessages(key: string, responses: MessagesStep[], otherwise?: MessagesStep): Promise<void> {
  const res = await fetch(`${FAKE_ANTHROPIC_URL}/__control/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, responses, otherwise: otherwise ?? null }),
  });
  if (res.status !== 204) throw new Error(`Test setup: fake Anthropic API refused the script (${res.status}): ${await res.text()}`);
}

/** The POST /v1/messages requests the fake received with this key, in order. */
export async function messageRequestsWithKey(key: string): Promise<ReceivedRequest[]> {
  return (await requestsWithKey(key)).filter((r) => r.method === 'POST' && r.path === '/v1/messages');
}

/** Makes the fake accept (or fail on) this key. Any key not registered gets 401. */
export async function registerFakeKey(key: string, behavior: KeyBehavior = 'valid'): Promise<void> {
  const res = await fetch(`${FAKE_ANTHROPIC_URL}/__control/keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key, behavior }),
  });
  if (res.status !== 204) throw new Error(`Test setup: fake Anthropic API refused the key (${res.status})`);
}

/** A fresh key the fake Anthropic API accepts. */
export async function newValidKey(): Promise<string> {
  const key = newFixtureKey();
  await registerFakeKey(key, 'valid');
  return key;
}

/** Requests the fake Anthropic API received carrying this key. */
export async function requestsWithKey(key: string): Promise<ReceivedRequest[]> {
  const res = await fetch(`${FAKE_ANTHROPIC_URL}/__control/requests?key=${encodeURIComponent(key)}`);
  if (!res.ok) throw new Error(`Test setup: fake Anthropic API request log failed (${res.status})`);
  return (await res.json()) as ReceivedRequest[];
}

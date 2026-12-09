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

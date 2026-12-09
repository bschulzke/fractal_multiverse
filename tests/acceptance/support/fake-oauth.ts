// The provider user IDs the fake sign-in provider (fakes/oauth/server.mjs) gives each email.
import { createHash } from 'node:crypto';
import type { Provider } from './session.ts';

export function expectedProviderUserId(provider: Provider, email: string): string {
  const digest = createHash('sha256').update(`${provider}:${email.toLowerCase()}`).digest();
  if (provider === 'google') {
    return '1' + BigInt('0x' + digest.subarray(0, 8).toString('hex')).toString().padStart(20, '0');
  }
  return String(digest.readUInt32BE(0) & 0x7fffffff);
}

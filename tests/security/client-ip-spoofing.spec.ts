// ASVS v5.0.0-4.1.3: a client can't choose the IP address the app sees.
// Runs through caddy-production (compose.test.yml), which uses the repo's
// production Caddyfile unchanged, so this is what a real visitor could do.
// Every request comes from one real address (the Docker host), but each new
// visitor claims a different address in every client-IP header it can send.
// The signup limit must still count them as one address.
//
// Only this test uses caddy-production, so that address starts with its full
// allowance on a fresh stack (CI always starts one; see README.md for local reruns).
import { ApiClient } from '../acceptance/support/api.ts';
import { usersWithEmail } from '../acceptance/support/db.ts';
import { PRODUCTION_PROXY_URL } from '../acceptance/support/env.ts';
import { newEmail } from '../acceptance/support/ids.ts';
import { finishSignIn, newVisitor, signIn, startSignIn } from '../acceptance/support/session.ts';
import { expect, test } from '../acceptance/support/test.ts';
import { randomInt } from 'node:crypto';

/** Headers claiming a different, made-up client address (203.0.113.0/24 is reserved for documentation). */
function spoofedHeaders(): Record<string, string> {
  const fake = () => `203.0.113.${randomInt(1, 255)}`;
  return {
    'X-Forwarded-For': fake(),
    'X-Real-IP': fake(),
    'X-Test-Client-Ip': fake(),
    Forwarded: `for=${fake()}`,
    'X-Client-IP': fake(),
    'CF-Connecting-IP': fake(),
    'True-Client-IP': fake(),
  };
}

test('through the production Caddyfile, spoofed client-IP headers do not get around the signup limit', async ({ browser }) => {
  const via = { appUrl: PRODUCTION_PROXY_URL };
  for (let i = 1; i <= 3; i++) {
    await test.step(`signup ${i} of 3 from the one real address succeeds`, async () => {
      await signIn(browser, { ...via, headers: spoofedHeaders(), provider: i === 2 ? 'github' : 'google' });
    });
  }

  await test.step('the 4th signup, again with different spoofed headers, is refused', async () => {
    const email = newEmail('spoofed-fourth');
    const visitor = await newVisitor(browser, { ...via, headers: spoofedHeaders() });
    await startSignIn(visitor.page, 'google');
    await finishSignIn(visitor.page, email, PRODUCTION_PROXY_URL);
    await expect(visitor.page.locator('body'), 'the visitor is told about the limit').toContainText(/limit|too many/i);
    const { cookies } = await visitor.context.storageState();
    const api = await ApiClient.create(visitor.ip, cookies, { baseURL: PRODUCTION_PROXY_URL, headers: visitor.headers });
    expect((await api.me()).status, 'the refused visitor is not signed in').toBe(401);
    expect(await usersWithEmail(email), 'no account was created').toHaveLength(0);
  });
});

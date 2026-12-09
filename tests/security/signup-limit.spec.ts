// ASVS v5.0.0-2.4.1: at most 3 signups (new accounts) per IP address per day.
// Each test uses its own synthetic client IP (see Caddyfile.test), so this
// test's IP has made no signups before it starts.
import { ApiClient } from '../acceptance/support/api.ts';
import { usersWithEmail } from '../acceptance/support/db.ts';
import { newClientIp, newEmail } from '../acceptance/support/ids.ts';
import { finishSignIn, newVisitor, signIn, startSignIn } from '../acceptance/support/session.ts';
import { expect, test } from '../acceptance/support/test.ts';

test('a fourth new account from one IP address in a day is refused; returning users and other addresses are unaffected', { tag: '@ui' }, async ({ browser }) => {
  const ip = newClientIp();
  const first = await signIn(browser, { ip, provider: 'google' });
  await signIn(browser, { ip, provider: 'github' });
  await signIn(browser, { ip, provider: 'google' });

  // The fourth signup from the same address.
  const email = newEmail('fourth');
  const visitor = await newVisitor(browser, ip);
  await startSignIn(visitor.page, 'google');
  await finishSignIn(visitor.page, email);
  await expect(visitor.page.locator('body'), 'the visitor is told about the limit').toContainText(/limit|too many/i);
  const { cookies } = await visitor.context.storageState();
  const api = await ApiClient.create(ip, cookies);
  expect((await api.me()).status, 'the refused visitor is not signed in').toBe(401);
  expect(await usersWithEmail(email), 'no account was created').toHaveLength(0);

  // A returning user from the same address can still sign in.
  const again = await signIn(browser, { ip, provider: 'google', email: first.email });
  expect(again.id).toBe(first.id);

  // A new user from another address can still sign up.
  await signIn(browser, { ip: newClientIp() });
});

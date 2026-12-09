// Sign-in with Google and GitHub, sign-out and session cookies (SPEC.md, "Sign-in").
import { ApiClient } from './support/api.ts';
import { usersWithEmail } from './support/db.ts';
import { APP_ORIGIN, FAKE_OAUTH_URL } from './support/env.ts';
import { expectedProviderUserId } from './support/fake-oauth.ts';
import { newEmail } from './support/ids.ts';
import { newVisitor, signIn, startSignIn, type Provider } from './support/session.ts';
import { expect, test } from './support/test.ts';

test('the home page offers sign-in with Google and with GitHub', { tag: '@ui' }, async ({ browser }) => {
  const { page } = await newVisitor(browser);
  await page.goto('/');
  const google = page.getByRole('link', { name: /sign in with google/i }).or(page.getByRole('button', { name: /sign in with google/i }));
  const github = page.getByRole('link', { name: /sign in with github/i }).or(page.getByRole('button', { name: /sign in with github/i }));
  await expect(google, 'a "Sign in with Google" link or button').toBeVisible();
  await expect(github, 'a "Sign in with GitHub" link or button').toBeVisible();
  await google.click();
  await page.waitForURL(`${FAKE_OAUTH_URL}/google/**`);
});

for (const provider of ['google', 'github'] as const satisfies readonly Provider[]) {
  test(`signing in with ${provider} for the first time creates exactly one account`, { tag: '@ui' }, async ({ browser }) => {
    const email = newEmail(`first-${provider}`);
    const session = await signIn(browser, { provider, email });

    const rows = await usersWithEmail(email);
    expect(rows, 'one users row for the new email').toHaveLength(1);
    const row = rows[0]!;
    expect(row.Id).toBe(session.id);
    expect(row.Provider.toLowerCase()).toBe(provider);
    expect(row.ProviderUserId, "the provider's own user ID").toBe(expectedProviderUserId(provider, email));
    expect(row.ActivatedAt, 'not activated until a valid key is registered').toBeNull();
    expect(Date.now() - row.CreatedAt.getTime()).toBeLessThan(10 * 60_000);

    const me = await session.api.me();
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ id: session.id, email, provider, activatedAt: null });
  });
}

test('signing in again with the same provider account reuses the existing account', async ({ browser }) => {
  const email = newEmail('returning');
  const first = await signIn(browser, { provider: 'github', email });
  const second = await signIn(browser, { provider: 'github', email });
  expect(second.id).toBe(first.id);
  expect(await usersWithEmail(email)).toHaveLength(1);
});

test('cancelling at the provider leaves the visitor signed out and creates no account', { tag: '@ui' }, async ({ browser }) => {
  const email = newEmail('cancelled');
  const visitor = await newVisitor(browser);
  await startSignIn(visitor.page, 'google');
  await visitor.page.getByLabel('Email').fill(email);
  await visitor.page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await visitor.page.waitForURL((u) => u.origin === APP_ORIGIN);

  const { cookies } = await visitor.context.storageState();
  const api = await ApiClient.create(visitor.ip, cookies);
  expect((await api.me()).status, 'GET /api/me after a cancelled sign-in').toBe(401);
  expect(await usersWithEmail(email)).toHaveLength(0);
});

test('every cookie the app sets at sign-in is HttpOnly, Secure and SameSite=Lax or Strict', async ({ browser }) => {
  const session = await signIn(browser);
  const appCookies = session.cookies.filter((c) => c.domain.replace(/^\./, '') === 'localhost');
  expect(appCookies.length, 'the app sets a session cookie').toBeGreaterThan(0);
  for (const cookie of appCookies) {
    expect.soft(cookie.httpOnly, `${cookie.name} is HttpOnly`).toBe(true);
    expect.soft(cookie.secure, `${cookie.name} is Secure`).toBe(true);
    expect.soft(['Lax', 'Strict'], `${cookie.name} is SameSite=Lax or Strict`).toContain(cookie.sameSite);
  }
});

test('signing out ends the session, and a copy of the old session cookie no longer works', async ({ browser }) => {
  const session = await signIn(browser);
  const copied = await ApiClient.create(session.ip, session.cookies);
  expect((await copied.me()).status, 'the copied cookie works before sign-out').toBe(200);

  const out = await session.api.signOut();
  expect(out.status, 'POST /api/auth/signout').toBe(204);
  expect((await session.api.me()).status, 'GET /api/me after sign-out').toBe(401);
  expect((await copied.me()).status, 'GET /api/me with the cookie copied before sign-out').toBe(401);
});

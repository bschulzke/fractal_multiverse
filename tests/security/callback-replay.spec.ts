// ASVS v5.0.0-10.1.2 and 10.2.1: a sign-in callback (code and state) only
// works in the browser session that started the sign-in. Visitor A starts
// signing in; the provider's redirect back to the app is captured before the
// app sees it and opened in visitor B's browser instead. B must not be signed
// in, and no account may be created. Then the same callback, opened in A's own
// browser, completes A's sign-in: that proves the captured callback was a
// working one, so B's failure comes from the session check.
import { apiClientFor, newVisitor, startSignIn } from '../acceptance/support/session.ts';
import { usersWithEmail } from '../acceptance/support/db.ts';
import { APP_ORIGIN } from '../acceptance/support/env.ts';
import { newEmail } from '../acceptance/support/ids.ts';
import { expect, test } from '../acceptance/support/test.ts';

test("a sign-in callback captured from one visitor's browser does not sign in another visitor", async ({ browser }) => {
  const email = newEmail('callback-victim');
  const a = await newVisitor(browser);
  const b = await newVisitor(browser);

  // A signs in at the provider; the redirect back to the app is captured, not delivered.
  await startSignIn(a.page, 'google');
  let captured: string | undefined;
  const isCallback = (u: URL) => u.origin === APP_ORIGIN && u.searchParams.has('code');
  await a.context.route(isCallback, async (route) => {
    captured = route.request().url();
    await route.abort();
  });
  await a.page.getByLabel('Email').fill(email);
  await a.page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.poll(() => captured, { message: "the provider's redirect back to the app" }).toBeTruthy();
  await a.context.unrouteAll({ behavior: 'ignoreErrors' });
  expect(new URL(captured!).searchParams.get('state'), 'the callback carries a state value').toBeTruthy();

  // B opens A's callback.
  await b.page.goto(captured!).catch(() => undefined);
  expect((await (await apiClientFor(b)).me()).status, 'B is not signed in after opening A\'s callback').toBe(401);
  expect(await usersWithEmail(email), 'no account was created').toHaveLength(0);

  // Control: the same callback in A's own browser signs A in.
  await a.page.goto(captured!);
  await a.page.waitForURL((u) => u.origin === APP_ORIGIN && !u.searchParams.has('code'), { timeout: 15_000 });
  const me = await (await apiClientFor(a)).me();
  expect(me.status, "control: A's own callback signs A in").toBe(200);
  expect(me.json).toMatchObject({ email });
});

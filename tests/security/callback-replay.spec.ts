// ASVS v5.0.0-10.1.2 and 10.2.1: a sign-in callback (code and state) only
// works in the browser session that started the sign-in. Visitor A starts
// signing in; the provider's redirect back to the app is captured before the
// app sees it and opened in visitor B's browser instead.
//
// How the capture works: the callback URL is the target of the provider's
// 302 answer to A's login POST. Playwright doesn't call a route handler for
// a redirect's target, only for the request that got the redirect, so the
// test routes the provider's login POST, fetches it without following the
// redirect, and reads the callback URL from its Location header. B must not be signed
// in, and no account may be created. Then the same callback, opened in A's own
// browser, completes A's sign-in: that proves the captured callback was a
// working one, so B's failure comes from the session check.
import { apiClientFor, newVisitor, startSignIn } from '../acceptance/support/session.ts';
import { usersWithEmail } from '../acceptance/support/db.ts';
import { APP_ORIGIN, FAKE_OAUTH_URL } from '../acceptance/support/env.ts';
import { newEmail } from '../acceptance/support/ids.ts';
import { expect, test } from '../acceptance/support/test.ts';

test("a sign-in callback captured from one visitor's browser does not sign in another visitor", async ({ browser }) => {
  const email = newEmail('callback-victim');
  const a = await newVisitor(browser);
  const b = await newVisitor(browser);

  // A signs in at the provider; the redirect back to the app is captured, not delivered.
  await startSignIn(a.page, 'google');
  let captured: string | undefined;
  await a.context.route(`${FAKE_OAUTH_URL}/google/login`, async (route) => {
    const res = await route.fetch({ maxRedirects: 0 });
    const location = res.headers()['location'];
    const target = location ? new URL(location, route.request().url()) : undefined;
    // Only a redirect back to the app with a code counts as the callback.
    if (res.status() >= 300 && res.status() < 400 && target?.origin === APP_ORIGIN && target.searchParams.has('code')) {
      captured = target.toString();
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Callback captured by the test.</p>' });
    } else {
      await route.fulfill({ response: res });
    }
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

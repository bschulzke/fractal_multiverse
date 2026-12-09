// Signing in through the real OAuth redirect flow, in a browser, against the
// fake provider (fakes/oauth/server.mjs).
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { ApiClient, describe, type Cookie } from './api.ts';
import { APP_ORIGIN, APP_URL, FAKE_OAUTH_URL } from './env.ts';
import { newClientIp, newEmail } from './ids.ts';

export type Provider = 'google' | 'github';

export interface Visitor {
  context: BrowserContext;
  page: Page;
  ip: string;
}

export interface Session {
  id: string;
  email: string;
  provider: Provider;
  ip: string;
  visitor: Visitor;
  api: ApiClient;
  cookies: Cookie[];
}

/** A fresh browser with no cookies, calling from its own client IP. */
export async function newVisitor(browser: Browser, ip: string = newClientIp()): Promise<Visitor> {
  const context = await browser.newContext({
    baseURL: APP_URL,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: { 'X-Test-Client-Ip': ip },
  });
  return { context, page: await context.newPage(), ip };
}

function where(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
}

/** Starts sign-in at /api/auth/signin/{provider}; ends on the provider's sign-in page. */
export async function startSignIn(page: Page, provider: Provider): Promise<void> {
  const response = await page.goto(`/api/auth/signin/${provider}`);
  if (!page.url().startsWith(`${FAKE_OAUTH_URL}/${provider}/`)) {
    throw new Error(
      `Sign-in didn't start: GET /api/auth/signin/${provider} should send the browser to the ${provider} sign-in page, ` +
        `but the browser ended at ${where(page.url())} (status ${response?.status() ?? 'none'})`,
    );
  }
}

/** On the provider's page: signs in as the given email and waits to be back in the app. */
export async function finishSignIn(page: Page, email: string): Promise<void> {
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  try {
    await page.waitForURL((u) => u.origin === APP_ORIGIN && !u.searchParams.has('code'), { timeout: 15_000 });
  } catch {
    throw new Error(`The provider sent the browser back, but the app didn't finish sign-in (browser is at ${where(page.url())})`);
  }
}

export async function apiClientFor(visitor: Visitor): Promise<ApiClient> {
  const { cookies } = await visitor.context.storageState();
  return ApiClient.create(visitor.ip, cookies);
}

/** Signs a (new or returning) user in, and returns their session and account ID from GET /api/me. */
export async function signIn(
  browser: Browser,
  options: { provider?: Provider; email?: string; ip?: string } = {},
): Promise<Session> {
  const provider = options.provider ?? 'google';
  const email = options.email ?? newEmail(provider);
  const visitor = await newVisitor(browser, options.ip);
  await startSignIn(visitor.page, provider);
  await finishSignIn(visitor.page, email);
  const { cookies } = await visitor.context.storageState();
  const api = await ApiClient.create(visitor.ip, cookies);
  const me = await api.me();
  const id = (me.json as { id?: unknown } | undefined)?.id;
  if (me.status !== 200 || typeof id !== 'string') {
    throw new Error(`Signed in at the provider, but GET /api/me returned ${describe(me)}`);
  }
  return { id, email, provider, ip: visitor.ip, visitor, api, cookies };
}

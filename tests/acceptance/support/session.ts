// Signing in through the real OAuth redirect flow, in a browser, against the
// fake provider (fakes/oauth/server.mjs).
import { test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { ApiClient, describe, type Cookie } from './api.ts';
import { APP_URL, FAKE_OAUTH_URL } from './env.ts';
import { capturesVisuals, trackContext } from './evidence.ts';
import { newClientIp, newEmail } from './ids.ts';

export type Provider = 'google' | 'github';

export interface Visitor {
  context: BrowserContext;
  page: Page;
  ip: string;
  /** The entry point this visitor uses: the test Caddy (default) or the production-Caddyfile one. */
  appUrl: string;
  /** Extra headers sent with every request, from the browser and the API client. */
  headers: Record<string, string>;
}

export interface VisitorOptions {
  ip?: string;
  appUrl?: string;
  /** Extra request headers, e.g. spoofed client-IP headers. */
  headers?: Record<string, string>;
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

/** A fresh browser with no cookies, calling from its own client IP (through the test Caddy). */
export async function newVisitor(browser: Browser, options: string | VisitorOptions = {}): Promise<Visitor> {
  const { ip = newClientIp(), appUrl = APP_URL, headers: extra = {} } = typeof options === 'string' ? { ip: options } : options;
  const headers = { 'X-Test-Client-Ip': ip, ...extra };
  const context = await browser.newContext({
    baseURL: appUrl,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders: headers,
    viewport: { width: 1280, height: 720 },
    // Evidence: a video of every page of a @ui test (support/evidence.ts attaches it after the test).
    ...(capturesVisuals(test.info()) ? { recordVideo: { dir: test.info().outputPath('videos'), size: { width: 1280, height: 720 } } } : {}),
  });
  await trackContext(context);
  return { context, page: await context.newPage(), ip, appUrl, headers };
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
export async function finishSignIn(page: Page, email: string, appUrl: string = APP_URL): Promise<void> {
  const appOrigin = new URL(appUrl).origin;
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  try {
    await page.waitForURL((u) => u.origin === appOrigin && !u.searchParams.has('code'), { timeout: 15_000 });
  } catch {
    throw new Error(`The provider sent the browser back, but the app didn't finish sign-in (browser is at ${where(page.url())})`);
  }
}

/** An API client with the visitor's cookies, entry point and headers. */
export async function apiClientFor(visitor: Visitor): Promise<ApiClient> {
  const { cookies } = await visitor.context.storageState();
  return ApiClient.create(visitor.ip, cookies, { baseURL: visitor.appUrl, headers: visitor.headers });
}

/** Signs a (new or returning) user in, and returns their session and account ID from GET /api/me. */
export async function signIn(
  browser: Browser,
  options: { provider?: Provider; email?: string } & VisitorOptions = {},
): Promise<Session> {
  const provider = options.provider ?? 'google';
  const email = options.email ?? newEmail(provider);
  const visitor = await newVisitor(browser, options);
  await startSignIn(visitor.page, provider);
  await finishSignIn(visitor.page, email, visitor.appUrl);
  const { cookies } = await visitor.context.storageState();
  const api = await apiClientFor(visitor);
  const me = await api.me();
  const id = (me.json as { id?: unknown } | undefined)?.id;
  if (me.status !== 200 || typeof id !== 'string') {
    throw new Error(`Signed in at the provider, but GET /api/me returned ${describe(me)}`);
  }
  return { id, email, provider, ip: visitor.ip, visitor, api, cookies };
}

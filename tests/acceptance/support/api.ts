// HTTP client for the app's API. Every response it receives is checked for
// "sk-ant-": no response may ever contain a key (SPEC.md, "Handling rules").
import { request, type APIRequestContext } from '@playwright/test';
import { APP_URL } from './env.ts';
import { recordCall } from './evidence.ts';

export type Cookie = Awaited<ReturnType<APIRequestContext['storageState']>>['cookies'][number];

export interface ApiResult {
  status: number;
  text: string;
  json: unknown;
  contentType: string;
  setCookie: string[];
  /** Response headers, lower-case names. */
  headers: Record<string, string>;
}

export class KeyLeakError extends Error {}

/** Fails if any part of the response (status line aside) contains "sk-ant-". */
export function assertNoKeyIn(where: string, text: string, headers: Record<string, string>): void {
  if (text.includes('sk-ant-')) throw new KeyLeakError(`The response body of ${where} contains "sk-ant-"`);
  for (const [name, value] of Object.entries(headers)) {
    if (value.includes('sk-ant-')) throw new KeyLeakError(`The ${name} header of ${where} contains "sk-ant-"`);
  }
}

export class ApiClient {
  private constructor(
    private readonly ctx: APIRequestContext,
    readonly ip: string,
    private readonly sentHeaders: Record<string, string>,
  ) {}

  /** A client with the given cookies (none: anonymous), calling from the given client IP. */
  static async create(
    ip: string,
    cookies: Cookie[] = [],
    options: { baseURL?: string; headers?: Record<string, string> } = {},
  ): Promise<ApiClient> {
    const extraHTTPHeaders = { 'X-Test-Client-Ip': ip, ...options.headers };
    const ctx = await request.newContext({
      baseURL: options.baseURL ?? APP_URL,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders,
      storageState: { cookies, origins: [] },
    });
    return new ApiClient(ctx, ip, extraHTTPHeaders);
  }

  async call(method: string, path: string, body?: unknown): Promise<ApiResult> {
    const res = await this.ctx.fetch(path, {
      method,
      maxRedirects: 0,
      failOnStatusCode: false,
      ...(body === undefined ? {} : { data: body, headers: { 'content-type': 'application/json' } }),
    });
    const text = await res.text();
    const headers = res.headers();
    recordCall({
      method,
      url: res.url(),
      requestHeaders: { ...this.sentHeaders, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      requestBody: body,
      status: res.status(),
      responseHeaders: headers,
      responseBody: text,
    });
    assertNoKeyIn(`${method} ${path}`, text, headers);
    let json: unknown = undefined;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    const setCookie = res
      .headersArray()
      .filter((h) => h.name.toLowerCase() === 'set-cookie')
      .map((h) => h.value);
    return { status: res.status(), text, json, contentType: headers['content-type'] ?? '', setCookie, headers };
  }

  me() {
    return this.call('GET', '/api/me');
  }
  signOut() {
    return this.call('POST', '/api/auth/signout');
  }
  getKey(accountId: string) {
    return this.call('GET', `/api/accounts/${accountId}/api-key`);
  }
  putKey(accountId: string, keyOrBody: string | Record<string, unknown>) {
    return this.call('PUT', `/api/accounts/${accountId}/api-key`, typeof keyOrBody === 'string' ? { key: keyOrBody } : keyOrBody);
  }
  deleteKey(accountId: string) {
    return this.call('DELETE', `/api/accounts/${accountId}/api-key`);
  }

  async dispose(): Promise<void> {
    await this.ctx.dispose();
  }
}

/** Short description of a response for failure messages: status, type and the start of the body. */
export function describe(res: ApiResult): string {
  const body = res.text.replace(/\s+/g, ' ').slice(0, 120);
  return `${res.status} ${res.contentType.split(';')[0] || '(no content type)'}${body ? `: ${body}` : ''}`;
}

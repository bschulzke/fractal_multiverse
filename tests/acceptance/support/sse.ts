// A server-sent events client for GET /api/trees/{treeId}/events, over the
// same entry point as the API client (Caddy, https://localhost), with a
// session's cookies and its client IP. The stream is recorded in the test's
// transcript (redacted like every other call), and any "sk-ant-" in it fails
// the test: no event may ever carry a key.
import https from 'node:https';
import { KeyLeakError, type Cookie } from './api.ts';
import { caddyRootCertificate } from './compose.ts';
import { APP_URL } from './env.ts';
import { recordCall } from './evidence.ts';

export interface SseEvent {
  event: string;
  data: string;
  /** data parsed as JSON, or undefined if it isn't JSON. */
  json: unknown;
}

export class EventStream {
  readonly events: SseEvent[] = [];
  raw = '';
  private ended = false;
  private buffer = '';

  private constructor(
    readonly status: number,
    readonly headers: Record<string, string>,
    private readonly req: import('node:http').ClientRequest,
    private readonly url: string,
    private readonly ip: string,
  ) {}

  /**
   * Opens the stream and resolves once the response headers arrive (or with
   * status 0 if none arrive within the timeout). A non-200 response's body is
   * read in full.
   */
  static async open(path: string, auth: { ip: string; cookies: Cookie[] }, timeoutMs = 15_000): Promise<EventStream> {
    const url = new URL(path, APP_URL);
    const cookie = auth.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const ca = await caddyRootCertificate(); // Caddy serves localhost from its own internal CA
    return new Promise((resolve, reject) => {
      const req = https.request(url, {
        method: 'GET',
        ca,
        headers: { accept: 'text/event-stream', 'X-Test-Client-Ip': auth.ip, ...(cookie ? { cookie } : {}) },
      });
      const timer = setTimeout(() => {
        req.destroy();
        const s = new EventStream(0, {}, req, url.href, auth.ip);
        s.ended = true;
        resolve(s);
      }, timeoutMs);
      req.on('response', (res) => {
        clearTimeout(timer);
        const headers = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v ?? '')]));
        const stream = new EventStream(res.statusCode ?? 0, headers, req, url.href, auth.ip);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => stream.push(chunk));
        res.on('end', () => (stream.ended = true));
        res.on('error', () => (stream.ended = true));
        if (stream.status !== 200) {
          res.on('end', () => resolve(stream));
        } else resolve(stream);
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      req.end();
    });
  }

  private push(chunk: string) {
    this.raw += chunk;
    this.buffer += chunk.replace(/\r\n/g, '\n');
    let at: number;
    while ((at = this.buffer.indexOf('\n\n')) >= 0) {
      const block = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith(':')) continue; // a comment (keep-alive)
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
      if (data.length === 0) continue;
      const text = data.join('\n');
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      this.events.push({ event, data: text, json });
    }
  }

  /** Fails if anything the stream sent contains "sk-ant-". */
  checkNoKey(): void {
    if (this.raw.includes('sk-ant-')) throw new KeyLeakError(`The event stream ${new URL(this.url).pathname} contains "sk-ant-"`);
    for (const [name, value] of Object.entries(this.headers)) {
      if (value.includes('sk-ant-')) throw new KeyLeakError(`The ${name} header of the event stream contains "sk-ant-"`);
    }
  }

  /** The `node` events' data, parsed. */
  nodeEvents<T = Record<string, unknown>>(): T[] {
    return this.events.filter((e) => e.event === 'node' && e.json !== undefined).map((e) => e.json as T);
  }

  /** Waits until the condition holds over the events received so far; throws with `what` after the timeout. */
  async waitFor(done: (s: EventStream) => boolean, what: string, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!done(this)) {
      this.checkNoKey();
      if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs / 1000} s waiting for ${what} on the event stream (${this.events.length} events so far)`);
      if (this.ended) throw new Error(`The event stream ended before ${what} (${this.events.length} events)`);
      await new Promise((r) => setTimeout(r, 100));
    }
    this.checkNoKey();
  }

  /** Closes the stream and records it in the test's transcript. */
  close(): void {
    this.req.destroy();
    recordCall({
      method: 'GET',
      url: this.url,
      requestHeaders: { accept: 'text/event-stream', 'x-test-client-ip': this.ip },
      requestBody: undefined,
      status: this.status,
      responseHeaders: this.headers,
      responseBody: this.raw,
    });
    this.checkNoKey();
  }
}

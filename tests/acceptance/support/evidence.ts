// Evidence capture (docs/verification.md, section 4). For every test, the
// evidence page gets a video and final screenshots of every browser page the
// test opened, and a transcript of every API call it made. Nothing here is
// published directly: tools/evidence/gate.mjs scans it all first.
//
// Masking: every browser context gets support/mask.css injected into every
// page, so elements marked data-sensitive are unreadable in screenshots and
// videos alike.
// Transcripts keep only allowlisted headers (never cookies or credentials),
// and redact anything that looks like an Anthropic key, fixtures included.
import { readFileSync, writeFileSync } from 'node:fs';
import type { BrowserContext, TestInfo } from '@playwright/test';

export const MASK_CSS = readFileSync(new URL('./mask.css', import.meta.url), 'utf8');
/** The page script that applies MASK_CSS (support/mask.js), ready for addInitScript. */
export const MASK_SCRIPT = `${readFileSync(new URL('./mask.js', import.meta.url), 'utf8')}\n__evidenceMask(${JSON.stringify(MASK_CSS)});`;

const REQUEST_HEADERS = new Set(['content-type', 'accept', 'x-test-client-ip', 'x-forwarded-for', 'x-real-ip', 'forwarded']);
const RESPONSE_HEADERS = new Set(['content-type', 'content-length', 'location', 'cache-control', 'retry-after']);
const BODY_LIMIT = 4_000;

/** Replaces every Anthropic-key-shaped string, fixtures included. */
export function redact(text: string): string {
  return text.replace(/sk-ant-[A-Za-z0-9_-]*/g, 'sk-ant-[REDACTED]');
}

function pick(headers: Record<string, string>, allowed: Set<string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => allowed.has(k.toLowerCase())));
}

function body(value: unknown): string {
  if (value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const redacted = redact(text);
  return redacted.length > BODY_LIMIT ? `${redacted.slice(0, BODY_LIMIT)}… (${redacted.length - BODY_LIMIT} more characters)` : redacted;
}

export interface TranscriptEntry {
  at: string;
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody: string;
  status: number;
  responseHeaders: Record<string, string>;
  responseBody: string;
}

// One test runs at a time per worker process, so per-test state can live here.
let contexts: BrowserContext[] = [];
let transcript: TranscriptEntry[] = [];

/** Called by newVisitor for every browser context a test opens. */
export async function trackContext(context: BrowserContext): Promise<void> {
  await context.addInitScript({ content: MASK_SCRIPT });
  contexts.push(context);
}

/** Called by ApiClient for every request it makes. */
export function recordCall(entry: {
  method: string;
  url: string;
  requestHeaders: Record<string, string>;
  requestBody: unknown;
  status: number;
  responseHeaders: Record<string, string>;
  responseBody: string;
}): void {
  transcript.push({
    at: new Date().toISOString(),
    method: entry.method,
    url: redact(entry.url),
    requestHeaders: pick(entry.requestHeaders, REQUEST_HEADERS),
    requestBody: body(entry.requestBody),
    status: entry.status,
    responseHeaders: pick(entry.responseHeaders, RESPONSE_HEADERS),
    responseBody: body(entry.responseBody),
  });
}

export function startTest(): void {
  contexts = [];
  transcript = [];
}

/**
 * After a test: final screenshot of every open page, then close every context
 * (which finishes its videos), then attach screenshots, videos and the transcript.
 * Never fails the test: evidence problems are reported in the test's output.
 */
export async function finishTest(testInfo: TestInfo): Promise<void> {
  const owned = contexts;
  const calls = transcript;
  contexts = [];
  transcript = [];
  let n = 0;
  for (const context of owned) {
    const numbered = context.pages().map((page) => ({ page, n: ++n }));
    for (const { page, n: i } of numbered) {
      try {
        if (!page.isClosed()) {
          const path = testInfo.outputPath(`screen-${i}.png`);
          await page.screenshot({ path, fullPage: true, timeout: 10_000 });
          await testInfo.attach(`screenshot ${i}: ${redact(page.url())}`, { path, contentType: 'image/png' });
        }
      } catch (e) {
        console.warn(`evidence: no screenshot of page ${i}: ${(e as Error).message}`);
      }
    }
    try {
      await context.close(); // finishes writing the videos
    } catch {
      // already closed
    }
    for (const { page, n: i } of numbered) {
      try {
        const path = await page.video()?.path();
        if (path) await testInfo.attach(`video ${i}`, { path, contentType: 'video/webm' });
      } catch (e) {
        console.warn(`evidence: no video of page ${i}: ${(e as Error).message}`);
      }
    }
  }
  if (calls.length > 0) {
    const path = testInfo.outputPath('transcript.json');
    writeFileSync(path, JSON.stringify(calls, null, 2));
    await testInfo.attach('transcript', { path, contentType: 'application/json' });
  }
}

// Makes the publishing gate's canary (docs/verification.md, section 4):
// realistic, freshly generated fake Anthropic keys, rendered the way a real
// leak would appear in evidence. tools/evidence/gate.mjs --self-test must
// catch every visible key in the screenshot and the video, and the first one
// in the transcript, and must NOT be able to read the key inside a
// data-sensitive element, which is masked by support/mask.css exactly as in
// the acceptance tests.
//
// There are several visible keys, at the sizes evidence shows text, because OCR
// misreads a few characters of each key and a rule that can't cope fails on
// some keys and not others: with one key, the canary caught that only about 1
// run in 14.
//
// Usage: node scripts/gate-canary.mjs <output-dir>
import { chromium } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const out = resolve(process.argv[2] ?? 'gate-canary');
mkdirSync(out, { recursive: true });

// Same shape as a real key; generated per run, so no key-like string is ever committed.
const fakeKey = () => `sk-ant-api03-${randomBytes(72).toString('base64url').slice(0, 93)}AA`;
// Unset sizes are <code>'s default (13px with a 16px page).
const sizes = ['', '', '12px', '12px', '14px', '16px'];
const visible = sizes.map(fakeKey);
const masked = fakeKey();
const knownSecret = randomBytes(24).toString('hex');
const css = readFileSync(new URL('../support/mask.css', import.meta.url), 'utf8');

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1280, height: 720 },
  recordVideo: { dir: join(out, 'tmp-video'), size: { width: 1280, height: 720 } },
});
// The same mask, injected the same way, as in the acceptance tests (support/evidence.ts).
await context.addInitScript({ content: `${readFileSync(new URL('../support/mask.js', import.meta.url), 'utf8')}\n__evidenceMask(${JSON.stringify(css)});` });
const page = await context.newPage();
// Served by navigation, like the app's pages (setContent would bypass init scripts).
await page.route('https://canary.test/', (route) =>
  route.fulfill({ contentType: 'text/html', body: `<!doctype html><body style="font-family:system-ui,sans-serif;font-size:16px;padding:24px">
  <h1>Publishing gate canary</h1>
  <div id="leaks"></div>
  <label>Masked key <input data-sensitive style="width:900px;font-size:16px" value="${masked}"></label>
  <p data-sensitive>${masked}</p>
  <script>
    // The keys appear after 1.5 s on an otherwise unchanged page: the gate
    // drops repeated video frames, and must not drop the one that shows them.
    setTimeout(() => {
      ${JSON.stringify(visible)}.forEach((key, i) => {
        const p = document.createElement('p');
        const code = document.createElement('code');
        code.textContent = key;
        code.style.fontSize = ${JSON.stringify(sizes)}[i];
        p.append('Leaked key: ', code);
        document.getElementById('leaks').append(p);
      });
    }, 1500);
  </script>
</body>` }),
);
await page.goto('https://canary.test/');
await page.waitForTimeout(4_000); // 1.5 s without the keys, then 2.5 s with them
await page.screenshot({ path: join(out, 'canary.png'), fullPage: true });
const video = await page.video().path();
await context.close();
await browser.close();
renameSync(video, join(out, 'canary.webm'));
rmSync(join(out, 'tmp-video'), { recursive: true, force: true });

// A transcript that a broken redactor let a key through.
writeFileSync(join(out, 'canary-transcript.json'), JSON.stringify([{ method: 'PUT', url: '/api/accounts/x/api-key', requestBody: JSON.stringify({ key: visible[0] }) }], null, 2));
// A page that leaked one of this run's real secrets (e.g. the database password).
writeFileSync(join(out, 'canary-known-secret.html'), `<p>Connection: db password is ${knownSecret}</p>`);
// What the gate's self-test checks for. Not part of the scanned files.
writeFileSync(join(out, 'expect.json'), JSON.stringify({ visible, masked, knownSecret }));
console.log(`Canary written to ${out}`);

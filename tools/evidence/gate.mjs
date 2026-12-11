// The publishing gate (docs/verification.md, section 4). Nothing is published
// until this passes on every file that would be published.
//
//   node tools/evidence/gate.mjs <site-dir>
//       Scans every file: text files directly; screenshots and video frames
//       (one per second) through OCR. Exits 1 on any finding.
//       GATE_KNOWN_SECRETS_FILE: a .env file whose values must not appear anywhere.
//
//   node tools/evidence/gate.mjs --self-test <canary-dir>
//       Proves the gate can see: every visible key of the canary
//       (tests/acceptance/scripts/gate-canary.mjs) must be caught in its
//       screenshot and its video, the first in its transcript, the known
//       secret must be caught, and the masked key must be unreadable.
//
// Needs `tesseract` and `ffmpeg` on PATH.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { extname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { scanText, secretsFromEnvFile } from './rules.mjs';

const exec = promisify(execFile);
// One thread per tesseract process: the gate already runs several at once,
// and OpenMP threads fighting over the cores can slow OCR to a crawl.
// Every process has a time limit, so a hang fails the gate instead of stalling it.
const run = (cmd, args, timeout) =>
  exec(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout, killSignal: 'SIGKILL', env: { ...process.env, OMP_THREAD_LIMIT: '1' } });
const TEXT = new Set(['.html', '.htm', '.json', '.txt', '.md', '.css', '.js', '.mjs', '.svg', '.xml', '.csv', '.log']);
const IMAGE = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const VIDEO = new Set(['.webm', '.mp4']);

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

// Identical images (the same page captured twice, unchanged frames across
// videos) are read once.
const ocrCache = new Map();
async function ocr(image) {
  const hash = createHash('sha256').update(readFileSync(image)).digest('hex');
  if (!ocrCache.has(hash)) ocrCache.set(hash, run('tesseract', [image, 'stdout', '--psm', '11'], 120_000).then((r) => r.stdout));
  return ocrCache.get(hash);
}

/** OCR text of one frame per second of a video, as [{ frame, text }]. */
async function videoText(video) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-frames-'));
  try {
    // One frame per second, then drop frames that look the same as the last one
    // kept: a leak on a static screen still shows in the first frame of it.
    await run(
      'ffmpeg',
      ['-nostdin', '-loglevel', 'error', '-y', '-i', video, '-vf', 'fps=1,mpdecimate', '-fps_mode', 'vfr', join(dir, 'f-%04d.png')],
      300_000,
    );
    const frames = readdirSync(dir).sort();
    return await Promise.all(frames.map(async (f) => ({ frame: f, text: await ocr(join(dir, f)) })));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs async jobs a few at a time. */
async function pool(items, size, fn) {
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) {
        const item = items[i++];
        out.push(await fn(item));
      }
    }),
  );
  return out;
}

/** Every finding in one file, plus what was read from it (for the self-test). */
async function scanFile(path, root, knownSecrets) {
  const ext = extname(path).toLowerCase();
  const source = relative(root, path);
  if (TEXT.has(ext) || ext === '') {
    const text = readFileSync(path, 'utf8');
    return { source, kind: 'text', texts: [text], findings: scanText(text, { source, knownSecrets }) };
  }
  if (IMAGE.has(ext)) {
    const text = await ocr(path);
    return { source, kind: 'image', texts: [text], findings: scanText(text, { source, ocr: true, knownSecrets }) };
  }
  if (VIDEO.has(ext)) {
    const frames = await videoText(path);
    const findings = frames.flatMap(({ frame, text }) => scanText(text, { source: `${source} (${frame})`, ocr: true, knownSecrets }));
    return { source, kind: 'video', texts: frames.map((f) => f.text), findings };
  }
  // Unknown types can't be checked, so they can't be published.
  return { source, kind: 'unknown', texts: [], findings: [{ source, rule: 'unknown-file-type', what: `a file type the gate can't read (${ext || 'none'})`, hint: '' }] };
}

export async function scanDir(root, knownSecrets = [], exclude = [], { log = () => {} } = {}) {
  const files = walk(root).filter((p) => statSync(p).size > 0 && !exclude.includes(relative(root, p)));
  const started = Date.now();
  let done = 0;
  return pool(files, Math.max(2, availableParallelism()), async (p) => {
    const t = Date.now();
    const result = await scanFile(p, root, knownSecrets);
    result.ms = Date.now() - t;
    if (++done % 25 === 0 || done === files.length) log(`  ${done}/${files.length} files scanned (${((Date.now() - started) / 1000).toFixed(0)} s)`);
    return result;
  });
}

async function selfTest(dir) {
  const expect = JSON.parse(readFileSync(join(dir, 'expect.json'), 'utf8'));
  const results = await scanDir(dir, [expect.knownSecret], ['expect.json']);
  const by = (name) => results.find((r) => r.source === name);
  const caught = (name, rule = 'anthropic-key') => (by(name)?.findings ?? []).some((f) => f.rule === rule);
  // The masked key must be unreadable. OCR never reproduces a long key exactly,
  // so count how many 6-character fragments of each key it read. The visible
  // key is the control: OCR must read plenty of its fragments, or this proves
  // nothing. The masked key must have none.
  const fragmentsIn = (text, key) => {
    const squashed = text.replace(/\s+/g, '');
    const body = key.slice('sk-ant-api03-'.length);
    let n = 0;
    for (let i = 0; i + 6 <= body.length; i += 3) if (squashed.includes(body.slice(i, i + 6))) n++;
    return n;
  };
  const ocrText = results.filter((r) => r.kind !== 'text').flatMap((r) => r.texts).join('\n');
  const visible = expect.visible;
  // The control is the first visible key, at <code>'s default size like the canary's only key before.
  const visibleRead = fragmentsIn(ocrText, visible[0]);
  const maskedRead = fragmentsIn(ocrText, expect.masked);
  console.log(`OCR read ${visibleRead} fragments of the first visible key and ${maskedRead} of the masked key.`);
  // Each visible key must be caught, not just one of them: OCR misreads
  // different characters of each key. A key's line is the line of OCR text
  // (in any frame, for a video) that holds most of its fragments, and that
  // line alone must be a finding.
  const keysCaught = (name) => {
    const texts = by(name)?.texts ?? [];
    return visible.filter((key) =>
      texts.some((text) => {
        let line = '';
        let most = 0;
        for (const l of text.split('\n')) {
          const n = fragmentsIn(l, key);
          if (n > most) [line, most] = [l, n];
        }
        return most > 0 && scanText(line, { source: name, ocr: true }).some((f) => f.rule === 'anthropic-key');
      }),
    ).length;
  };
  const inShot = keysCaught('canary.png');
  const inVideo = keysCaught('canary.webm');
  const checks = [
    [`every leaked key in the screenshot (${inShot} of ${visible.length})`, inShot === visible.length],
    [`every leaked key in the video (${inVideo} of ${visible.length})`, inVideo === visible.length],
    ['the leaked key in the transcript', caught('canary-transcript.json')],
    ["this run's known secret", caught('canary-known-secret.html', 'known-secret')],
    ['OCR reads the first visible key (control for the next check)', visibleRead >= 5],
    ['the masked key is unreadable', maskedRead === 0],
  ];
  for (const [what, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (checks.some(([, ok]) => !ok)) {
    console.error('The publishing gate failed its self-test, so it can\'t be trusted to block a leak. Nothing will be published.');
    process.exit(1);
  }
  console.log('Self-test passed: the gate catches every planted leak, and masking hides the masked key.');
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === '--self-test') return selfTest(args[1]);
  const root = args[0];
  if (!root) throw new Error('usage: gate.mjs <site-dir> | --self-test <canary-dir>');
  const known = process.env.GATE_KNOWN_SECRETS_FILE ? secretsFromEnvFile(readFileSync(process.env.GATE_KNOWN_SECRETS_FILE, 'utf8')) : [];
  const started = Date.now();
  const results = await scanDir(root, known, [], { log: (m) => console.log(m) });
  const findings = results.flatMap((r) => r.findings);
  const counts = results.reduce((c, r) => ({ ...c, [r.kind]: (c[r.kind] ?? 0) + 1 }), {});
  const frames = results.filter((r) => r.kind === 'video').reduce((n, r) => n + r.texts.length, 0);
  console.log(
    `Scanned ${results.length} files (${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}; ${frames} distinct video frames) in ${((Date.now() - started) / 1000).toFixed(0)} s; ${known.length} known secrets checked.`,
  );
  const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5);
  console.log(`Slowest: ${slowest.map((r) => `${r.source} ${(r.ms / 1000).toFixed(1)} s`).join('; ')}`);
  if (findings.length) {
    for (const f of findings) console.error(`BLOCKED ${f.source}: ${f.what} [${f.rule}] ${f.hint}`);
    console.error(`${findings.length} finding(s). Nothing will be published.`);
    process.exit(1);
  }
  console.log('No findings: safe to publish.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

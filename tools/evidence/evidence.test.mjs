// Run with: node --test tools/evidence/
// Secret-shaped strings are assembled at runtime, so the repo's own secret
// scanning never sees one in this file.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { hint, scanText, secretsFromEnvFile } from './rules.mjs';
import { build, collectTests } from './build.mjs';
import { indexHtml } from './index.mjs';
import { scanDir } from './gate.mjs';

const realKey = () => ['sk', 'ant', 'api03', randomBytes(72).toString('base64url').slice(0, 93) + 'AA'].join('-');
const rules = (text, opts = {}) => scanText(text, { source: 't', ...opts }).map((f) => f.rule);

describe('rules', () => {
  test('an Anthropic key is caught, in files and in OCR text', () => {
    assert.deepEqual(rules(`key: ${realKey()}`), ['anthropic-key']);
    assert.deepEqual(rules(`key: ${realKey()}`, { ocr: true }), ['anthropic-key']);
  });

  test('OCR-mangled keys are still caught (spaces, odd dashes, case)', () => {
    const body = randomBytes(30).toString('base64url');
    for (const mangled of [`sk - ant - api03-${body}`, `Sk–ant—api03 ${body}`, `sk_ant_api03-${body.slice(0, 5)} ${body.slice(5)}`]) {
      assert.deepEqual(rules(mangled, { ocr: true }), ['anthropic-key'], mangled);
    }
  });

  // What tesseract 5.3.4 (`--psm 11`, as the gate runs it) read from canary-style
  // screenshots of four freshly generated fake keys, after the "api03-" part.
  // Each has one symbol misread in the first two random characters (# for f,
  // ¥ for Y or f, £ for E), which the exact-text pattern can't get past. The
  // canary failed this way in 5 of 71 CI runs between Dec 9 and Dec 11.
  const missedBefore = [
    'P#3s3oRRISAyFB1boK- ymxu9c9_h79j SBWXAFY784VbYGGSdSntaz9sk3-9dH-gycocUpAV66SgPsHlpEEaJ62t repTtNAA',
    'j¥0G-o88DyQt4rrn3-_PHNJ-JvYBHBXWyLU-ZM4tGA9db tMtkXZSXAZGQWSQL pki j LqxviD5290 j s20w4S.IFnPwZaumtAA',
    '£97tRSSZ6hkWipFbjmTRNWQ6ésm_LMt7GvuvHgV2c39Z188EwfneCJV_IZ4saquu99ESy8-wtLKHFSUN-jBKkLmcHAr2ArAA',
    'L¥QF2TVANOT9mkhG0e91F64iV7cU6T fd1waanPTO7 qcOdQFF17BQ6uonJALg93fRIKYs j4zqnkn7L7qlnG1rCHPItpuOUAA',
  ];
  const prefix = ['sk', 'ant', 'api03', ''].join('-');

  test('keys that OCR actually misread in canary screenshots are caught', () => {
    for (const body of missedBefore) {
      assert.deepEqual(rules(`Leaked key: ${prefix}${body}`, { ocr: true }), ['anthropic-key'], body);
    }
  });

  test('a key is caught in OCR text when its "s" is misread or lost to the word before it', () => {
    const rest = ['ant', 'api03', randomBytes(72).toString('base64url').slice(0, 93) + 'AA'].join('-');
    for (const text of [`Leaked ke’\n\nk-${rest}`, `5k-${rest}`, `$k-${rest}`, `Key:sk-${rest}`, `keysk-${rest}`]) {
      assert.deepEqual(rules(text, { ocr: true }), ['anthropic-key'], text.slice(0, 16));
    }
    // A lone "k" counts only at the start of a word.
    assert.deepEqual(rules(`walk-${rest}`, { ocr: true }), []);
  });

  test('exact text stays strict: the same misread keys in a file are not keys', () => {
    for (const body of missedBefore) assert.deepEqual(rules(`Leaked key: ${prefix}${body}`), [], body);
  });

  test('in OCR text, a key is caught whichever one character is misread as a symbol', () => {
    const key = realKey();
    const first = 'sk-ant-'.length;
    // Punctuation can't stand for the first character (see the next test), only for later ones.
    const symbols = ['#', '¥', '£', 'é', '§', '|', '°', '«', '@', '%'];
    const punctuation = ['.', ',', '(', ':', '"'];
    for (const junk of [...symbols, ...punctuation]) {
      for (let i = punctuation.includes(junk) ? first + 1 : first; i < key.length; i++) {
        const misread = key.slice(0, i) + junk + key.slice(i + 1);
        assert.deepEqual(rules(misread, { ocr: true }), ['anthropic-key'], `${junk} at ${i}`);
      }
    }
  });

  test('in OCR text, fixtures, redacted keys, hints and prose about the prefix are allowed', () => {
    for (const ok of [
      'sk-ant-FIXTURE-abc123def456',
      'sk - ant - FIXTURE - abc123def456',
      'sk-ant-[REDACTED]',
      'Key on file: sk-ant…AA',
      'Key on file: sk-ant-...wxyzAA',
      'no app log line contains "sk-ant-" after every kind of key operation',
      'the prefix sk-ant- alone',
    ]) {
      assert.deepEqual(rules(ok, { ocr: true }), [], ok);
    }
  });

  test('fixture keys and redacted keys are allowed, however they are separated', () => {
    for (const ok of ['sk-ant-FIXTURE-abc123def456', 'sk-ant-[REDACTED]', 'sk - ant - FIXTURE - abc123def456', 'the prefix sk-ant- alone']) {
      assert.deepEqual(rules(ok), [], ok);
    }
  });

  test('emails: example.test is allowed, anything else is caught, but only in exact text', () => {
    assert.deepEqual(rules('alice@example.test and bob+x@example.test'), []);
    assert.deepEqual(rules(['someone', 'gmail.com'].join('@')), ['email']);
    assert.deepEqual(rules(['someone', 'gmail.com'].join('@'), { ocr: true }), []);
  });

  test('tokens, private keys, AWS keys and connection strings are caught', () => {
    const b64 = (n) => randomBytes(n).toString('base64url');
    assert.deepEqual(rules(`${'ey'}J${b64(20)}.${'ey'}J${b64(30)}.${b64(30)}`), ['jwt']);
    assert.deepEqual(rules(`${'gh'}p_${'a1B2'.repeat(9)}`), ['github-token']);
    assert.deepEqual(rules(`-----BEGIN ${'RSA PRIVATE'} KEY-----`), ['private-key']);
    assert.deepEqual(rules(`${'AK'}IA${'ABCDEFGHIJKLMNOP'}`), ['aws-key']);
    assert.deepEqual(rules('Host=db;Database=fm;Username=fm;Password=hunter2hunter2'), ['connection-string']);
    assert.deepEqual(rules(`postgres://fm:${'pw' + 'pw1234'}@db:5432/fm`), ['connection-string']);
  });

  test("this run's known secrets are caught anywhere, OCR included", () => {
    const secret = randomBytes(24).toString('hex');
    assert.deepEqual(rules(`x ${secret} y`, { knownSecrets: [secret] }), ['known-secret']);
    assert.deepEqual(rules(`x ${secret} y`, { ocr: true, knownSecrets: [secret] }), ['known-secret']);
    assert.deepEqual(rules('nothing here', { knownSecrets: [secret] }), []);
  });

  test('secretsFromEnvFile reads secret-named variables only (8+ characters), not settings like SITE_ADDRESS', () => {
    const pw = randomBytes(12).toString('hex');
    const hmac = randomBytes(16).toString('hex');
    const env = [`POSTGRES_${'PASSWORD'}=${pw}`, 'SITE_ADDRESS=localhost', '# NOT_A_SECRET=commentvalue', `API_KEY_HMAC_${'SECRET'}="${hmac}"`, `SHORT_${'TOKEN'}=abc`].join('\n');
    assert.deepEqual(secretsFromEnvFile(env), [pw, hmac]);
  });

  test('the report never repeats a finding in full', () => {
    const key = realKey();
    const h = hint(key);
    assert.ok(!h.includes(key.slice(8, 30)), h);
    assert.match(h, /^sk-ant…AA \(\d+ chars\)$/);
  });
});

describe('gate.scanDir (text files; images and videos need tesseract and ffmpeg)', () => {
  test('finds a key in a nested text file, and rejects file types it cannot read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-test-'));
    mkdirSync(join(dir, 'a'));
    writeFileSync(join(dir, 'index.html'), '<p>clean</p>');
    writeFileSync(join(dir, 'a', 't.json'), JSON.stringify({ body: realKey() }));
    writeFileSync(join(dir, 'a', 'blob.bin'), 'x');
    const findings = (await scanDir(dir)).flatMap((r) => r.findings).map((f) => `${f.source}:${f.rule}`).sort();
    assert.deepEqual(findings, ['a/blob.bin:unknown-file-type', 'a/t.json:anthropic-key']);
  });
});

describe('build', () => {
  const fixture = () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-test-'));
    const results = join(dir, 'results');
    mkdirSync(results);
    const shot = join(dir, 'shot.png');
    writeFileSync(shot, 'png');
    const transcript = join(dir, 'transcript.json');
    writeFileSync(transcript, JSON.stringify([{ method: 'GET', url: 'https://localhost/api/me', requestHeaders: {}, requestBody: '', status: 200, responseHeaders: { 'content-type': 'application/json' }, responseBody: '{"id":"<b>x</b>"}' }]));
    const report = {
      suites: [
        {
          specs: [
            { file: 'a.spec.ts', title: 'passes <script>alert(1)</script>', tests: [{ projectName: 'stack', status: 'expected', results: [{ duration: 1200, attachments: [{ name: 'screenshot 1', contentType: 'image/png', path: shot }, { name: 'transcript', contentType: 'application/json', path: transcript }] }] }] },
          ],
          suites: [{ specs: [{ file: 'b.spec.ts', title: 'fails', tests: [{ status: 'unexpected', results: [{ duration: 10, errors: [{ message: '\x1b[31mError: boom\x1b[0m\n  at x' }], attachments: [] }] }] }] }],
        },
      ],
    };
    writeFileSync(join(results, 'stack.json'), JSON.stringify(report));
    return { dir, results, report };
  };

  test('collects every test, nested suites included, with pass/fail and the error', () => {
    const tests = collectTests(fixture().report, 'stack');
    assert.deepEqual(tests.map((t) => [t.title, t.status]), [['passes <script>alert(1)</script>', 'pass'], ['fails', 'fail']]);
    assert.equal(tests[1].error, 'Error: boom\n  at x');
  });

  test('writes an escaped page, copies attachments and writes meta.json', () => {
    const { dir, results } = fixture();
    const out = join(dir, 'site');
    build(results, out, { EVIDENCE_PR: '7', EVIDENCE_SHA: 'abcdef1234567', EVIDENCE_RUN_URL: 'https://example.test/run' });
    const html = readFileSync(join(out, 'index.html'), 'utf8');
    assert.ok(!html.includes('<script>'), 'test titles are escaped');
    assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'), 'transcript bodies are escaped');
    assert.ok(html.includes('1 of 2 tests passed'));
    assert.ok(existsSync(join(out, 'a', '1-1.png')));
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'meta.json'), 'utf8')).pr, 7);
  });

  test('the root index lists PR folders, newest first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'index-test-'));
    for (const n of [3, 12]) {
      mkdirSync(join(dir, `pr-${n}`));
      writeFileSync(join(dir, `pr-${n}`, 'meta.json'), JSON.stringify({ passed: 1, total: 2, sha: 'abc1234', builtAt: 't' }));
    }
    mkdirSync(join(dir, 'not-a-pr'));
    const html = indexHtml(dir);
    assert.ok(html.indexOf('PR #12') < html.indexOf('PR #3'));
    assert.ok(!html.includes('not-a-pr'));
  });

  test('the root index lists master first, when it has a page', () => {
    const dir = mkdtempSync(join(tmpdir(), 'index-test-'));
    for (const folder of ['pr-5', 'master']) {
      mkdirSync(join(dir, folder));
      writeFileSync(join(dir, folder, 'meta.json'), JSON.stringify({ passed: 2, total: 2, sha: 'def5678', builtAt: 't' }));
    }
    const html = indexHtml(dir);
    assert.match(html, /<a href="master\/">master \(the latest merge\)<\/a>: 2 of 2 passed/);
    assert.ok(html.indexOf('master (the latest merge)') < html.indexOf('PR #5'));
  });

  test('a page built for a push to master says so, and a PR number wins over a branch', () => {
    const out = mkdtempSync(join(tmpdir(), 'build-branch-'));
    build(mkdtempSync(join(tmpdir(), 'no-results-')), out, { EVIDENCE_BRANCH: 'master' });
    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /<title>Evidence for master<\/title>/);
    const out2 = mkdtempSync(join(tmpdir(), 'build-branch-'));
    build(mkdtempSync(join(tmpdir(), 'no-results-')), out2, { EVIDENCE_PR: '9', EVIDENCE_BRANCH: 'master' });
    assert.match(readFileSync(join(out2, 'index.html'), 'utf8'), /<title>Evidence for PR #9<\/title>/);
  });
});

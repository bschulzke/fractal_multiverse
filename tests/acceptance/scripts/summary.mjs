// Writes a pass/fail table of the Playwright run (results/results.json) as
// Markdown, to $GITHUB_STEP_SUMMARY in CI or to stdout. Pass/fail and the
// first line of each failure only: no screenshots, videos or traces until the
// evidence page's publishing gate exists (docs/verification.md, section 4).
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const file = new URL('../results/results.json', import.meta.url);
const out = (text) => (process.env.GITHUB_STEP_SUMMARY ? appendFileSync(process.env.GITHUB_STEP_SUMMARY, text) : process.stdout.write(text));

if (!existsSync(file)) {
  out('## Acceptance tests\n\nNo results: the suite did not run (see the job log).\n');
  process.exit(0);
}

const report = JSON.parse(readFileSync(file, 'utf8'));
const rows = [];
const cell = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\\|]/g, '\\$&').replace(/\s+/g, ' ').trim().slice(0, 500);

function walk(suite, path) {
  for (const spec of suite.specs ?? []) {
    for (const t of spec.tests ?? []) {
      const result = t.results?.at(-1);
      const status = t.status === 'expected' ? 'pass' : t.status === 'skipped' ? 'skipped' : 'FAIL';
      const reason = result?.errors?.[0]?.message ?? result?.error?.message ?? '';
      rows.push({ file: spec.file, title: spec.title, status, reason: status === 'FAIL' ? reason.split('\n').filter((l) => l.trim()).slice(0, 6).join(' / ') : '' });
    }
  }
  for (const child of suite.suites ?? []) walk(child, path);
}
for (const suite of report.suites ?? []) walk(suite, []);

const passed = rows.filter((r) => r.status === 'pass').length;
let md = `## Acceptance tests: ${passed} of ${rows.length} passed\n\n| Result | Test | File | First line of the failure |\n| --- | --- | --- | --- |\n`;
for (const r of rows) md += `| ${r.status} | ${cell(r.title)} | ${cell(r.file)} | ${cell(r.reason)} |\n`;
out(md + '\n');

// Turns Stryker's JSON report (mutation-testing-report-schema) into the
// evidence page's mutation section (docs/verification.md, section 8): the
// score per file, and every planted bug the tests didn't catch, with the line
// it changed. gate.mjs must pass on the output before it is published.
//
//   node tools/evidence/mutation.mjs <mutation-report.json> <out-dir>
//   Writes <out-dir>/index.html, and prints a Markdown summary for the job summary.
//   Env (optional): EVIDENCE_SHA, EVIDENCE_RUN_URL, MUTATION_BREAK (the threshold, for the text),
//   MUTATION_BASELINE_SHA (on an incremental PR run, the master commit whose full run results were reused)
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { esc } from './build.mjs';

const DETECTED = new Set(['Killed', 'Timeout']);
const UNDETECTED = new Set(['Survived', 'NoCoverage']);
/** The status reason mutation-baseline.mjs gives a result it copied from the last full run on master. */
export const REUSED_PREFIX = 'Reused from the full run on master';

/** Detected / (detected + undetected), as Stryker counts it; null when nothing counts. */
export function score(mutants) {
  const detected = mutants.filter((m) => DETECTED.has(m.status)).length;
  const undetected = mutants.filter((m) => UNDETECTED.has(m.status)).length;
  return { detected, undetected, total: mutants.length, score: detected + undetected === 0 ? null : (100 * detected) / (detected + undetected) };
}

/** A report path relative to the repo (Stryker writes absolute runner paths). */
export function displayPath(path, projectRoot) {
  const p = String(path).replace(/\\/g, '/');
  const root = projectRoot ? String(projectRoot).replace(/\\/g, '/').replace(/\/?$/, '/') : null;
  if (root && p.startsWith(root)) return p.slice(root.length);
  const i = p.lastIndexOf('/server/');
  return i >= 0 ? p.slice(i + 1) : p;
}

/** Per-file scores and the undetected mutants, with the original line of code. */
export function summarize(report) {
  const files = Object.entries(report.files ?? {})
    .map(([key, file]) => {
      const path = displayPath(key, report.projectRoot);
      const lines = String(file.source ?? '').split('\n');
      const mutants = file.mutants ?? [];
      const missed = mutants
        .filter((m) => UNDETECTED.has(m.status))
        .map((m) => ({
          line: m.location?.start?.line ?? 0,
          status: m.status,
          mutator: m.mutatorName ?? 'unknown',
          original: (lines[(m.location?.start?.line ?? 1) - 1] ?? '').trim(),
          replacement: m.replacement ?? '',
        }))
        .sort((a, b) => a.line - b.line);
      return { path, ...score(mutants), missed };
    })
    // Files outside the mutate list have only Ignored mutants: leave them out.
    .filter((f) => f.detected + f.undetected > 0)
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const all = Object.values(report.files ?? {}).flatMap((f) => f.mutants ?? []);
  const reused = all.filter((m) => String(m.statusReason ?? '').startsWith(REUSED_PREFIX)).length;
  return { files, total: score(all), reused };
}

const pct = (s) => (s === null ? 'n/a' : `${s.toFixed(1)}%`);

/** On an incremental run, says how many results came from master's last full run instead of this run. */
export function reuseNote(summary, meta = {}) {
  if (!summary.reused) return '';
  const at = meta.baselineSha ? ` at commit ${meta.baselineSha.slice(0, 7)}` : '';
  return `${summary.reused} of these results were reused from the last full run on master${at}, because neither their code nor the tests that cover it changed. This run tested the rest.`;
}

export function renderHtml(summary, meta = {}) {
  const rows = summary.files
    .map((f) => `<tr><td><code>${esc(f.path)}</code></td><td>${pct(f.score)}</td><td>${f.detected}</td><td>${f.undetected}</td></tr>`)
    .join('\n');
  const missed = summary.files
    .filter((f) => f.missed.length > 0)
    .map(
      (f) => `<h3><code>${esc(f.path)}</code></h3>
<table><tr><th>Line</th><th>Status</th><th>Mutation</th><th>Original line</th><th>Replaced with</th></tr>
${f.missed.map((m) => `<tr><td>${m.line}</td><td>${m.status === 'NoCoverage' ? 'No test runs this code' : 'Survived'}</td><td>${esc(m.mutator)}</td><td><code>${esc(m.original)}</code></td><td><code>${esc(m.replacement)}</code></td></tr>`).join('\n')}
</table>`,
    )
    .join('\n');
  const threshold = meta.breakAt ? ` CI fails below ${esc(meta.breakAt)}%.` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Mutation testing</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:72rem;margin:2rem auto;padding:0 1rem;line-height:1.5}table{border-collapse:collapse;margin:.5rem 0 1.5rem}td,th{border:1px solid #ccc;padding:.25rem .5rem;text-align:left;vertical-align:top}code{font-size:.85em;word-break:break-word}</style>
</head><body>
<p><a href="../">← Evidence page</a></p>
<h1>Mutation testing</h1>
<p><b>Score: ${pct(summary.total.score)}</b> (${summary.total.detected} of ${summary.total.detected + summary.total.undetected} planted bugs caught).${threshold}${meta.sha ? ` Commit <code>${esc(meta.sha.slice(0, 7))}</code>.` : ''}${meta.runUrl ? ` <a href="${esc(meta.runUrl)}">CI run</a>.` : ''}</p>
${reuseNote(summary, meta) ? `<p>${esc(reuseNote(summary, meta))}</p>\n` : ''}<p>Stryker.NET plants one small bug at a time in the risk modules (docs/verification.md, section 8) and runs the server's tests against each. A planted bug the tests catch is <i>killed</i>; one they miss <i>survived</i>, or ran in code no test reaches. The acceptance tests aren't part of this run.</p>
<h2>By file</h2>
<table><tr><th>File</th><th>Score</th><th>Caught</th><th>Missed</th></tr>
${rows}
</table>
<h2>Planted bugs the tests missed</h2>
${missed || '<p>None.</p>'}
</body></html>
`;
}

export function renderMarkdown(summary, meta = {}) {
  const lines = [
    `## Mutation testing: ${pct(summary.total.score)}`,
    '',
    `${summary.total.detected} of ${summary.total.detected + summary.total.undetected} planted bugs caught${meta.breakAt ? `; CI fails below ${meta.breakAt}%` : ''}.`,
    '',
    ...(reuseNote(summary, meta) ? [reuseNote(summary, meta), ''] : []),
    '| File | Score | Missed |',
    '| --- | --- | --- |',
    ...summary.files.map((f) => `| \`${f.path}\` | ${pct(f.score)} | ${f.undetected} |`),
  ];
  return `${lines.join('\n')}\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [reportPath, outDir] = process.argv.slice(2);
  if (!reportPath || !outDir) throw new Error('usage: mutation.mjs <mutation-report.json> <out-dir>');
  const summary = summarize(JSON.parse(readFileSync(reportPath, 'utf8')));
  const meta = {
    sha: process.env.EVIDENCE_SHA,
    runUrl: process.env.EVIDENCE_RUN_URL,
    breakAt: process.env.MUTATION_BREAK,
    baselineSha: process.env.MUTATION_BASELINE_SHA,
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'index.html'), renderHtml(summary, meta));
  console.log(renderMarkdown(summary, meta));
}

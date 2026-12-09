// Writes the evidence site's root index: one line per published PR folder,
// from each folder's meta.json (written by build.mjs, scanned by the gate).
//
//   node tools/evidence/index.mjs <pages-dir>   (prints index.html to stdout)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { esc } from './build.mjs';

export function indexHtml(dir) {
  const prs = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^pr-\d+$/.test(e.name) && existsSync(join(dir, e.name, 'meta.json')))
    .map((e) => ({ folder: e.name, ...JSON.parse(readFileSync(join(dir, e.name, 'meta.json'), 'utf8')) }))
    .sort((a, b) => Number(b.folder.slice(3)) - Number(a.folder.slice(3)));
  const rows = prs
    .map((p) => `<li><a href="${esc(p.folder)}/">PR #${esc(p.folder.slice(3))}</a>: ${esc(p.passed)} of ${esc(p.total)} passed${p.sha ? `, commit <code>${esc(String(p.sha).slice(0, 7))}</code>` : ''}, ${esc(p.builtAt)}</li>`)
    .join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Fractal Multiverse: evidence</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:48rem;margin:0 auto;padding:1rem}</style></head><body>
<h1>Evidence pages</h1><p>One page per open pull request, built by CI from the acceptance tests (docs/verification.md, section 4).</p>
<ul>${rows || '<li>None yet.</li>'}</ul></body></html>`;
}

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(indexHtml(process.argv[2] ?? '.'));

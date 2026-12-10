// Builds one PR's evidence page (docs/verification.md, section 4) from the
// acceptance suite's Playwright results and their attachments. The output is
// a self-contained folder (index.html, meta.json, a/…). gate.mjs must pass on
// it before anything is published.
//
//   node tools/evidence/build.mjs <results-dir> <out-dir>
//   Env (all optional): EVIDENCE_PR, EVIDENCE_BRANCH (a push to master), EVIDENCE_SHA, EVIDENCE_RUN_URL
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const strip = (s) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '');

/** Every test in a Playwright JSON report, in report order, with its last result. */
export function collectTests(report, project) {
  const out = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const r = t.results?.at(-1) ?? {};
        out.push({
          project: t.projectName ?? project,
          file: spec.file,
          title: spec.title,
          status: t.status === 'expected' ? 'pass' : t.status === 'skipped' ? 'skipped' : 'fail',
          duration: r.duration ?? 0,
          error: strip(r.errors?.[0]?.message ?? r.error?.message ?? '').split('\n').filter((l) => l.trim()).slice(0, 8).join('\n'),
          attachments: (r.attachments ?? []).filter((a) => a.path),
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const s of report.suites ?? []) walk(s);
  return out;
}

function transcriptHtml(path) {
  let calls;
  try {
    calls = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return '<p>Transcript unreadable.</p>';
  }
  const rows = calls
    .map(
      (c) => `<details><summary><code>${esc(c.method)} ${esc(new URL(c.url, 'https://x').pathname)}</code> → <b>${esc(c.status)}</b></summary>
<div class="call"><h4>Request</h4><pre>${esc(JSON.stringify(c.requestHeaders, null, 1))}</pre>${c.requestBody ? `<pre>${esc(c.requestBody)}</pre>` : ''}
<h4>Response</h4><pre>${esc(JSON.stringify(c.responseHeaders, null, 1))}</pre>${c.responseBody ? `<pre>${esc(c.responseBody)}</pre>` : ''}</div></details>`,
    )
    .join('\n');
  return `<h3>API calls (${calls.length})</h3>${rows}`;
}

export function build(resultsDir, outDir, env = process.env) {
  const reports = existsSync(resultsDir) ? readdirSync(resultsDir).filter((f) => f.endsWith('.json')).sort() : [];
  const tests = reports.flatMap((f) => collectTests(JSON.parse(readFileSync(join(resultsDir, f), 'utf8')), f.replace(/\.json$/, '')));
  mkdirSync(join(outDir, 'a'), { recursive: true });

  const passed = tests.filter((t) => t.status === 'pass').length;
  const meta = {
    pr: env.EVIDENCE_PR ? Number(env.EVIDENCE_PR) : null,
    branch: !env.EVIDENCE_PR && env.EVIDENCE_BRANCH ? env.EVIDENCE_BRANCH : null,
    sha: env.EVIDENCE_SHA ?? null,
    runUrl: env.EVIDENCE_RUN_URL ?? null,
    passed,
    total: tests.length,
    builtAt: new Date().toISOString(),
  };

  const sections = tests.map((t, i) => {
    const media = [];
    let transcript = '';
    for (const [j, a] of t.attachments.entries()) {
      if (!existsSync(a.path)) continue;
      const name = `${i + 1}-${j + 1}${extname(a.path)}`;
      copyFileSync(a.path, join(outDir, 'a', name));
      if (a.contentType === 'image/png') media.push(`<figure><img loading="lazy" src="a/${name}" alt="${esc(a.name)}"><figcaption>${esc(a.name)}</figcaption></figure>`);
      else if (a.contentType === 'video/webm') media.push(`<figure><video controls preload="none" src="a/${name}"></video><figcaption>${esc(a.name)}</figcaption></figure>`);
      else if (a.name === 'transcript') transcript = transcriptHtml(a.path);
    }
    return `<section id="t${i + 1}" class="${t.status}">
<h2><span class="badge ${t.status}">${t.status.toUpperCase()}</span> ${esc(t.title)}</h2>
<p class="where">${esc(t.file)} · ${esc(t.project)} · ${(t.duration / 1000).toFixed(1)} s</p>
${t.error ? `<pre class="error">${esc(t.error)}</pre>` : ''}
${media.length ? `<div class="media">${media.join('\n')}</div>` : ''}
${transcript}
</section>`;
  });

  const list = tests.map((t, i) => `<li class="${t.status}"><a href="#t${i + 1}">${t.status === 'pass' ? '✓' : t.status === 'skipped' ? '–' : '✗'} ${esc(t.title)}</a></li>`).join('\n');
  const title = `Evidence${meta.pr ? ` for PR #${meta.pr}` : meta.branch ? ` for ${meta.branch}` : ''}`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:72rem;margin:0 auto;padding:1rem;color:#1b1b1b;background:#fff}
h1{margin:.2em 0}.summary{color:#444}ul.tests{padding-left:1.2em}li.fail a{color:#a00}li.pass a{color:#05620a}
section{border-top:1px solid #ddd;padding:1rem 0}h2{font-size:1.1rem;margin:.2em 0}.where{color:#666;font-size:.9em;margin:0}
.badge{font:600 .75rem system-ui;padding:.1em .45em;border-radius:.3em;vertical-align:middle}.badge.pass{background:#d9f2dc;color:#05620a}.badge.fail{background:#fbdcdc;color:#a00}.badge.skipped{background:#eee;color:#555}
pre{white-space:pre-wrap;word-break:break-word;background:#f6f6f6;padding:.5em;border-radius:.3em;font-size:.85em}pre.error{background:#fff1f1}
.media{display:flex;flex-wrap:wrap;gap:1rem}figure{margin:0;max-width:100%}img,video{max-width:min(36rem,100%);border:1px solid #ccc}figcaption{font-size:.8em;color:#666;word-break:break-all}
details{margin:.3em 0}.call h4{margin:.4em 0 .1em;font-size:.85em}
</style></head><body>
<h1>${esc(title)}</h1>
<p class="summary"><b>${passed} of ${tests.length} tests passed.</b>${meta.sha ? ` Commit <code>${esc(meta.sha.slice(0, 7))}</code>.` : ''}${meta.runUrl ? ` <a href="${esc(meta.runUrl)}">CI run and every check</a>.` : ''} <a href="mutation/">Mutation testing report</a>. Built ${esc(meta.builtAt)}.</p>
<p class="summary">Synthetic data only. Elements marked <code>data-sensitive</code> are blacked out; keys in transcripts are redacted. Everything here passed the publishing gate before it was published.</p>
<ul class="tests">${list}</ul>
${sections.join('\n')}
</body></html>`;
  writeFileSync(join(outDir, 'index.html'), html);
  writeFileSync(join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));
  return { tests, meta };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [resultsDir, outDir] = process.argv.slice(2);
  if (!resultsDir || !outDir) throw new Error('usage: build.mjs <results-dir> <out-dir>');
  const { meta } = build(resultsDir, outDir);
  console.log(`Evidence page: ${meta.passed} of ${meta.total} tests passed; written to ${outDir}`);
}

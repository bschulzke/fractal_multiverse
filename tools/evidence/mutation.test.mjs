// Tests for the evidence page's mutation section. Run: node --test tools/evidence/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayPath, renderHtml, renderMarkdown, score, summarize } from './mutation.mjs';

const m = (status, line = 1, extra = {}) => ({ id: `${line}-${status}`, mutatorName: 'Equality', replacement: 'a != b', location: { start: { line, column: 1 }, end: { line, column: 5 } }, status, ...extra });

test('the score counts killed and timed-out as caught, survived and uncovered as missed, and ignores the rest', () => {
  const s = score([m('Killed'), m('Timeout'), m('Survived'), m('NoCoverage'), m('CompileError'), m('Ignored'), m('RuntimeError')]);
  assert.deepEqual([s.detected, s.undetected, s.score], [2, 2, 50]);
  assert.equal(score([m('CompileError')]).score, null);
});

test('paths are shown relative to the repo, not the runner', () => {
  assert.equal(displayPath('/home/runner/work/fm/fm/server/FractalMultiverse.Api/Trees/TreeService.cs'), 'server/FractalMultiverse.Api/Trees/TreeService.cs');
  assert.equal(displayPath('/r/server/A/B.cs', '/r/server/A'), 'B.cs');
  assert.equal(displayPath('C:\\r\\server\\A\\B.cs'), 'server/A/B.cs');
});

const report = {
  schemaVersion: '2',
  files: {
    '/w/server/Api/B.cs': { language: 'cs', source: 'line one\n  if (count >= Cap) return OverCap;\nline three', mutants: [m('Killed', 1), m('Survived', 2, { replacement: 'count > Cap' }), m('NoCoverage', 3)] },
    '/w/server/Api/A.cs': { language: 'cs', source: 'x', mutants: [m('Killed', 1)] },
  },
};

test('summarize lists each file\'s score and every missed mutant with its original line', () => {
  const s = summarize(report);
  assert.deepEqual(s.files.map((f) => [f.path, f.detected, f.undetected]), [['server/Api/A.cs', 1, 0], ['server/Api/B.cs', 1, 2]]);
  assert.deepEqual(s.files[1].missed.map((x) => [x.line, x.status, x.original, x.replacement]), [
    [2, 'Survived', 'if (count >= Cap) return OverCap;', 'count > Cap'],
    [3, 'NoCoverage', 'line three', 'a != b'],
  ]);
  assert.equal(s.total.score, 50);
});

test('the page shows the score and the missed mutants, with code escaped', () => {
  const html = renderHtml(summarize({ files: { '/w/server/X.cs': { source: 'if (a < b && c) { }', mutants: [m('Survived', 1, { replacement: '<script>alert(1)</script>' })] } } }), { breakAt: '80', sha: 'abcdef123456' });
  assert.match(html, /Score: 0\.0%/);
  assert.match(html, /CI fails below 80%/);
  assert.match(html, /if \(a &lt; b &amp;&amp; c\)/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /abcdef1/);
});

test('files with no mutant that counts (outside the mutate list) are left out', () => {
  const s = summarize({ files: { '/w/server/Out.cs': { source: 'x', mutants: [m('Ignored'), m('CompileError')] }, '/w/server/In.cs': { source: 'x', mutants: [m('Killed')] } } });
  assert.deepEqual(s.files.map((f) => f.path), ['server/In.cs']);
});

test('with nothing missed the page says so, and the job summary has a row per file', () => {
  const s = summarize({ files: { '/w/server/A.cs': { source: 'x', mutants: [m('Killed')] } } });
  assert.match(renderHtml(s), /Planted bugs the tests missed<\/h2>\n<p>None\.<\/p>/);
  assert.match(renderMarkdown(s, { breakAt: '80' }), /## Mutation testing: 100\.0%[\s\S]*\| `server\/A\.cs` \| 100\.0% \| 0 \|/);
});

test('an incremental run says how many results it reused from master\'s full run, and a full run says nothing about it', () => {
  const reused = (status, line) => m(status, line, { statusReason: 'Reused from the full run on master at abcdef1' });
  const s = summarize({ files: { '/w/server/A.cs': { source: 'x\ny\nz', mutants: [reused('Killed', 1), reused('Survived', 2), m('Killed', 3)] } } });
  assert.equal(s.reused, 2);
  const note = /2 of these results were reused from the last full run on master at commit abcdef1/;
  assert.match(renderHtml(s, { baselineSha: 'abcdef1234567890' }), note);
  assert.match(renderMarkdown(s, { baselineSha: 'abcdef1234567890' }), note);

  const full = summarize({ files: { '/w/server/A.cs': { source: 'x', mutants: [m('Killed')] } } });
  assert.equal(full.reused, 0);
  assert.doesNotMatch(renderHtml(full), /reused/);
  assert.doesNotMatch(renderMarkdown(full), /reused/);
});

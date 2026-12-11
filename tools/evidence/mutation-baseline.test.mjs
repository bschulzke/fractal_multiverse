// Tests for incremental mutation runs. Run: node --test tools/evidence/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NOT_CHANGED, merge } from './mutation-baseline.mjs';
import { REUSED_PREFIX } from './mutation.mjs';

const m = (line, status, extra = {}) => ({
  id: String(line),
  mutatorName: 'Equality mutation',
  replacement: 'a <= b',
  location: { start: { line, column: 5 }, end: { line, column: 11 } },
  status,
  ...extra,
});
const skipped = (line, extra = {}) => m(line, 'Ignored', { statusReason: NOT_CHANGED, ...extra });

const baseline = {
  projectRoot: '/runner/a/server/Api',
  files: {
    '/runner/a/server/Api/Same.cs': { source: 'same', mutants: [m(1, 'Killed'), m(2, 'Survived'), m(3, 'NoCoverage'), m(4, 'Timeout')] },
    '/runner/a/server/Api/Changed.cs': { source: 'old', mutants: [m(1, 'Survived')] },
  },
};

test('skipped mutants in unchanged files take their baseline result, and tested ones keep their new result', () => {
  const pr = {
    projectRoot: '/runner/b/server/Api',
    files: {
      '/runner/b/server/Api/Same.cs': { source: 'same', mutants: [skipped(1), m(2, 'Killed', { statusReason: 'One or more covering tests changed' }), skipped(3), skipped(4)] },
      '/runner/b/server/Api/Changed.cs': { source: 'new', mutants: [m(1, 'Killed')] },
    },
  };
  const { report, reused, errors } = merge(pr, baseline, 'abcdef1234567890');
  assert.deepEqual(errors, []);
  assert.equal(reused, 3);
  const same = report.files['/runner/b/server/Api/Same.cs'].mutants;
  assert.deepEqual(same.map((x) => x.status), ['Killed', 'Killed', 'NoCoverage', 'Timeout']);
  assert.equal(same[0].statusReason, `${REUSED_PREFIX} at abcdef1`);
  assert.equal(same[1].statusReason, 'One or more covering tests changed');
  assert.deepEqual(report.files['/runner/b/server/Api/Changed.cs'].mutants.map((x) => x.status), ['Killed']);
});

test('a mutant is matched by its mutator, replacement and location, never by its id', () => {
  const pr = { files: { '/runner/a/server/Api/Same.cs': { source: 'same', mutants: [skipped(2, { id: '999' })] } }, projectRoot: '/runner/a/server/Api' };
  assert.equal(merge(pr, baseline).report.files['/runner/a/server/Api/Same.cs'].mutants[0].status, 'Survived');

  const otherReplacement = { ...pr, files: { '/runner/a/server/Api/Same.cs': { source: 'same', mutants: [skipped(2, { replacement: 'a >= b' })] } } };
  const { errors } = merge(otherReplacement, baseline);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /0 baseline results match/);
});

test('a skipped mutant whose file changed, is new, or matches twice is an error, not a gap in the score', () => {
  const twice = { projectRoot: '/r', files: { '/r/Two.cs': { source: 's', mutants: [m(1, 'Killed'), m(1, 'Survived')] } } };
  const cases = [
    [{ projectRoot: '/r', files: { '/r/Changed.cs': { source: 'new', mutants: [skipped(1)] } } }, { projectRoot: '/r', files: { '/r/Changed.cs': { source: 'old', mutants: [m(1, 'Killed')] } } }, /source differs/],
    [{ projectRoot: '/r', files: { '/r/New.cs': { source: 'x', mutants: [skipped(1)] } } }, { projectRoot: '/r', files: {} }, /no such file/],
    [{ projectRoot: '/r', files: { '/r/Two.cs': { source: 's', mutants: [skipped(1)] } } }, twice, /2 baseline results match/],
  ];
  for (const [pr, base, message] of cases) {
    const { errors, reused } = merge(pr, base);
    assert.equal(reused, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], message);
  }
});

const run = (pr, base, breakAt) => {
  const dir = mkdtempSync(join(tmpdir(), 'mutation-baseline-'));
  writeFileSync(join(dir, 'pr.json'), JSON.stringify(pr));
  writeFileSync(join(dir, 'base.json'), JSON.stringify(base));
  const script = fileURLToPath(new URL('./mutation-baseline.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, join(dir, 'pr.json'), join(dir, 'base.json'), join(dir, 'out.json')], {
    env: { ...process.env, MUTATION_BREAK: String(breakAt), MUTATION_BASELINE_SHA: 'abcdef1234567890' },
    encoding: 'utf8',
  });
  return { ...result, merged: JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8')) };
};

test('the threshold applies to the whole-server score after merging, and the merged report is written either way', () => {
  // Changed code alone scores 0%, the whole server 75%.
  const pr = {
    projectRoot: '/r',
    files: {
      '/r/Same.cs': { source: 'same', mutants: [skipped(1), skipped(2), skipped(3)] },
      '/r/Changed.cs': { source: 'new', mutants: [m(1, 'Survived')] },
    },
  };
  const base = { projectRoot: '/r', files: { '/r/Same.cs': { source: 'same', mutants: [m(1, 'Killed'), m(2, 'Killed'), m(3, 'Killed')] } } };

  const passing = run(pr, base, 75);
  assert.equal(passing.status, 0, passing.stdout + passing.stderr);
  assert.match(passing.stdout, /Reused 3 results.*75\.00%/);

  const failing = run(pr, base, 80);
  assert.equal(failing.status, 1);
  assert.deepEqual(failing.merged.files['/r/Same.cs'].mutants.map((x) => x.status), ['Killed', 'Killed', 'Killed']);
});

test('a result that can\'t be reused asks for a full run (exit 3) even when the score would pass', () => {
  const pr = { projectRoot: '/r', files: { '/r/A.cs': { source: 'new', mutants: [skipped(1), m(2, 'Killed')] } } };
  const base = { projectRoot: '/r', files: { '/r/A.cs': { source: 'old', mutants: [m(1, 'Killed')] } } };
  const result = run(pr, base, 50);
  assert.equal(result.status, 3);
  assert.match(result.stdout, /Can't reuse a baseline result: A\.cs: skipped as unchanged, but its source differs/);
});

test('this run\'s coverage wins: uncovered code is NoCoverage, and a kill whose tests are gone isn\'t reused', () => {
  const testFiles = (tests) => ({ '/r/T.cs': { tests: tests.map(([id, name]) => ({ id, name })) } });
  const base = {
    projectRoot: '/r',
    testFiles: testFiles([['1', 'Tests.Keeps'], ['2', 'Tests.Removed']]),
    files: { '/r/A.cs': { source: 's', mutants: [m(1, 'Killed', { killedBy: ['1'] }), m(2, 'Killed', { killedBy: ['2'] }), m(3, 'Survived'), m(4, 'Killed', { killedBy: ['2'] })] } },
  };
  // Test ids change between runs; names don't.
  const pr = {
    projectRoot: '/r',
    testFiles: testFiles([['a', 'Tests.Keeps'], ['b', 'Tests.Other']]),
    files: { '/r/A.cs': { source: 's', mutants: [skipped(1, { coveredBy: ['a'] }), skipped(2, { coveredBy: [] }), skipped(3, { coveredBy: ['b'] }), skipped(4, { coveredBy: ['b'] })] } },
  };
  const { report, errors, reused } = merge(pr, base);
  assert.deepEqual(report.files['/r/A.cs'].mutants.map((x) => x.status), ['Killed', 'NoCoverage', 'Survived', 'Ignored']);
  assert.equal(reused, 2);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /A\.cs:4: no test that killed this mutant on master still covers it/);
});

// Incremental mutation runs on pull requests (docs/verification.md, section 8).
//
// On a PR whose server changes are limited to mutated source files and test
// classes, Stryker runs with --since:<baseline commit>: it tests every mutant in
// a changed file and every mutant a changed test covers, and marks the rest
// Ignored. This script fills those Ignored mutants back in with their results
// from the last full run on master (the baseline), so the score and the report
// cover the whole server again, then applies the break threshold to that score.
//
//   node tools/evidence/mutation-baseline.mjs <pr-report.json> <baseline-report.json> <merged-report.json>
//   Env: MUTATION_BREAK (required, the break threshold), MUTATION_BASELINE_SHA (the baseline's commit)
//   Writes the merged report even when the score is below the threshold, so the report step can show it.
//   Exits 1 when the merged score is below the threshold, and 3 when a result can't safely be reused
//   (the workflow then runs a full run instead).
import { readFileSync, writeFileSync } from 'node:fs';
import { REUSED_PREFIX, score } from './mutation.mjs';

/** The reason Stryker.NET 5.x gives a mutant it skipped because nothing it depends on changed. */
export const NOT_CHANGED = 'Mutant not changed compared to target commit';

const relative = (path, root) => {
  const p = String(path).replace(/\\/g, '/');
  const r = root ? String(root).replace(/\\/g, '/').replace(/\/?$/, '/') : null;
  return r && p.startsWith(r) ? p.slice(r.length) : p;
};

/** Test id -> test name, from the report's testFiles (ids may differ between runs; names don't). */
const testNames = (report) =>
  new Map(Object.values(report.testFiles ?? {}).flatMap((f) => (f.tests ?? []).map((t) => [String(t.id), String(t.name ?? t.id)])));

const keyOf = (m) =>
  JSON.stringify([m.mutatorName, m.replacement, m.location?.start?.line, m.location?.start?.column, m.location?.end?.line, m.location?.end?.column]);

/**
 * Fills the PR report's skipped mutants in from the baseline report. A mutant is reused only when its
 * file's source is byte-for-byte the same in both reports and exactly one baseline mutant has the same
 * mutator, replacement and location. Anything else is an error, never a silent gap in the score.
 *
 * Coverage comes from this run, since Stryker measures it for every mutant before skipping any. A
 * skipped mutant that no test covers any more is NoCoverage, whatever the baseline says. A baseline kill
 * is reused only if a test that killed it still covers it; if those tests are gone, that's an error.
 */
export function merge(prReport, baselineReport, baselineSha = '') {
  const baseline = new Map(
    Object.entries(baselineReport.files ?? {}).map(([path, file]) => [relative(path, baselineReport.projectRoot), file]),
  );
  const errors = [];
  let reused = 0;
  const prTests = testNames(prReport);
  const baseTests = testNames(baselineReport);
  const reason = `${REUSED_PREFIX}${baselineSha ? ` at ${baselineSha.slice(0, 7)}` : ''}`;

  const files = Object.fromEntries(
    Object.entries(prReport.files ?? {}).map(([path, file]) => {
      const mutants = file.mutants ?? [];
      if (!mutants.some((m) => m.statusReason === NOT_CHANGED)) return [path, file];
      const name = relative(path, prReport.projectRoot);
      const old = baseline.get(name);
      if (!old) {
        errors.push(`${name}: skipped as unchanged, but the baseline has no such file`);
        return [path, file];
      }
      if (old.source !== file.source) {
        errors.push(`${name}: skipped as unchanged, but its source differs from the baseline's`);
        return [path, file];
      }
      const byKey = new Map();
      for (const m of old.mutants ?? []) byKey.set(keyOf(m), [...(byKey.get(keyOf(m)) ?? []), m]);
      return [
        path,
        {
          ...file,
          mutants: mutants.map((m) => {
            if (m.statusReason !== NOT_CHANGED) return m;
            const matches = byKey.get(keyOf(m)) ?? [];
            if (matches.length !== 1) {
              errors.push(`${name}:${m.location?.start?.line ?? '?'}: ${matches.length} baseline results match ${m.mutatorName}`);
              return m;
            }
            const old = matches[0];
            if (Array.isArray(m.coveredBy) && m.coveredBy.length === 0) {
              return { ...m, status: 'NoCoverage', statusReason: 'No test covers this code in this run' };
            }
            if (old.status === 'Killed' && Array.isArray(old.killedBy) && old.killedBy.length > 0 && Array.isArray(m.coveredBy)) {
              const covering = new Set(m.coveredBy.map((id) => prTests.get(String(id)) ?? String(id)));
              const killers = old.killedBy.map((id) => baseTests.get(String(id)) ?? String(id));
              if (!killers.some((t) => covering.has(t))) {
                errors.push(`${name}:${m.location?.start?.line ?? '?'}: no test that killed this mutant on master still covers it`);
                return m;
              }
            }
            reused += 1;
            return { ...m, status: old.status, statusReason: reason };
          }),
        },
      ];
    }),
  );
  return { report: { ...prReport, files }, reused, errors };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [prPath, baselinePath, outPath] = process.argv.slice(2);
  if (!prPath || !baselinePath || !outPath) {
    throw new Error('usage: mutation-baseline.mjs <pr-report.json> <baseline-report.json> <merged-report.json>');
  }
  const breakAt = Number(process.env.MUTATION_BREAK);
  if (!Number.isFinite(breakAt) || breakAt <= 0) throw new Error('MUTATION_BREAK must be the break threshold');
  const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
  const { report, reused, errors } = merge(read(prPath), read(baselinePath), process.env.MUTATION_BASELINE_SHA ?? '');
  writeFileSync(outPath, JSON.stringify(report));
  const total = score(Object.values(report.files ?? {}).flatMap((f) => f.mutants ?? []));
  console.log(`Reused ${reused} results from the baseline. Whole-server score: ${total.score === null ? 'n/a' : `${total.score.toFixed(2)}%`} (break at ${breakAt}%).`);
  for (const e of errors) console.log(`::warning::Can't reuse a baseline result: ${e}`);
  if (errors.length > 0) {
    console.log('Falling back to a full run.');
    process.exit(3);
  }
  if (total.score === null || total.score < breakAt) process.exit(1);
}

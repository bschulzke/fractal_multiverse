// Runs the three Playwright projects one after the other: the browser tests
// ("stack"), then the tests that kill and restart the app ("app-restart", one
// worker), then the tests that start their own app containers
// ("production-startup"). See playwright.config.ts for why they can't overlap.
// Both always run; the exit code is non-zero if either failed. Extra arguments
// are passed to both runs (e.g. --grep).
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';

rmSync(new URL('../results/', import.meta.url), { recursive: true, force: true });

let failed = false;
for (const project of ['stack', 'app-restart', 'production-startup']) {
  // Each pass gets its own output folder: Playwright empties the folder at the
  // start of a run, which would delete the first pass's evidence.
  const run = spawnSync('npx', ['playwright', 'test', `--project=${project}`, `--output=results/output-${project}`, '--pass-with-no-tests', ...(project === 'app-restart' ? ['--workers=1'] : []), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, RESULTS_FILE: `results/${project}.json` },
  });
  if (run.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);

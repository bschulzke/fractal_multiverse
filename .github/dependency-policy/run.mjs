// Runs the dependency policy check: Renovate's extract (no network lookups,
// with the repo's own Renovate config), then the checks in check.mjs.
// Usage, from anywhere in the repo: node .github/dependency-policy/run.mjs
// Writes a Markdown summary to $GITHUB_STEP_SUMMARY in CI; exits 1 on any violation.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFamilies, flattenReport, scanPins, summary, targetFrameworkMajor } from './check.mjs';
import { families } from './policy.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: here, encoding: 'utf8' }).trim();

// Files the pin scan reads: every tracked text file except lockfiles, prose,
// and this check's own tests (which contain made-up pins on purpose).
const SCAN_EXCLUDE = [/(^|\/)package-lock\.json$/, /(^|\/)packages\.lock\.json$/, /\.lock$/, /\.md$/, /^\.github\/dependency-policy\/check\.test\.mjs$/];
const BINARY = /\.(png|jpe?g|gif|ico|svg|woff2?|ttf|eot|pdf|zip|gz|dll|exe)$/i;

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const files = tracked
  .filter((p) => !BINARY.test(p) && !SCAN_EXCLUDE.some((re) => re.test(p)))
  .map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }));

const reportPath = join(mkdtempSync(join(tmpdir(), 'dependency-policy-')), 'extract.json');
const renovate = spawnSync(
  process.execPath,
  [join(here, 'node_modules/renovate/dist/renovate.js'), '--platform=local', '--dry-run=extract', '--report-type=file', `--report-path=${reportPath}`],
  { cwd: root, stdio: 'inherit', env: { ...process.env, LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn', RENOVATE_CONFIG_FILE: '.github/renovate.json5' } },
);
if (renovate.status !== 0) {
  console.error(`Renovate's extract failed (exit ${renovate.status}); the policy can't be checked.`);
  process.exit(1);
}

const deps = flattenReport(JSON.parse(readFileSync(reportPath, 'utf8')));
const tf = targetFrameworkMajor(files.filter((f) => f.path.endsWith('.csproj')));
const { violations, members } = checkFamilies(deps, families, { tfMajor: tf.major });
if (tf.error) violations.unshift(tf.error);
violations.push(...scanPins(files, deps));

const md = summary({ deps, families, members, violations, tfMajor: tf.major });
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
console.log(md);
process.exit(violations.length === 0 ? 0 : 1);

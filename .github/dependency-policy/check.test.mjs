// Run with: npm test (in .github/dependency-policy). Pins below are made up.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFamilies, isManifest, majorOf, scanPins, summary, targetFrameworkMajor } from './check.mjs';
import { families } from './policy.mjs';

const SHA = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const dep = (over) => ({ manager: 'x', packageFile: 'f', datasource: '', depName: '', packageName: '', depType: '', currentValue: '', currentDigest: '', ...over });
const node = (packageFile, currentValue, extra = {}) => dep({ packageFile, depName: 'node', datasource: 'docker', currentValue, ...extra });
const run = (deps, tfMajor = 10) => checkFamilies(deps, families, { tfMajor }).violations;

// The app as it stands: one of each kind of dependency, all within policy.
const baseline = () => [
  dep({ manager: 'github-actions', packageFile: '.github/workflows/ci.yml', datasource: 'dotnet-version', depName: 'dotnet-sdk', currentValue: '10.0.x' }),
  dep({ manager: 'dockerfile', packageFile: 'Dockerfile', datasource: 'docker', depName: 'mcr.microsoft.com/dotnet/aspnet', currentValue: '10.0' }),
  dep({ manager: 'nuget', packageFile: 'server/Api.csproj', datasource: 'nuget', depName: 'Npgsql.EntityFrameworkCore.PostgreSQL', currentValue: '10.0.4' }),
  node('Dockerfile', '22-alpine'),
  node('.github/workflows/ci.yml', '22', { datasource: 'github-releases', packageName: 'actions/node-versions' }),
  node('tests/acceptance/compose.test.yml', '22-alpine', { currentDigest: DIGEST }),
  dep({ packageFile: 'docker-compose.yml', datasource: 'docker', depName: 'postgres', currentValue: '17', currentDigest: DIGEST }),
  dep({ packageFile: '.github/workflows/ci.yml', datasource: 'docker', depName: 'postgres', currentValue: '17', currentDigest: DIGEST }),
  dep({ manager: 'github-actions', packageFile: '.github/workflows/ci.yml', datasource: 'github-tags', depName: 'actions/checkout', currentValue: 'v7.0.1', currentDigest: SHA }),
  dep({ datasource: 'npm', depName: 'vue', currentValue: '^3.5.0' }),
  dep({ datasource: 'pypi', depName: 'zizmor', currentValue: '1.33.1' }),
  dep({ datasource: 'github-runners', depName: 'ubuntu', currentValue: 'latest' }),
];
const replace = (deps, pred, over) => deps.map((d) => (pred(d) ? { ...d, ...over } : d));

describe('majorOf', () => {
  test('reads the leading major from versions, tags and ranges', () => {
    for (const [v, m] of [['v7.0.1', 7], ['22-alpine', 22], ['10.0.x', 10], ['>=24.11.0', 24], ['^3.5.46', 3], ['17', 17]]) assert.equal(majorOf(v), m, v);
    assert.equal(majorOf('latest'), null);
  });
});

describe('targetFrameworkMajor', () => {
  const proj = (path, tf) => ({ path, text: `<Project><PropertyGroup><TargetFramework>${tf}</TargetFramework></PropertyGroup></Project>` });
  test('one shared target framework', () => {
    assert.deepEqual(targetFrameworkMajor([proj('a.csproj', 'net10.0'), proj('b.csproj', 'net10.0')]), { major: 10, error: null });
  });
  test('projects that disagree are an error, not a guess', () => {
    const r = targetFrameworkMajor([proj('a.csproj', 'net10.0'), proj('b.csproj', 'net11.0')]);
    assert.equal(r.major, null);
    assert.match(r.error, /different \.NET majors/);
  });
});

describe('families and rules', () => {
  test('the baseline passes', () => {
    assert.deepEqual(run(baseline()), []);
  });

  test('a dependency no family claims fails: new kinds of dependency need a decision', () => {
    const v = run([...baseline(), dep({ manager: 'github-actions', packageFile: '.github/workflows/ci.yml', datasource: 'python-version', depName: 'python', currentValue: '3.13' })]);
    assert.equal(v.length, 1);
    assert.match(v[0], /Unclassified dependency .*python 3\.13.*datasource python-version/);
  });

  test('Renovate PR #18: the .NET SDK in CI moves to 11 while the projects target 10', () => {
    const v = run(replace(baseline(), (d) => d.depName === 'dotnet-sdk', { currentValue: '11.0.x' }));
    assert.equal(v.length, 1);
    assert.match(v[0], /\.NET: .*dotnet-sdk 11\.0\.x is major 11, but the projects target \.NET 10/);
  });

  test('any .NET piece off the target framework fails (image, package)', () => {
    assert.equal(run(replace(baseline(), (d) => d.depName === 'mcr.microsoft.com/dotnet/aspnet', { currentValue: '11.0' })).length, 1);
    assert.equal(run(replace(baseline(), (d) => d.depName.startsWith('Npgsql'), { currentValue: '11.0.0' })).length, 1);
  });

  test('Renovate PR #21: CI moves to Node 26 alone', () => {
    const v = run(replace(baseline(), (d) => d.depName === 'node' && d.packageFile === '.github/workflows/ci.yml', { currentValue: '26' }));
    assert.equal(v.length, 1);
    assert.match(v[0], /Node\.js \(app\): must move together/);
  });

  test('Renovate PR #23: the Dockerfile moves to Node 26 alone', () => {
    assert.equal(run(replace(baseline(), (d) => d.depName === 'node' && d.packageFile === 'Dockerfile', { currentValue: '26-alpine' })).length, 1);
  });

  test('all of the app\'s Node.js moving together to an even major passes', () => {
    const v = run(replace(baseline(), (d) => d.depName === 'node', { currentValue: '26' }));
    assert.deepEqual(v, []);
  });

  test('an odd (non-LTS) Node.js major fails, even when every file agrees', () => {
    const v = run(replace(baseline(), (d) => d.depName === 'node', { currentValue: '25' }));
    assert.ok(v.length >= 1 && v.every((x) => /even-numbered/.test(x)));
  });

  test('Node.js in a file the policy doesn\'t list fails: the family is a closed list of files', () => {
    const v = run([...baseline(), node('tools/new-thing/Dockerfile', '22-alpine')]);
    assert.match(v.join('\n'), /Unclassified dependency tools\/new-thing\/Dockerfile: node/);
  });

  test('Postgres majors must match across files', () => {
    assert.equal(run(replace(baseline(), (d) => d.depName === 'postgres' && d.packageFile === 'docker-compose.yml', { currentValue: '18' })).length, 1);
  });

  test('an action pinned to a tag, not a digest, fails', () => {
    const v = run(replace(baseline(), (d) => d.depName === 'actions/checkout', { currentDigest: '' }));
    assert.match(v.join('\n'), /GitHub Actions: .*actions\/checkout v7\.0\.1 is not pinned to a digest/);
  });

  test('no single target framework is itself a violation when .NET pieces exist', () => {
    assert.match(run(baseline(), null).join('\n'), /no single target framework/);
  });
});

describe('scanPins (independent of Renovate)', () => {
  const wf = '.github/workflows/ci.yml';
  const deps = baseline();
  const scan = (path, text, d = deps) => scanPins([{ path, text }], d);

  test('a manifest Renovate never read fails as a whole file', () => {
    assert.match(scan('tests/acceptance/package.json', '{"devDependencies":{"pg":"8.0.0"}}').join('\n'), /tests\/acceptance\/package\.json: the whole file/);
  });

  test('a package.json with no dependencies isn\'t a manifest', () => {
    assert.equal(isManifest('tests/security/package.json', '{"type":"module"}'), false);
  });

  test('a digest Renovate doesn\'t know about fails', () => {
    const other = `sha256:${'c'.repeat(64)}`;
    assert.match(scan('docker-compose.yml', `image: postgres:17@${other}`).join('\n'), /digest sha256:cccc/);
    assert.deepEqual(scan('docker-compose.yml', `services:\n  db:\n    image: postgres:17@${DIGEST}\n`), []);
  });

  test('an action SHA Renovate doesn\'t know about fails', () => {
    const v = scan(wf, `      - uses: actions/checkout@${'d'.repeat(40)} # v7\n      - uses: actions/checkout@${SHA} # v7.0.1\n`);
    assert.equal(v.filter((x) => /action actions\/checkout@ddddddd/.test(x)).length, 1);
    assert.equal(v.filter((x) => /action actions\/checkout@aaaaaaa/.test(x)).length, 0);
  });

  test('a tool version input Renovate doesn\'t read fails (how #18\'s dotnet-version hid from an older Renovate)', () => {
    const withoutSdk = deps.filter((d) => d.depName !== 'dotnet-sdk');
    assert.match(scan(wf, `        with:\n          dotnet-version: 10.0.x\n          node-version: 22\n`, withoutSdk).join('\n'), /dotnet-version: 10\.0\.x/);
    assert.deepEqual(scan(wf, `        with:\n          dotnet-version: 10.0.x\n          node-version: 22\n`), []);
  });

  test('pinned VERSION and IMAGE env vars must be tracked', () => {
    const checks = '.github/workflows/checks.yml';
    const d = [
      dep({ packageFile: checks, datasource: 'pypi', depName: 'zizmor', currentValue: '1.33.1' }),
      dep({ packageFile: checks, datasource: 'docker', depName: 'hadolint/hadolint', currentValue: 'v2.16.1', currentDigest: DIGEST }),
    ];
    assert.deepEqual(scan(checks, `          ZIZMOR_VERSION: 1.33.1\n          HADOLINT_IMAGE: hadolint/hadolint:v2.16.1@${DIGEST}\n`, d), []);
    assert.match(scan(checks, `          CHECKOV_VERSION: 3.4.14\n`, d).join('\n'), /CHECKOV_VERSION: 3\.4\.14/);
  });

  test('every FROM and image: line must be tracked; build-stage names and scratch are not images', () => {
    const dockerfile = 'FROM node:22-alpine AS client\nFROM mcr.microsoft.com/dotnet/aspnet:10.0\nFROM client AS final\nFROM scratch\nFROM busybox:1\n';
    const v = scan('Dockerfile', dockerfile);
    assert.deepEqual(v, ['Not tracked by Renovate: Dockerfile: image busybox:1.']);
  });
});

test('the summary escapes backslashes and pipes in violations, so the table can\'t be broken', () => {
  const md = summary({ deps: [], families: [], members: new Map(), violations: ['a | b \\| c'], tfMajor: 10 });
  assert.ok(md.includes('- a \\| b \\\\\\| c'), md);
});

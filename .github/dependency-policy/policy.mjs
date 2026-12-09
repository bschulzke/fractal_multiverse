// The dependency policy (docs/verification.md, section 2). Protected path.
//
// Every dependency Renovate finds must belong to at least one family below. A
// dependency that belongs to none fails the check until someone decides which
// rules apply to it: a new kind of dependency can't slip in under a pattern
// nobody wrote for it.
//
// Rules are checked against what is actually in the repo, on every pull
// request, whoever opened it. Renovate's config is the first line (don't
// propose an update that breaks a rule); these rules are the second (a pull
// request that breaks one can't merge, even if Renovate's config missed it).
//
// Each dependency (from Renovate's extract) has: manager, packageFile,
// datasource, depName, packageName, currentValue, currentDigest, depType.
//
// Rules:
//   majorFromTargetFramework  the major version equals the .NET target framework
//                             of every project (all .csproj files must agree)
//   sameMajor                 every member of the family has the same major version
//   evenMajor                 the major version is even (Node.js: long-term support)
//   digest                    pinned to a digest, not just a tag

/** Files whose Node.js version is the app's: the client build, CI's client and acceptance jobs, the test fakes. */
export const APP_NODE_FILES = ['Dockerfile', '.github/workflows/ci.yml', 'tests/acceptance/compose.test.yml', '.github/workflows/live-smoke.yml'];
/** Files whose Node.js version only runs CI tooling (this check), so it moves on its own. */
export const TOOLING_NODE_FILES = ['.github/workflows/checks.yml', '.github/dependency-policy/package.json'];

export const families = [
  {
    name: '.NET',
    why: 'Every .NET piece (SDK, images, ASP.NET Core, EF Core, Npgsql) must match the target framework; moving to a new major is one deliberate change.',
    match: (d) =>
      d.datasource === 'dotnet-version' ||
      d.depName.startsWith('mcr.microsoft.com/dotnet/') ||
      /^(Microsoft\.(AspNetCore|EntityFrameworkCore|Extensions)|Npgsql)(\.|$)/.test(d.depName),
    rules: ['majorFromTargetFramework'],
  },
  {
    name: 'Node.js (app)',
    why: 'The client is built and tested on one Node.js version; long-term-support releases only.',
    match: (d) => d.depName === 'node' && APP_NODE_FILES.includes(d.packageFile),
    rules: ['sameMajor', 'evenMajor'],
  },
  {
    name: 'Node.js (CI tooling)',
    why: 'Runs CI tools only; long-term-support releases only.',
    match: (d) => d.depName === 'node' && TOOLING_NODE_FILES.includes(d.packageFile),
    rules: ['evenMajor'],
  },
  {
    name: 'Postgres',
    why: 'Development, CI and production must run the same major; a major upgrade needs a data migration.',
    match: (d) => d.datasource === 'docker' && d.depName === 'postgres',
    rules: ['sameMajor'],
  },
  {
    name: 'GitHub Actions',
    why: 'Pinned to full commit SHAs, so a moved tag can\'t change what runs.',
    match: (d) => d.manager === 'github-actions' && d.datasource === 'github-tags',
    rules: ['digest'],
  },
  { name: 'GitHub-hosted runners', why: 'Runner labels such as ubuntu-latest.', match: (d) => d.datasource === 'github-runners', rules: [] },
  { name: 'Docker images', why: 'Every other image.', match: (d) => d.datasource === 'docker' && d.depName !== 'node', rules: [] },
  { name: 'npm packages', why: 'Locked by package-lock.json.', match: (d) => d.datasource === 'npm', rules: [] },
  { name: 'NuGet packages', why: 'Exact versions in the .csproj files.', match: (d) => d.datasource === 'nuget', rules: [] },
  { name: 'Python CI tools', why: 'Exact versions, run through pipx.', match: (d) => d.datasource === 'pypi', rules: [] },
];

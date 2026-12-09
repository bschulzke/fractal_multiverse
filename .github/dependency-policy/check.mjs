// Dependency policy check (docs/verification.md, section 2). Pure functions;
// run.mjs gathers the inputs (Renovate's extract and the repo's files) and
// reports. Tests: check.test.mjs.

/** Renovate's extract report as a flat list of dependencies, each with its manager and file. */
export function flattenReport(report) {
  const deps = [];
  for (const repo of Object.values(report.repositories ?? {})) {
    for (const [manager, files] of Object.entries(repo.packageFiles ?? {})) {
      for (const file of files) {
        for (const d of file.deps ?? []) {
          deps.push({
            manager,
            packageFile: file.packageFile,
            datasource: d.datasource ?? '',
            depName: d.depName ?? '',
            packageName: d.packageName ?? '',
            depType: d.depType ?? '',
            currentValue: d.currentValue ?? '',
            currentDigest: d.currentDigest ?? '',
          });
        }
      }
    }
  }
  return deps;
}

/** The leading major version number of a version or range (`v7.0.1`, `22-alpine`, `10.0.x`, `>=24.11.0`), or null. */
export function majorOf(value) {
  const m = /^[^\d]*(\d+)/.exec(String(value ?? ''));
  return m ? Number(m[1]) : null;
}

/** The .NET major every project targets, from the .csproj files' TargetFramework(s). */
export function targetFrameworkMajor(projects) {
  const majors = new Map();
  for (const { path, text } of projects) {
    for (const m of text.matchAll(/<TargetFrameworks?>([^<]+)<\/TargetFrameworks?>/g)) {
      for (const tf of m[1].split(';')) {
        const v = /^net(\d+)\.\d+/.exec(tf.trim());
        if (v) majors.set(`${path}: ${tf.trim()}`, Number(v[1]));
      }
    }
  }
  const distinct = [...new Set(majors.values())];
  if (distinct.length === 1) return { major: distinct[0], error: null };
  if (distinct.length === 0) return { major: null, error: 'No .csproj declares a TargetFramework, so the .NET family has nothing to match.' };
  return { major: null, error: `The projects target different .NET majors: ${[...majors].map(([k]) => k).join(', ')}.` };
}

const where = (d) => `${d.packageFile}: ${d.depName}${d.currentValue ? ` ${d.currentValue}` : ''}`;

/** Every dependency must belong to a family, and every family's rules must hold. */
export function checkFamilies(deps, families, { tfMajor = null } = {}) {
  const violations = [];
  const members = new Map(families.map((f) => [f.name, []]));
  for (const d of deps) {
    const matched = families.filter((f) => f.match(d));
    if (matched.length === 0) {
      violations.push(
        `Unclassified dependency ${where(d)} (manager ${d.manager}, datasource ${d.datasource || 'none'}). Add it to a family in .github/dependency-policy/policy.mjs, so its rules are a decision.`,
      );
    }
    for (const f of matched) members.get(f.name).push(d);
  }

  for (const f of families) {
    const ds = members.get(f.name);
    for (const rule of f.rules) {
      if (rule === 'digest') {
        for (const d of ds) if (!d.currentDigest) violations.push(`${f.name}: ${where(d)} is not pinned to a digest.`);
      } else if (rule === 'evenMajor') {
        for (const d of ds) {
          const m = majorOf(d.currentValue);
          if (m === null || m % 2 !== 0) violations.push(`${f.name}: ${where(d)} is not an even-numbered (long-term-support) major.`);
        }
      } else if (rule === 'sameMajor') {
        const byMajor = new Map();
        for (const d of ds) {
          const m = majorOf(d.currentValue);
          byMajor.set(m, [...(byMajor.get(m) ?? []), d]);
        }
        if (byMajor.size > 1) {
          const parts = [...byMajor].map(([m, list]) => `major ${m ?? '?'} in ${list.map((d) => `${d.packageFile} (${d.currentValue})`).join(', ')}`);
          violations.push(`${f.name}: must move together, but has ${parts.join('; ')}.`);
        }
      } else if (rule === 'majorFromTargetFramework') {
        if (tfMajor === null) {
          if (ds.length > 0) violations.push(`${f.name}: no single target framework to compare against.`);
        } else {
          for (const d of ds) {
            const m = majorOf(d.currentValue);
            if (m !== tfMajor) violations.push(`${f.name}: ${where(d)} is major ${m ?? '?'}, but the projects target .NET ${tfMajor}.`);
          }
        }
      } else {
        violations.push(`${f.name}: unknown rule "${rule}" in policy.mjs.`);
      }
    }
  }
  return { violations, members };
}

const isWorkflow = (p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p);
const isCompose = (p) => /(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(p);
const isDockerfile = (p) => /(^|\/)Dockerfile[^/]*$/.test(p);

/** A manifest Renovate is expected to read: a file that declares dependencies. */
export function isManifest(path, text) {
  if (isWorkflow(path) || isCompose(path) || isDockerfile(path) || path.endsWith('.csproj')) return true;
  if (/(^|\/)package\.json$/.test(path)) {
    try {
      const pkg = JSON.parse(text);
      return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'engines', 'packageManager'].some((k) => k in pkg);
    } catch {
      return true; // unreadable: let Renovate's absence decide
    }
  }
  return false;
}

/**
 * Independent of Renovate: finds every pin and manifest in the repo's files and
 * reports any that Renovate's extract doesn't account for. Renovate can't keep
 * current, or check, what it never read.
 */
export function scanPins(files, deps) {
  const violations = [];
  const inFile = (path) => deps.filter((d) => d.packageFile === path);
  const trackedFiles = new Set(deps.map((d) => d.packageFile));
  const say = (path, what) => violations.push(`Not tracked by Renovate: ${path}: ${what}.`);

  for (const { path, text } of files) {
    if (isManifest(path, text) && !trackedFiles.has(path)) say(path, 'the whole file (Renovate reads no dependencies from it)');
    const here = inFile(path);
    const digests = new Set(here.map((d) => d.currentDigest).filter(Boolean));

    for (const m of text.matchAll(/sha256:[0-9a-f]{64}/g)) {
      if (!digests.has(m[0])) say(path, `digest ${m[0].slice(0, 19)}…`);
    }

    if (isWorkflow(path)) {
      for (const m of text.matchAll(/uses:\s*["']?([^@\s"']+)@([0-9a-f]{40})\b/g)) {
        if (!digests.has(m[2])) say(path, `action ${m[1]}@${m[2].slice(0, 7)}`);
      }
      for (const m of text.matchAll(/^\s*([a-z0-9-]+-version):\s*["']?([^\s"'#]+)/gm)) {
        if (!here.some((d) => d.currentValue === m[2])) say(path, `${m[1]}: ${m[2]}`);
      }
      for (const m of text.matchAll(/^\s*([A-Z0-9_]*(?:VERSION|IMAGE)):\s*["']?([^\s"'#]+)/gm)) {
        const value = m[2];
        if (!here.some((d) => d.currentValue && (value === d.currentValue || value.startsWith(`${d.depName}:${d.currentValue}`)))) {
          say(path, `${m[1]}: ${value}`);
        }
      }
    }

    const images = [];
    if (isDockerfile(path)) {
      for (const m of text.matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)/gim)) images.push(m[1]);
    }
    if (isCompose(path) || isWorkflow(path)) {
      for (const m of text.matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)) images.push(m[1]);
    }
    const stages = new Set([...text.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)/gim)].map((m) => m[1].toLowerCase()));
    for (const ref of images) {
      if (ref === 'scratch' || stages.has(ref.toLowerCase()) || ref.includes('${')) continue;
      const name = ref.split('@')[0].replace(/:[^/:]*$/, '');
      if (!here.some((d) => d.datasource === 'docker' && d.depName === name)) say(path, `image ${ref.split('@')[0]}`);
    }
  }
  return violations;
}

/** Markdown summary: the inventory by family, then every violation. */
export function summary({ deps, families, members, violations, tfMajor }) {
  let md = `## Dependency policy: ${violations.length === 0 ? 'passed' : `${violations.length} violation(s)`}\n\n`;
  md += `${deps.length} dependencies from Renovate's extract. .NET target framework: ${tfMajor ?? 'unknown'}.\n\n`;
  md += '| Family | Members | Rules |\n| --- | --- | --- |\n';
  for (const f of families) md += `| ${f.name} | ${members.get(f.name)?.length ?? 0} | ${f.rules.join(', ') || 'none'} |\n`;
  if (violations.length) md += `\n### Violations\n\n${violations.map((v) => `- ${v.replace(/[\\|]/g, '\\$&')}`).join('\n')}\n`;
  return md;
}

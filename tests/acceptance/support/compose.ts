// Runs docker compose against the stack under test, for the tests that check
// the app's process (startup refusal) and its logs.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { query } from './db.ts';
import { COMPOSE_FILES, COMPOSE_PROJECT, REPO_ROOT } from './env.ts';

const exec = promisify(execFile);

function composeArgs(files: string[]): string[] {
  return ['compose', '-p', COMPOSE_PROJECT, '--project-directory', REPO_ROOT, ...files.flatMap((f) => ['-f', f])];
}

let caddyCa: Promise<string> | undefined;

/**
 * The root certificate of Caddy's internal CA, which signs the stack's
 * https://localhost certificate. Clients outside Playwright trust it
 * explicitly instead of switching certificate checks off.
 */
export function caddyRootCertificate(): Promise<string> {
  caddyCa ??= exec('docker', [...composeArgs(COMPOSE_FILES), 'exec', '-T', 'caddy', 'cat', '/data/caddy/pki/authorities/local/root.crt'], {
    timeout: 30_000,
  }).then(({ stdout }) => {
    if (!stdout.includes('BEGIN CERTIFICATE')) throw new Error("Test setup: couldn't read Caddy's root certificate from the caddy container");
    return stdout;
  });
  return caddyCa;
}

/** The app container's log output since the given time. */
export async function appLogsSince(since: Date): Promise<string> {
  const { stdout, stderr } = await exec('docker', [...composeArgs(COMPOSE_FILES), 'logs', '--no-color', '--since', since.toISOString(), 'app'], {
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout + stderr;
}

export interface StartupResult {
  /** The process exited on its own within the time allowed. */
  exited: boolean;
  exitCode: number | null;
  /** GET /api/health answered 200 inside the container. */
  healthy: boolean;
  output: string;
  /** Raw HTTP responses (status line, headers and body) to the paths asked for, fetched once healthy. */
  responses: Record<string, string>;
}

const HEALTH_PROBE =
  "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /api/health HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3 && head -n 1 <&3 | grep -q ' 200 '";

/**
 * Starts a one-off app container from the production compose file only (no
 * test overlay), with the given environment, on the running stack's network
 * and database. Returns as soon as it exits or serves /api/health, or after
 * the timeout; the container is always removed.
 */
export async function startProductionApp(
  env: Record<string, string>,
  options: { timeoutMs?: number; fetchPaths?: string[] } = {},
): Promise<StartupResult> {
  const { timeoutMs = 90_000, fetchPaths = [] } = options;
  // A Production-configured app runs the generation worker against the real
  // api.anthropic.com. With a job waiting it would claim it and call the real
  // API, which tests must never do (CLAUDE.md), so refuse to start one then.
  const [row] = await query<{ waiting: string }>(
    `SELECT count(*)::text AS waiting FROM generation_jobs WHERE "Status" IN ('Queued', 'Running')`,
  );
  const waiting = row?.waiting ?? 'an unknown number of';
  if (waiting !== '0') {
    throw new Error(`Test setup: ${waiting} generation job(s) are still queued or running; a Production app container would call the real Claude API for them. A test before this one left work unfinished.`);
  }
  const name = `fm-startup-check-${randomBytes(4).toString('hex')}`;
  const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const child = spawn('docker', [...composeArgs([COMPOSE_FILES[0]!]), 'run', '--rm', '--no-deps', '-T', '--name', name, ...envArgs, 'app'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr.on('data', (d: Buffer) => (output += d.toString()));
  let exitCode: number | null = null;
  let exited = false;
  const done = new Promise<void>((resolve) =>
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      resolve();
    }),
  );

  let healthy = false;
  const deadline = Date.now() + timeoutMs;
  while (!exited && Date.now() < deadline) {
    await Promise.race([done, new Promise((r) => setTimeout(r, 2_000))]);
    if (exited) break;
    try {
      await exec('docker', ['exec', name, 'bash', '-c', HEALTH_PROBE], { timeout: 10_000 });
      healthy = true;
      break;
    } catch {
      // not up yet
    }
  }

  const responses: Record<string, string> = {};
  if (healthy) {
    for (const path of fetchPaths) {
      const script = `exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET ${path} HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n' >&3 && cat <&3`;
      const { stdout } = await exec('docker', ['exec', name, 'bash', '-c', script], { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
      responses[path] = stdout;
    }
  }

  const exitedOnItsOwn = exited;
  if (!exited) {
    await exec('docker', ['rm', '-f', name]).catch(() => undefined);
    await Promise.race([done, new Promise((r) => setTimeout(r, 15_000))]);
  }
  return { exited: exitedOnItsOwn, exitCode: exitedOnItsOwn ? exitCode : null, healthy, output, responses };
}

/**
 * Kills the running app container at once (SIGKILL: no graceful shutdown, so
 * a job in progress is abandoned exactly as in a crash). Only for the
 * app-restart project, which runs alone (playwright.config.ts).
 */
export async function killApp(): Promise<void> {
  await exec('docker', [...composeArgs(COMPOSE_FILES), 'kill', '-s', 'SIGKILL', 'app'], { timeout: 60_000 });
}

/** Starts the app container again and waits until /api/health answers 200 through Caddy. */
export async function startAppAndWait(healthUrl: string, timeoutMs = 120_000): Promise<number> {
  const started = Date.now();
  await exec('docker', [...composeArgs(COMPOSE_FILES), 'start', 'app'], { timeout: 60_000 });
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await exec('curl', ['-sk', '-o', '/dev/null', '-w', '%{http_code}', healthUrl], { timeout: 10_000 });
      if (stdout.trim() === '200') return Date.now() - started;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`The app didn't serve ${healthUrl} within ${timeoutMs / 1000} s of restarting`);
}

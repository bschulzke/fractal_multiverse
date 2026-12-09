// Where the stack under test lives, and the test-only values it was started with.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** Reads a value from the environment, or from the repo's .env file (which CI writes). */
export function setting(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  let text: string;
  try {
    text = readFileSync(path.join(REPO_ROOT, '.env'), 'utf8');
  } catch {
    return undefined;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match && match[1] === name) return match[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return undefined;
}

export function requiredSetting(name: string): string {
  const value = setting(name);
  if (!value) throw new Error(`Test setup: set ${name} in the environment or in .env (see tests/acceptance/README.md)`);
  return value;
}

/** The app, through Caddy, as in production. */
export const APP_URL = 'https://localhost';
export const APP_ORIGIN = new URL(APP_URL).origin;
/** The app through a Caddy running the production Caddyfile unchanged (compose.test.yml, caddy-production). */
export const PRODUCTION_PROXY_URL = 'https://localhost:8443';
/** The fake sign-in provider, as the browser reaches it. */
export const FAKE_OAUTH_URL = 'http://localhost:9100';
/** The fake Anthropic API's control endpoints. */
export const FAKE_ANTHROPIC_URL = 'http://localhost:9200';
/** Compose project and files the stack was started with. */
export const COMPOSE_PROJECT = setting('FM_COMPOSE_PROJECT') ?? 'fm-acceptance';
export const COMPOSE_FILES = [
  path.join(REPO_ROOT, 'docker-compose.yml'),
  path.join(REPO_ROOT, 'tests/acceptance/compose.test.yml'),
];

export function databaseUrl(): string {
  const password = encodeURIComponent(requiredSetting('POSTGRES_PASSWORD'));
  return setting('FM_TEST_DATABASE_URL') ?? `postgres://fractal:${password}@127.0.0.1:55432/fractal_multiverse`;
}

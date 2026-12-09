import { randomBytes, randomInt, randomUUID } from 'node:crypto';

/** A fresh synthetic address in 198.18.0.0/15 (reserved for testing), so tests don't share per-IP limits. */
export function newClientIp(): string {
  return `198.${randomInt(18, 20)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
}

/** A fresh synthetic user email. */
export function newEmail(label: string): string {
  return `${label}-${randomBytes(5).toString('hex')}@example.test`;
}

/** A fresh fixture-format key. It is never a real key: real keys start sk-ant-api. */
export function newFixtureKey(): string {
  return `sk-ant-FIXTURE-${randomBytes(20).toString('hex')}`;
}

export { randomUUID };

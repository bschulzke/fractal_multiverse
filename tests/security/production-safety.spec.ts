// Production safety: started with the Production environment, the app refuses
// to run if the test sign-in provider is configured, or if the Anthropic base
// URL is anything but https://api.anthropic.com. Each test first shows that a
// correct production configuration starts, so a refusal can only come from the
// setting under test.
//
// Configuration contract: Auth:TestProvider:PublicUrl and :InternalUrl
// configure the test sign-in provider; Anthropic:BaseUrl the Anthropic API.
import { randomBytes } from 'node:crypto';
import { startProductionApp, type StartupResult } from '../acceptance/support/compose.ts';
import { expect, test } from '../acceptance/support/test.ts';

test.describe.configure({ timeout: 6 * 60_000 });

const production: Record<string, string> = {
  ASPNETCORE_ENVIRONMENT: 'Production',
  Auth__Google__ClientId: 'fixture-google-client-id',
  Auth__Google__ClientSecret: 'fixture-google-client-secret',
  Auth__GitHub__ClientId: 'fixture-github-client-id',
  Auth__GitHub__ClientSecret: 'fixture-github-client-secret',
  ApiKeys__HmacSecret: randomBytes(32).toString('hex'),
  Anthropic__BaseUrl: 'https://api.anthropic.com',
};

function summary(r: StartupResult): string {
  const state = r.exited ? `exited with code ${r.exitCode}` : r.healthy ? 'started and served /api/health' : 'was still running at the timeout';
  return `the app ${state}. Last output: ${r.output.trim().split('\n').slice(-5).join(' | ').slice(0, 600)}`;
}

async function expectCorrectConfigStarts() {
  const control = await startProductionApp(production);
  expect(control.healthy, `Control: a correct production configuration should start, but ${summary(control)}`).toBe(true);
}

function expectRefusal(r: StartupResult, setting: string) {
  expect(r.exited, `expected the app to exit, but ${summary(r)}`).toBe(true);
  expect(r.exitCode, `expected a non-zero exit code, but ${summary(r)}`).not.toBe(0);
  expect(r.output, `the exit message names ${setting}`).toContain(setting);
}

test('in Production, the app refuses to start when the test sign-in provider is configured', async () => {
  await expectCorrectConfigStarts();
  const result = await startProductionApp({
    ...production,
    Auth__TestProvider__PublicUrl: 'http://localhost:9100',
    Auth__TestProvider__InternalUrl: 'http://fake-oauth:9100',
  });
  expectRefusal(result, 'Auth:TestProvider');
});

test('in Production, the app refuses to start when the Anthropic base URL is not https://api.anthropic.com', async () => {
  await expectCorrectConfigStarts();
  for (const url of ['http://fake-anthropic:9200', 'http://api.anthropic.com', 'https://api.anthropic.com.example.test']) {
    await test.step(url, async () => {
      expectRefusal(await startProductionApp({ ...production, Anthropic__BaseUrl: url }), 'Anthropic:BaseUrl');
    });
  }
});

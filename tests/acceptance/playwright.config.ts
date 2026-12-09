import { defineConfig } from '@playwright/test';
import { APP_URL } from './support/env.ts';

// Black-box acceptance and security tests (docs/verification.md, sections 1 and 5).
// They run against the stack started with compose.test.yml; see README.md.
//
// Until the evidence page's publishing gate exists (section 4), the suite
// records pass/fail results only: no screenshots, videos or traces.
export default defineConfig({
  testDir: '..',
  testMatch: ['acceptance/**/*.spec.ts', 'security/**/*.spec.ts'],
  outputDir: 'results/output',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: 4,
  retries: 0,
  forbidOnly: true,
  reporter: [['list'], ['json', { outputFile: 'results/results.json' }]],
  use: {
    baseURL: APP_URL,
    // Caddy serves localhost with its own internal CA.
    ignoreHTTPSErrors: true,
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
});

import { defineConfig } from '@playwright/test';
import { APP_URL } from './support/env.ts';

// Black-box acceptance and security tests (docs/verification.md, sections 1 and 5).
// They run against the stack started with compose.test.yml; see README.md.
//
// Playwright's own screenshots, videos and traces stay off: support/evidence.ts
// records the evidence page's transcripts, and screenshots and video for tests
// tagged @ui, with sensitive elements masked.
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
  reporter: [['list'], ['json', { outputFile: process.env.RESULTS_FILE ?? 'results/results.json' }]],
  // Three passes, run one after the other by scripts/run-all.mjs. The
  // production-startup tests start and remove app containers; on a Linux
  // runner that changes the host's network interfaces, and Chromium aborts
  // navigations in flight with net::ERR_NETWORK_CHANGED. So no browser test
  // runs while they do. The app-restart tests kill and restart the app
  // container itself, so nothing else may run while they do either.
  projects: [
    { name: 'stack', testIgnore: ['**/production-safety.spec.ts', '**/generation-restart.spec.ts'] },
    { name: 'app-restart', testMatch: ['acceptance/generation-restart.spec.ts'] },
    { name: 'production-startup', testMatch: ['security/production-safety.spec.ts'] },
  ],
  use: {
    baseURL: APP_URL,
    // Caddy serves localhost with its own internal CA.
    ignoreHTTPSErrors: true,
    screenshot: 'off',
    video: 'off',
    trace: 'off',
  },
});

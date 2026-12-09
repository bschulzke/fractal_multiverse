// Single import point for test files in tests/acceptance and tests/security,
// so both resolve Playwright from this package. `test` also records evidence
// for every test (support/evidence.ts).
import { test as base } from '@playwright/test';
import { finishTest, startTest } from './evidence.ts';

export { expect, request } from '@playwright/test';

export const test = base.extend<{ evidence: void }>({
  evidence: [
    async ({}, use, testInfo) => {
      startTest();
      await use();
      await finishTest(testInfo);
    },
    { auto: true },
  ],
});
export type { APIRequestContext, APIResponse, Browser, BrowserContext, Page } from '@playwright/test';

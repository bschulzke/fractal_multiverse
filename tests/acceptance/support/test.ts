// Single import point for test files in tests/acceptance and tests/security,
// so both resolve Playwright from this package.
export { test, expect, request } from '@playwright/test';
export type { APIRequestContext, APIResponse, Browser, BrowserContext, Page } from '@playwright/test';

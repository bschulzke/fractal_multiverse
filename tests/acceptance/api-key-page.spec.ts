// The key settings page (SPEC.md, "Handling rules" and "Explanation shown to users").
// Page contract: /settings/api-key has a field labelled "Anthropic API key"
// and a "Save key" button. Elements that can show a key or an email carry
// data-sensitive (docs/verification.md, section 4).
import { apiKeyOf } from './support/db.ts';
import { newValidKey } from './support/fake-anthropic.ts';
import { signIn } from './support/session.ts';
import { expect, test } from './support/test.ts';

test('the key settings page saves a key, then shows only its hint, and marks sensitive elements', { tag: '@ui' }, async ({ browser }) => {
  const session = await signIn(browser);
  const { page } = session.visitor;
  const key = await newValidKey();

  await page.goto('/settings/api-key');
  await expect(page.getByText(/we treat it like a password/i), 'the explanation from SPEC.md').toBeVisible();
  const field = page.getByLabel('Anthropic API key');
  await expect(field).toBeVisible();
  await expect(field, 'the key field carries data-sensitive').toHaveAttribute('data-sensitive');

  await field.fill(key);
  await page.getByRole('button', { name: 'Save key' }).click();
  const hint = page.locator('[data-sensitive]', { hasText: key.slice(-4) });
  await expect(hint.first(), 'the hint is shown, inside a data-sensitive element').toBeVisible();
  expect(await apiKeyOf(session.id), 'the key was stored').toBeDefined();

  // Nothing on the page holds the key any more: not the markup, not any field's value.
  await page.reload();
  await expect(hint.first()).toBeVisible();
  const html = await page.content();
  const values = await page.locator('input, textarea').evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));
  expect(html.includes('sk-ant-'), 'the page markup contains "sk-ant-"').toBe(false);
  expect(values.filter((v) => v.includes('sk-ant-')), 'field values containing "sk-ant-"').toEqual([]);

  // Every text field, and any visible copy of the user's email, is marked data-sensitive.
  const unmarkedFields = await page
    .locator('input:not([type=hidden]):not([type=submit]):not([type=button]), textarea')
    .evaluateAll((els) => els.filter((el) => !el.closest('[data-sensitive]')).map((el) => el.outerHTML));
  expect(unmarkedFields, 'text fields without data-sensitive').toEqual([]);
  const unmarkedEmails = await page.evaluate((email) => {
    const found: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.textContent?.includes(email) && !n.parentElement?.closest('[data-sensitive]')) found.push(n.textContent);
    }
    return found;
  }, session.email);
  expect(unmarkedEmails, 'visible copies of the email outside data-sensitive elements').toEqual([]);
});

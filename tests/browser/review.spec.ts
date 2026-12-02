import { expect, test } from '@playwright/test';

test('Buyersite homepage fits the viewport and its workflow link works', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('requestfailed', (request) => errors.push(request.url()));
  page.on('response', (response) => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });

  expect((await page.goto('/'))?.status()).toBe(200);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('h1')).toHaveCount(1);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('designed.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    await page.evaluate(() => innerWidth),
  );

  const clipped = await page.locator('.luxury-photo b').evaluate((title) => {
    const card = title.closest('.system-visual')!.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(title);
    const text = range.getBoundingClientRect();
    return text.right > card.right || text.left < card.left;
  });
  expect(clipped).toBe(false);
  await page.screenshot({ path: info.outputPath('homepage.png'), fullPage: true });

  await page.getByRole('link', { name: 'See how it works' }).click();
  await expect(page).toHaveURL(/#workflow$/);
  await expect(page.locator('#workflow')).toBeInViewport();
  expect(errors).toEqual([]);
});

test('privacy and 404 routes render the Buyersite shell', async ({ page }) => {
  expect((await page.goto('/privacy/'))?.status()).toBe(200);
  await expect(page.locator('h1')).toContainText('Privacy');
  expect((await page.goto('/missing-page/'))?.status()).toBe(404);
  await expect(page.locator('h1')).toHaveCount(1);
});

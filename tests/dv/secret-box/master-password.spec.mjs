import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const origin = 'http://127.0.0.1:56183/';
const assets = new Map();
test.beforeAll(async () => {
  const result = await build({
    configFile: false, root: resolve(import.meta.dirname, '../../..'), logLevel: 'error',
    plugins: [react()], define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false, target: 'esnext',
      lib: { entry: resolve(import.meta.dirname, 'master-password.fixture.tsx'),
        formats: ['es'], fileName: () => 'fixture.js', cssFileName: 'fixture' },
    },
  });
  for (const bundle of [result].flat()) {
    for (const asset of bundle.output) {
      assets.set(origin + asset.fileName, asset.type === 'chunk' ? asset.code : asset.source);
    }
  }
});

test.beforeEach(async ({ page }) => {
  test.setTimeout(120_000);
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url === origin) return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>',
    });
    if (!assets.has(url)) return route.abort();
    return route.fulfill({ contentType: url.endsWith('.css') ? 'text/css' : 'text/javascript', body: assets.get(url) });
  });
  await page.goto(origin);
  await expect(page.locator('#masterPwd')).toBeVisible();
});

const original = 'Aa1234567!';
const next = 'Bb2345678?';
test('DV01 master password validation prevents writes and supports creation and change', async ({ page }) => {
  const writes = () => page.evaluate(() => window.fixture.writes());
  const setup = async (value, confirm = value) => {
    await page.locator('#masterPwd').fill(value);
    await page.locator('#masterPwd2').fill(confirm);
    await page.locator('form button[type=submit]').click();
  };
  const error = page.locator('.notice.error');
  await setup('Aa12345678');
  await expect(page.locator('#master-rules')).toContainText('Special character');
  await expect(error).toContainText('requirements');
  await setup(original, next);
  await expect(error).toContainText('match');
  expect(await writes()).toBe(0);
  await setup(original);
  const form = page.locator('#change-password');
  await expect(form).toBeVisible({ timeout: 30_000 });
  const initial = await writes();
  const inputs = form.locator('input[type=password]');
  await form.getByRole('checkbox').check();
  const change = async (current, value, confirm = value) => {
    await inputs.nth(0).fill(current);
    await inputs.nth(1).fill(value);
    await inputs.nth(2).fill(confirm);
    await page.locator('button[form=change-password]').click();
  };
  await change(original, 'bb2345678?');
  await expect(page.locator('#new-master-rules')).toContainText('Uppercase');
  await expect(error).toContainText('requirements');
  await change(original, next, original);
  await expect(error).toContainText('match');
  await change('wrong', next);
  await expect(error).toContainText('incorrect', { timeout: 30_000 });
  expect(await writes()).toBe(initial);
  await change(original, next);
  await expect(page.getByText('changed', { exact: true })).toBeVisible({ timeout: 30_000 });
  await page.evaluate(value => window.fixture.unlock(value), next);
});

test('DV02 short legacy master unlocks, restores and rotates while short site passwords survive', async ({ page }) => {
  expect(await page.evaluate(value => window.fixture.legacy('old', value), next)).toBe(true);
});

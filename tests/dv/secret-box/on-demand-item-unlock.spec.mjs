import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const origin = 'http://127.0.0.1:56173/';
const initial = ['Recognized:wrap', 'Recognized:summary'];
const files = new Map();

test.beforeAll(async () => {
  const result = await build({
    configFile: false, root: resolve(import.meta.dirname, '../../..'), logLevel: 'error',
    plugins: [react()], define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false, target: 'esnext',
      lib: { entry: resolve(import.meta.dirname, 'on-demand-item-unlock.fixture.tsx'),
        formats: ['es'], fileName: () => 'fixture.js', cssFileName: 'fixture' },
    },
  });
  for (const bundle of [result].flat()) {
    for (const output of bundle.output) {
      files.set(origin + output.fileName, output.type === 'chunk' ? output.code : output.source);
    }
  }
});

test.beforeEach(async ({ page }) => {
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url === origin) return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>',
    });
    if (!files.has(url)) return route.abort();
    return route.fulfill({ contentType: url.endsWith('.css') ? 'text/css' : 'text/javascript', body: files.get(url) });
  });
});

const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const card = (page, name) => page.locator('.card').filter({ has: button(page, name) });
const locked = (page, index) => page.getByRole('button', { name: new RegExp('Unlock item.*abc0000' + index) });
const events = (page) => page.evaluate(() => window.fixture.events.splice(0));
const copies = (page) => page.evaluate(() => window.fixture.copies);

async function start(page, empty = false) {
  await page.goto(origin);
  await page.evaluate((empty) => window.fixture.start(empty), empty);
  if (!empty) {
    await expect(button(page, 'Alpha')).toBeVisible();
    expect(await events(page)).toEqual(initial);
  }
}

async function reopen(page) {
  await button(page, 'Lock now').click();
  await button(page, 'Reopen fixture').click();
  await expect(button(page, 'Alpha')).toBeVisible();
}

test('T02 browse, filter and focus a mixed vault without opening passwords or bodies', async ({ page }) => {
  await start(page, true);
  await expect(page.getByText('No matching items')).toBeVisible();
  expect(await events(page)).toEqual([]);

  await start(page);
  await locked(page, 0).focus();
  await page.keyboard.press('Tab');
  await expect(locked(page, 1)).toBeFocused();
  const search = page.getByRole('searchbox');
  await search.fill('alpha@example.test');
  await expect(button(page, 'Alpha')).toBeVisible();
  await expect(button(page, 'Beta')).toHaveCount(0);
  await search.fill('Alpha-private-note');
  await expect(page.locator('.card')).toHaveCount(0);
  await page.locator('.sidebar').getByRole('button', { name: /All items/ }).click();
  await button(page.locator('.segment'), 'Articles').click();
  await expect(page.locator('.card')).toHaveCount(1);
  await expect(button(page, 'Recognized')).toBeVisible();
  await page.locator('.sidebar').getByRole('button', { name: /Encrypted article/ }).click();
  await expect(locked(page, 0)).toBeVisible();
  await search.fill('Recogn');
  await expect(page.locator('.article-list-item')).toHaveCount(1);
  await search.fill('journal');
  await page.locator('.article-list-item').focus();
  await page.keyboard.press('Enter');
  await expect(button(page, 'Decrypt and read')).toBeVisible();
  await expect(page.getByText('Recognized-body')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await search.clear();
  await page.setViewportSize({ width: 375, height: 720 });
  await expect(locked(page, 1)).toBeInViewport();
  expect(await events(page)).toEqual([]);
});

test('T03 reveal, copy and edit only the requested password', async ({ page }) => {
  await start(page);
  const alpha = card(page, 'Alpha');
  await button(alpha, 'Show').click();
  await expect(alpha.locator('.plain')).toHaveText('Alpha-synthetic-value');
  await button(alpha, 'Hide').click();
  await expect(alpha.locator('.plain')).toHaveCount(0);
  await button(alpha, 'Copy password').click();
  await expect.poll(() => copies(page)).toEqual(['Alpha']);
  await button(page, 'Alpha').click();
  const detail = page.getByRole('dialog', { name: 'Alpha' });
  await expect(detail.locator('.credential-value')).toHaveText('••••••••••••');
  await expect(detail.getByText('Alpha-private-note')).toBeVisible();
  await button(detail, 'Show password').click();
  await expect(detail.locator('.credential-value')).toHaveText('Alpha-synthetic-value');
  await button(detail.locator('.modal-foot'), 'Copy password').click();
  await expect.poll(() => copies(page)).toEqual(['Alpha', 'Alpha']);
  await button(detail, 'Edit').click();
  const editor = page.locator('#item-editor');
  await expect(editor.locator('input[type=password]')).toHaveValue('Alpha-synthetic-value');
  await expect(editor.locator('textarea')).toHaveValue('Alpha-private-note');
  await editor.locator('textarea').fill('Updated synthetic note');
  await button(page, 'Save changes').click();
  await expect(editor).toHaveCount(0);
  await button(page, 'Alpha').click();
  await expect(detail.getByText('Updated synthetic note')).toBeVisible();
  const reads = await events(page);
  expect(reads).toContain('Alpha:secret');
  expect(new Set(reads)).toEqual(new Set(['Alpha:wrap', 'Alpha:secret']));
});

test('T04 identify legacy entries individually, respect trash and remember only article summaries', async ({ page }) => {
  await start(page);
  await locked(page, 0).press('Enter');
  const detail = page.getByRole('dialog', { name: 'Legacy' });
  await expect(detail.locator('.credential-value')).toHaveText('••••••••••••');
  await expect(detail.getByText('Legacy-private-note')).toBeVisible();
  await button(detail, 'Close').click();
  expect(new Set(await events(page))).toEqual(new Set(['Legacy:wrap', 'Legacy:summary', 'Legacy:secret']));

  await locked(page, 1).click();
  await expect(page.locator('.article-pane h2')).toHaveText('Unknown');
  await expect(page.getByText('Unknown-body')).toHaveCount(0);
  expect(await events(page)).toEqual(['Unknown:wrap', 'Unknown:summary']);
  await button(page, 'Decrypt and read').click();
  await expect(page.getByText('Unknown-body')).toBeVisible();
  expect(new Set(await events(page))).toEqual(new Set(['Unknown:wrap', 'Unknown:summary', 'Unknown:secret']));
  await button(page, 'Close').click();

  await locked(page, 2).click();
  await expect(page.getByRole('heading', { name: 'Trash' })).toBeVisible();
  const discarded = card(page, 'Discarded');
  await expect(button(discarded, 'Restore')).toBeVisible();
  await expect(button(discarded, 'Delete permanently')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Discarded-body')).toHaveCount(0);
  expect(await events(page)).toEqual(['Discarded:wrap', 'Discarded:summary']);

  await reopen(page);
  await expect(locked(page, 0)).toBeVisible();
  await expect(page.locator('.locked-items-list button')).toHaveCount(1);
  expect(await events(page)).toEqual([...initial, 'Unknown:wrap', 'Unknown:summary', 'Discarded:wrap', 'Discarded:summary']);
});

async function pauseAlpha(page, action) {
  await page.evaluate(() => window.fixture.delayNext('Alpha:secret'));
  await action();
  await page.waitForFunction(() => window.fixture.paused);
}

async function release(page) {
  await page.evaluate(async () => {
    window.fixture.release();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

test('T06 late results cannot reveal, edit or copy after switching, closing or locking', async ({ page }) => {
  await start(page);
  const alpha = card(page, 'Alpha');
  const beta = card(page, 'Beta');
  await pauseAlpha(page, () => button(alpha, 'Show').click());
  await button(beta, 'Show').click();
  await expect(beta.locator('.plain')).toHaveText('Beta-synthetic-value');
  await release(page);
  await expect(alpha.locator('.plain')).toHaveCount(0);
  await expect(beta.locator('.plain')).toHaveText('Beta-synthetic-value');

  await button(page, 'Alpha').click();
  await expect(beta.locator('.plain')).toHaveCount(0);
  const detail = page.getByRole('dialog', { name: 'Alpha' });
  await expect(detail.getByText('Alpha-private-note')).toBeVisible();
  await pauseAlpha(page, () => button(detail, 'Edit').click());
  await button(detail, 'Close').click();
  await release(page);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Alpha-private-note')).toHaveCount(0);

  await pauseAlpha(page, () => button(alpha, 'Copy password').click());
  await button(page, 'Beta').click();
  await expect(page.getByText('Beta-private-note')).toBeVisible();
  await release(page);
  expect(await copies(page)).toEqual([]);
  await page.keyboard.press('Escape');

  await pauseAlpha(page, () => button(alpha, 'Show').click());
  await reopen(page);
  await release(page);
  await expect(page.locator('.plain, dialog, #item-editor')).toHaveCount(0);
  await expect(button(alpha, 'Show')).toBeVisible();
  expect(await copies(page)).toEqual([]);
});

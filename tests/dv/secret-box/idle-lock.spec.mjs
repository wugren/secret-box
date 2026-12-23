import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const origin = 'http://127.0.0.1:56173/';
const files = new Map();
const password = 'Fixture-old1!';
const replacement = 'Fixture-next2!';
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const status = (page) => page.evaluate(() => window.fixture.status);

test.beforeAll(async () => {
  const account = {
    name: 'fixture-account', enforce: 'pre',
    resolveId(id) { if (id.endsWith('/buckyos-client')) return '\0fixture-account'; },
    load(id) {
      if (id !== '\0fixture-account') return;
      return `
        export async function loadIdentity() {
          return { kind: 'account', user_id: 'fixture-user', did: 'did:bns:fixture-user', show_name: 'Fixture' };
        }
        export const signIn = loadIdentity;
        export function getVaultBucketClient() { return {}; }
        export function connectDesktopFrame() {}
        export async function ensureBuckyOS() { throw new Error('Use browser language'); }
      `;
    },
  };
  const result = await build({
    configFile: false, root: resolve(import.meta.dirname, '../../..'), logLevel: 'error',
    plugins: [account, react()], define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false, target: 'esnext',
      lib: { entry: resolve(import.meta.dirname, 'idle-lock.fixture.tsx'),
        formats: ['es'], fileName: () => 'fixture.js', cssFileName: 'fixture' },
    },
  });
  for (const bundle of [result].flat()) {
    for (const output of bundle.output) {
      files.set(origin + output.fileName, output.type === 'chunk' ? output.code : output.source);
    }
  }
});

async function unlock(page, value = password) {
  await page.locator('#masterPwd').fill(value);
  await button(page, 'Unlock vault').click();
  await expect(button(page, 'Alpha')).toBeVisible();
}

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
  await page.clock.install({ time: new Date('2026-01-01T10:00:00Z') });
  await page.goto(origin);
  await unlock(page);
});

async function locked(page) {
  await expect(button(page, 'Unlock vault')).toBeVisible();
  await expect(page.locator('.app, .plain, dialog, #item-editor')).toHaveCount(0);
  await expect(page.getByText('fixture-secret')).toHaveCount(0);
  expect(await status(page)).toMatchObject({ locked: true, copies: 0 });
}

async function reveal(page) {
  await button(page, 'Show').click();
  await expect(page.locator('.plain')).toHaveText('fixture-secret');
}

test('DV03 valid activity renews the deadline and five full idle minutes clear the vault', async ({ page }) => {
  await reveal(page);
  await page.clock.pauseAt(new Date('2026-01-01T10:01:00Z'));
  await page.keyboard.press('Shift');
  await page.clock.fastForward(299999);
  await expect(page.locator('.plain')).toHaveText('fixture-secret');
  await page.clock.fastForward(1);
  await locked(page);
  await page.clock.resume();
  await unlock(page);
  await reveal(page);
});

for (const event of ['visibilitychange', 'click']) {
  test('DV03 overdue ' + event + ' before the timer cannot renew or copy', async ({ page }) => {
    await reveal(page);
    // Advance wall time without running the suspended tab's scheduled timer.
    await page.clock.setSystemTime(new Date('2026-01-01T10:06:00Z'));
    if (event === 'click') await button(page, 'Copy password').click();
    else await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await locked(page);
    expect((await status(page)).reads).toBe(1);
  });
}

async function pause(page, operation) {
  await page.evaluate((name) => window.fixture.pause(name), operation);
}

async function lockDuring(page, expired = false) {
  await page.waitForFunction(() => window.fixture.paused);
  if (expired) await page.clock.fastForward(300000);
  else await button(page.getByRole('dialog'), 'Lock now').click();
  await locked(page);
  await expect(button(page, 'Unlock vault')).toBeDisabled();
  await page.evaluate(() => window.fixture.release());
  await expect(button(page, 'Unlock vault')).toBeEnabled();
  await locked(page);
}

test('DV04 a queued credential cannot copy when the deadline passed before timer delivery', async ({ page }) => {
  await pause(page, 'read');
  await button(page, 'Copy password').click();
  await page.waitForFunction(() => window.fixture.paused);
  await page.clock.setSystemTime(new Date('2026-01-01T10:06:00Z'));
  await page.evaluate(() => window.fixture.release());
  await locked(page);
  await unlock(page);
  await reveal(page);
});

test('DV04 idle lock hides a pending edit and the committed result survives reopening', async ({ page }) => {
  await button(page, 'Alpha').click();
  await expect(page.getByText('original note')).toBeVisible();
  await button(page.getByRole('dialog'), 'Edit').click();
  await page.locator('#item-editor textarea').fill('saved while locked');
  await pause(page, 'save');
  await button(page, 'Save changes').click();
  await lockDuring(page, true);
  await unlock(page);
  await button(page, 'Alpha').click();
  await expect(page.getByText('saved while locked')).toBeVisible();
});

test('DV04 manual lock during pointer publication keeps the retired session locked', async ({ page }) => {
  await button(page.locator('.sidebar'), 'Change master password').click();
  const dialog = page.getByRole('dialog');
  const fields = dialog.locator('input[type=password]');
  for (const [index, value] of [password, replacement, replacement].entries()) await fields.nth(index).fill(value);
  await dialog.getByRole('checkbox').check();
  await pause(page, 'publish');
  await button(dialog, 'Re-encrypt and change password').click();
  await lockDuring(page);
  expect((await status(page)).version).toBe(2);
  await unlock(page, replacement);
  await reveal(page);
});

test('DV04 manual lock during import ignores a delayed storage failure', async ({ page }) => {
  await button(page.locator('.sidebar'), 'Backup and restore').click();
  const dialog = page.getByRole('dialog');
  await button(dialog, 'Import backup').click();
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'fixture.zip', mimeType: 'application/zip', buffer: Buffer.from('unread'),
  });
  const fields = dialog.locator('input[type=password]');
  await fields.nth(0).fill(password);
  await fields.nth(1).fill(password);
  await dialog.getByRole('checkbox').check();
  await pause(page, 'import');
  await button(dialog, 'Import and overwrite').click();
  await lockDuring(page);
  await expect(page.locator('.notice.error')).toHaveCount(0);
  expect((await status(page)).version).toBe(1);
  await unlock(page);
  await reveal(page);
});

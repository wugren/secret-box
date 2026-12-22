import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createKeyring, newUuid } from '../../../shared/vault/crypto.ts';

const defaultOrigin = 'http://127.0.0.1:56173';
const webRoot = process.env.SECRET_BOX_DV_WEB_ROOT ?? resolve(import.meta.dirname, '../../../web/dist');
const downloadPath = '/downloads/secret-box-extension.zip';
const appId = 'secret-box.wugren100.bns.did';
const identity = {
  kind: 'account',
  user_id: 'fixture-user',
  did: 'did:bns:fixture-user',
  user_type: 'admin',
  show_name: 'Fixture User',
  zone_host: '127.0.0.1:56173',
  auth_method: 'password',
  restricted: false,
  password_set: true,
};
const external = {
  kind: 'external',
  did: 'did:web:visitor.example',
  show_name: 'External Fixture',
  zone_host: identity.zone_host,
  auth_method: 'did_federation',
  restricted: true,
  scopes: [],
};
const bucketId = `user/${appId}/${identity.user_id}/secret_box`;
const pointerPath = `/bucket/v1/${bucketId}/current.json`;
const pointer = {
  format: 'secret-vault-pointer',
  pointer_version: 1,
  generation: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  updated_at: '2026-01-01T00:00:00.000Z',
};

function fixtureToken(subject) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [
    encode({ alg: 'EdDSA' }),
    encode({ iss: 'verify-hub', appid: appId, sub: subject, exp: Math.floor(Date.now() / 1000) + 600 }),
    'fixture',
  ].join('.');
}

async function openApp(page, session, pointerStatus, pointerReady, { origin = defaultOrigin, keyring } = {}) {
  const bucketCalls = [];
  const bucketRequests = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/bucket/v1/')) {
      bucketRequests.push({ method: request.method(), path: url.pathname });
    }
    if (url.origin !== origin) return route.abort();

    if (url.pathname === '/1.0/identifiers/self') {
      return route.fulfill({ json: { hostname: url.host } });
    }
    if (url.pathname === '/sso_refresh') {
      if (!session) return route.fulfill({ status: 401 });
      const subject = session.kind === 'account' ? session.user_id : session.did;
      return route.fulfill({ json: { session_token: fixtureToken(subject), identity: session } });
    }
    if (url.pathname === '/kapi/nfs-server/') {
      const { method, params, sys } = request.postDataJSON();
      bucketCalls.push({ method, params, authorized: Boolean(sys[1]) });
      if (keyring && method === 'bucket.list_objects') {
        return route.fulfill({ json: { result: { items: [], common_prefixes: [] }, sys: [sys[0]] } });
      }
      const reply = pointerStatus === 'present'
        ? { result: { binding: { version: 1, etag: 'fixture-etag', obj_id: 'fixture-pointer-object' } } }
        : { error: `${pointerStatus}: fixture`, code: pointerStatus };
      return route.fulfill({ json: { ...reply, sys: [sys[0]] } });
    }
    if (url.pathname === pointerPath) {
      await pointerReady;
      return route.fulfill({ json: pointer });
    }
    if (keyring && url.pathname === `/bucket/v1/${bucketId}/generations/${pointer.generation}/keyring.json`) {
      return route.fulfill({ json: keyring });
    }
    if (url.pathname === downloadPath) return route.continue();
    if (url.pathname === '/') {
      return route.fulfill({ path: resolve(webRoot, 'index.html') });
    }
    if (/^\/assets\/[\w.-]+\.(js|css)$/.test(url.pathname)) {
      return route.fulfill({ path: resolve(webRoot, url.pathname.slice(1)) });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto(origin);
  return { bucketCalls, bucketRequests };
}

const pointerHead = {
  method: 'bucket.head',
  params: { bucket_id: bucketId, key: 'current.json' },
  authorized: true,
};

async function expectItemRecovery(page) {
  await page.getByRole('button', { name: 'Recover an item' }).click();
  await expect(page.getByRole('dialog', { name: 'Recover an item' })).toBeVisible();
}

test('a desktop account session opens setup for a missing pointer', async ({ page }) => {
  const { bucketCalls, bucketRequests } = await openApp(page, identity, 'no_such_key');
  await expect(page.getByRole('heading', { name: 'Create vault' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in to BuckyOS' })).toHaveCount(0);
  expect(bucketCalls).toEqual([pointerHead]);
  expect(bucketRequests).toEqual([]);
  await expectItemRecovery(page);
});

test('a desktop account session opens the master-password prompt for an existing pointer', async ({ page }) => {
  const pending = Promise.withResolvers();
  const { bucketCalls, bucketRequests } = await openApp(page, identity, 'present', pending.promise);
  const recovery = page.getByRole('button', { name: 'Recover an item' });
  await expect(page.getByText('Checking identity and vault status…')).toBeVisible();
  await expect(recovery).toHaveCount(0);
  pending.resolve();
  await expect(page.getByPlaceholder('Enter master password')).toBeVisible();
  await expect(recovery).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Unlock vault' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in to BuckyOS' })).toHaveCount(0);
  await expect(page.locator('.notice.error')).toHaveCount(0);
  expect(bucketCalls).toEqual([pointerHead]);
  expect(bucketRequests).toEqual([{ method: 'GET', path: pointerPath }]);
  await page.getByPlaceholder('Enter master password').fill('fixture-password');
  await page.getByRole('button', { name: 'Unlock vault' }).click();
  await expect.poll(() => bucketCalls[1]).toEqual(pointerHead);
});

test('a missing bucket surfaces a storage failure instead of setup', async ({ page }) => {
  const { bucketCalls, bucketRequests } = await openApp(page, identity, 'bucket_not_found');
  await expect(page.getByText('Couldn’t access BuckyOS storage')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Create vault' })).toHaveCount(0);
  expect(bucketCalls).toEqual([pointerHead]);
  expect(bucketRequests).toEqual([]);
});

for (const [label, session] of [['anonymous', null], ['external', external]]) {
  test(`${label} visitors need sign-in and do not access the vault`, async ({ page }) => {
    const { bucketCalls, bucketRequests } = await openApp(page, session, 'no_such_key');
    await expect(page.getByRole('button', { name: 'Sign in to BuckyOS' })).toBeVisible();
    await expect(page.getByLabel('Master password', { exact: true })).toHaveCount(0);
    expect(bucketCalls).toEqual([]);
    expect(bucketRequests).toEqual([]);
    await expectItemRecovery(page);
  });
}

test.describe('extension download', () => {
  const password = 'fixture-unlock-passphrase';
  const downloadName = 'Download browser extension';
  const helpName = 'How to install the browser extension';
  let server, origin, zip, keyring;
  const requests = [];

  test.beforeAll(async () => {
    ({ keyring } = await createKeyring(password, newUuid(), pointer.generation, true));
    zip = await readFile(resolve(webRoot, downloadPath.slice(1)));
    // Chromium handles downloads outside Playwright's page.route interception.
    server = createServer((request, response) => {
      if (request.url !== downloadPath) return response.writeHead(404).end();
      requests.push(request.method);
      response.writeHead(200, { 'Content-Type': 'application/zip' }).end(zip);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  test.afterAll(() => server?.close());

  async function downloadZip(page) {
    const link = page.getByRole('link', { name: downloadName });
    await expect(link).toHaveAttribute('href', downloadPath);
    const pending = page.waitForEvent('download');
    await link.click();
    const download = await pending;
    expect(download.url()).toBe(origin + downloadPath);
    expect(download.suggestedFilename()).toBe('secret-box-extension.zip');
    expect((await readFile(await download.path())).equals(zip)).toBe(true);
    await expect(page).toHaveURL(origin + '/');
  }

  test('T-005 downloads the packaged ZIP before and after unlock without losing state', async ({ page }) => {
    await openApp(page, identity, 'present', undefined, { origin, keyring });
    const master = page.getByPlaceholder('Enter master password');
    await master.fill(password);
    const before = requests.length;
    await downloadZip(page);
    await expect(master).toHaveValue(password);
    await page.getByRole('button', { name: 'Unlock vault' }).click();
    const search = page.getByRole('searchbox');
    await search.fill('retained search');
    await downloadZip(page);
    await expect(search).toHaveValue('retained search');
    expect(requests.slice(before)).toEqual(['GET', 'GET']);
  });

  test('T-006 shows installation steps without downloading and closes by toggle, outside click and Escape', async ({ page }) => {
    const before = requests.length;
    await openApp(page, null, 'no_such_key', undefined, { origin });
    const signIn = page.getByRole('button', { name: 'Sign in to BuckyOS' });
    await expect(signIn).toBeVisible();
    const toggle = page.getByRole('button', { name: helpName });
    const help = page.getByRole('region', { name: helpName });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(help.getByRole('listitem')).toHaveText([
      /Extract.*ZIP/, /address bar.*chrome:\/\/extensions.*edge:\/\/extensions/s,
      /Developer mode/, /Load unpacked.*folder.*manifest\.json/,
    ]);
    await toggle.click();
    await expect(help).toBeHidden();
    await toggle.click();
    await expect(help).toBeVisible();
    await page.mouse.click(8, 8);
    await expect(help).toBeHidden();
    await page.getByRole('link', { name: downloadName }).focus();
    await page.keyboard.press('Tab');
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();
    await signIn.click({ trial: true });
    expect(requests).toHaveLength(before);
  });

  async function checkLocales(page) {
    for (const [locale, name, label, step] of [
      ['zh-CN', '下载浏览器扩展', '如何安装浏览器扩展', '开发者模式'],
      ['ar', 'تنزيل إضافة المتصفح', 'كيفية تثبيت إضافة المتصفح', 'وضع المطوّر'],
      ['fr', 'Télécharger l’extension du navigateur', 'Comment installer l’extension du navigateur', 'mode développeur'],
      ['en', downloadName, helpName, 'Developer mode'],
    ]) {
      await page.evaluate(locale => {
        Object.defineProperty(navigator, 'languages', { configurable: true, value: [locale] });
        window.dispatchEvent(new Event('languagechange'));
      }, locale);
      const link = page.getByRole('link', { name, exact: true });
      await expect(link).toBeInViewport({ ratio: 1 });
      const toggle = page.getByRole('button', { name: label });
      await expect(toggle).toBeInViewport({ ratio: 1 });
      await toggle.click();
      const help = page.getByRole('region', { name: label });
      await expect(help).toContainText(step);
      await expect(help).toBeInViewport({ ratio: 1 });
      expect(await help.evaluate(el => ({
        helpOverflow: el.scrollWidth - el.clientWidth,
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
      })), locale).toEqual({ helpOverflow: 0, pageOverflow: 0 });
      await page.keyboard.press('Escape');
      await expect(help).toBeHidden();
    }
  }

  for (const width of [1280, 561, 375]) {
    test(`T-007 localized controls fit at ${width}px with usable forms, search and create`, async ({ page }) => {
      await page.setViewportSize({ width, height: 760 });
      await openApp(page, identity, 'no_such_key', undefined, { origin });
      await page.locator('#masterPwd').fill(password);
      await checkLocales(page);
      await page.locator('#masterPwd2').fill(password);
      await expect(page.locator('#masterPwd')).toHaveValue(password);
      await page.getByRole('button', { name: 'Create vault' }).click({ trial: true });
      await page.unrouteAll();
      await openApp(page, identity, 'present', undefined, { origin, keyring });
      await page.getByPlaceholder('Enter master password').fill(password);
      await page.getByRole('button', { name: 'Unlock vault' }).click();
      const search = page.getByRole('searchbox');
      await expect(search).toBeVisible();
      await checkLocales(page);
      await search.click();
      await search.fill('test');
      await expect(search).toHaveValue('test');
      await page.getByRole('banner').getByRole('button', { name: 'New password', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
    });
  }
});

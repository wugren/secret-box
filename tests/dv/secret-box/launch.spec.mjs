import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';

const origin = 'http://127.0.0.1:56173';
const webRoot = process.env.SECRET_BOX_DV_WEB_ROOT ?? resolve(import.meta.dirname, '../../../web/dist');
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

async function openApp(page, session, pointerStatus, pointerReady) {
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
      const reply = pointerStatus === 'present'
        ? { result: { binding: { version: 1, etag: 'fixture-etag', obj_id: 'fixture-pointer-object' } } }
        : { error: `${pointerStatus}: fixture`, code: pointerStatus };
      return route.fulfill({ json: { ...reply, sys: [sys[0]] } });
    }
    if (url.pathname === pointerPath) {
      await pointerReady;
      return route.fulfill({ json: pointer });
    }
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

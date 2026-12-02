import { expect, test, chromium } from '@playwright/test';
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { build } from 'vite';

const root = resolve(import.meta.dirname, '../../..');
const loginOrigin = 'https://id1.cloud.huawei.com';
const huaweiLogin = loginOrigin + '/CAS/portal/loginAuth.html';
const otherOrigin = 'https://other.example.test';
const appOrigin = 'https://vault.example.test';
const master = 'fixture-master-password';
let extensionDirectory;

test.describe.configure({ mode: 'parallel' });

const fields = '<input id="user" name="username" autocomplete="username" required>' +
  '<input id="password" name="password" type="password" autocomplete="current-password" required>';
const authenticated = '<main><h1>Account home</h1><a href="/login">Sign out</a></main>';
const secretFixtures = { alice: 'fixture-A1!', bob: 'fixture-B2!' };

function loginHtml(style, outcome) {
  const next = outcome === 'fail'
    ? 'document.querySelector("#password").setAttribute("aria-invalid","true")'
    : outcome === 'replace' ? 'document.querySelector("form").outerHTML=' + JSON.stringify('<form>' + fields + '</form>')
    : outcome === 'restore' ? 'const form=document.querySelector("form");form.hidden=true;setTimeout(()=>form.hidden=false,150)'
    : outcome === 'unclear' ? 'document.querySelector("#status").textContent = "Working"'
      : 'document.querySelector("main").outerHTML = ' + JSON.stringify(authenticated);
  const extras = '<p id="status"></p><button type="button" id="other">Learn more</button>';
  if (style === 'user-step') return '<main><form action="/password-step">' +
    '<input id="user" autocomplete="username" required><button id="login">Next</button></form></main>';
  if (style === 'change' || style === 'change-no-user') return '<main><form onsubmit="event.preventDefault(); this.reset()">' +
    (style === 'change' ? '<input id="user" autocomplete="username" required>' : '<span id="user">Change password</span>') +
    '<input id="password" type="password" autocomplete="current-password" required>' +
    '<input id="fresh" type="password" autocomplete="new-password" required>' +
    '<input id="confirm" type="password" autocomplete="new-password" required><button id="login">Change</button></form></main>';
  if (style === 'dynamic') return '<main><form action="/api-login">' + fields +
    '<button type="button" id="login">Connect</button></form></main><aside id="result"></aside>';
  if (style === 'parent') return '<main id="user"><iframe width="450" height="420" src="' + loginOrigin +
    '/frame-login" title="first"></iframe><iframe width="450" height="420" src="' +
    loginOrigin + '/frame-login" title="second"></iframe></main>';
  const script = '<script>function login(){' + next + '}</script>';
  if (style === 'native') return '<main><form method="post" action="' + (outcome === 'fail' ? '/login-retry' : '/done') + '">' + fields +
    '<button type="submit" id="login">Log in</button></form>' + extras + '</main>';
  if (style === 'flutter') return '<main><flutter-view><flt-semantics-host><flt-semantics role="group">' +
    fields + '<flt-semantics role="button" id="login" onclick="login()">Log in</flt-semantics>' +
    '</flt-semantics></flt-semantics-host></flutter-view></main>' + script;
  const huaweiFields = fields.replace('id="user"', 'id="user" ht="input_pwdlogin_account"')
    .replace('id="password"', 'id="password" ht="input_pwdlogin_pwd" onkeydown="if(event.key===\'Enter\'){event.preventDefault();login()}"');
  return '<main><form>' + huaweiFields + '</form><div ht="click_pwdlogin_submitLogin" id="login" onclick="login()">' +
    '<span>登录</span></div>' + extras + '</main>' + script;
}

test.beforeAll(async () => {
  extensionDirectory = await mkdtemp(resolve(tmpdir(), 'secret-box-extension-dv-'));
  await cp(resolve(root, 'extension/dist'), extensionDirectory, { recursive: true });
  const assets = resolve(extensionDirectory, 'assets');
  const workerFile = (await readdir(assets)).find((name) => /^vault-worker-.*\.js$/u.test(name));
  if (!workerFile) throw new Error('Build the extension before running these cases');
  const fixture = resolve(import.meta.dirname, 'extension-zone.fixture.ts');
  await build({
    configFile: false, root, logLevel: 'error',
    plugins: [{
      name: 'dv-zone-transport',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source === './zone' && basename(importer ?? '') === 'vault-worker.ts') return fixture;
      },
    }],
    build: {
      outDir: assets, emptyOutDir: false,
      lib: { entry: resolve(root, 'extension/vault-worker.ts'), formats: ['es'], fileName: () => workerFile },
    },
  });
});

test.afterAll(async () => {
  if (extensionDirectory) await rm(extensionDirectory, { recursive: true, force: true });
});

const browserTest = test.extend({
  run: async ({}, use) => {
    const profile = await mkdtemp(resolve(tmpdir(), 'secret-box-browser-dv-'));
    const preferences = resolve(profile, 'Default/Preferences');
    await mkdir(dirname(preferences), { recursive: true });
    await writeFile(preferences, JSON.stringify({
      credentials_enable_service: false, profile: { password_manager_enabled: false },
    }));
    let context;
    try {
      context = await chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: true,
        executablePath: process.env.SECRET_BOX_CHROMIUM_EXECUTABLE ?? undefined,
        ignoreDefaultArgs: ['--disable-back-forward-cache'],
        args: ['--disable-extensions-except=' + extensionDirectory, '--load-extension=' + extensionDirectory],
        viewport: { width: 1024, height: 768 },
      });
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 15_000 });
      const extension = 'chrome-extension://' + new URL(worker.url()).hostname;
      await worker.evaluate(() => { chrome.action.openPopup = undefined; });
      await context.route('https://**/*', async (route) => {
        const url = new URL(route.request().url());
        if (![loginOrigin, otherOrigin, appOrigin].includes(url.origin)) return route.abort();
        if (route.request().resourceType() === 'fetch' || route.request().resourceType() === 'xhr') {
          return route.fulfill({ status: url.pathname === '/api-fail' ? 400 : 200, body: '' });
        }
        const body = url.pathname === '/done' ? authenticated : url.pathname === '/outside' ? '<h1>Other page</h1>'
          : url.pathname === '/password-step' ? '<main><form method="post" action="/done">' +
              '<input id="password" type="password" autocomplete="current-password" required><button id="login">Sign in</button></form></main>'
          : url.pathname === '/frame-login' ? loginHtml('native')
          : url.pathname === '/login-retry' ? loginHtml('native', 'fail')
          : loginHtml(url.searchParams.get('style') ?? 'huawei', url.searchParams.get('outcome'));
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
      });
      const control = context.pages()[0];
      await control.goto(extension + '/popup.html');
      async function ask(message) {
        const reply = await control.evaluate((request) => chrome.runtime.sendMessage(request), message);
        if (reply?.error) throw new Error(reply.error);
        return reply?.value;
      }
      await ask({ type: 'bind', appOrigin });
      const page = await context.newPage();
      const saveFrames = new Set();
      const browserSave = (candidate) => candidate.url().startsWith(extension + '/hint.html#');
      context.on('page', (candidate) => {
        const recordSave = () => { if (browserSave(candidate)) saveFrames.add(candidate); };
        candidate.on('domcontentloaded', recordSave);
        recordSave();
      });
      page.on('framenavigated', async (frame) => {
        if (!frame.url().startsWith(extension + '/hint.html#')) return;
        const host = await frame.frameElement().catch(() => undefined);
        if (await host?.getAttribute('title').catch(() => undefined) === '密匣保存提示') saveFrames.add(frame);
      });
      async function load(options = {}) {
        const url = new URL(options.origin ? options.origin + '/fixture-login' : huaweiLogin);
        await Promise.all(context.pages().filter(browserSave).map((candidate) => candidate.close()));
        await page.bringToFront();
        for (const [key, value] of Object.entries(options)) {
          if (key !== 'origin') url.searchParams.set(key, value);
        }
        await page.goto(url.href);
        saveFrames.clear();
        await expect(page.locator('#user')).toBeVisible();
        await worker.evaluate(async (siteUrl) => {
          const tabs = await chrome.tabs.query({});
          const tab = tabs.find(({ url }) => url === siteUrl);
          if (!tab) throw new Error('Missing fixture login tab');
          await chrome.tabs.update(tab.id, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
          await chrome.tabs.sendMessage(tab.id, { type: 'site-monitor' });
        }, url.href);
        await expect.poll(async () => (await ask({ type: 'state', captureTarget: true })).toolbarTarget?.origin).toBe(url.origin);
      }
      async function fill(account, password) {
        await page.locator('#user').fill(account);
        await page.locator('#password').fill(password);
      }
      async function hints(title, visibleOnly = true) {
        const matching = title === saveTitle ? context.pages().filter(browserSave) : [];
        matching.forEach((candidate) => saveFrames.add(candidate));
        for (const candidate of page.frames()) {
          if (!candidate.url().startsWith(extension + '/hint.html#')) continue;
          try {
            const host = await candidate.frameElement();
            if (await host.getAttribute('title') === title && (!visibleOnly || await host.isVisible())) matching.push(candidate);
          } catch {
            // A closed hint can detach between locating its frame and reading the host.
          }
        }
        return matching;
      }
      async function frame(title) {
        return (await hints(title))[0];
      }
      async function waitForHint(title, text) {
        await expect.poll(async () => {
          const active = await frame(title);
          return active ? (await active.locator('main').innerText({ timeout: 1500 }).catch(() => '')) : '';
        }, { timeout: 12_000 }).toContain(text);
        const current = await frame(title);
        await waitForHintLayout(current);
        return current;
      }
      async function unlock() {
        await ask({ type: 'unlock', password: master, duration: 5 });
      }
      async function tracked() {
        return worker.evaluate(async (siteUrl) => {
          const tab = (await chrome.tabs.query({})).find(({ url }) => url === siteUrl);
          if (!tab) return null;
          const key = 'login-navigation:' + tab.id;
          return (await chrome.storage.session.get(key))[key];
        }, page.url());
      }
      await use({ context, page, ask, frame, hints, saveFrames, waitForHint, load, fill, unlock, tracked, worker });
    } finally {
      await context?.close();
      await rm(profile, { recursive: true, force: true, maxRetries: 4 });
    }
  },
});

const saveTitle = '密匣保存提示';
const accountsTitle = '密匣账号列表';
async function expectHintCount(run, title, count) {
  for (const delay of [0, 100, 350]) {
    if (delay) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
    expect(await run.hints(title)).toHaveLength(count);
  }
  if (title === saveTitle && count === 1) expect(run.saveFrames.size).toBe(1);
}
async function waitForHintLayout(frame) {
  await expect.poll(() => frame.evaluate(() => {
    const bounds = document.querySelector('main')?.getBoundingClientRect();
    return !!bounds && bounds.top >= -1 && bounds.bottom <= innerHeight + 1;
  })).toBe(true);
}
async function noSave(run) {
  await expectHintCount(run, saveTitle, 0);
}
async function choose(run, name) {
  await run.page.locator('#user').click();
  const list = await run.waitForHint(accountsTitle, name);
  await list.getByRole('button', { name: new RegExp(name, 'u') }).click();
}

browserTest('DV-001 native first save and cancellation', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.fill('fresh-native', 'native-new-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/done');
  const save = await run.waitForHint(saveTitle, 'fresh-native');
  await expectHintCount(run, saveTitle, 1);
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'fresh-native')).toBe(false);
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  expect(items.filter(({ account }) => account === 'fresh-native')).toHaveLength(1);
  await run.load({ style: 'native' });
  await run.fill('cancel-native', 'native-cancel-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/done');
  await (await run.waitForHint(saveTitle, 'cancel-native')).getByRole('button', { name: '忽略' }).click();
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'cancel-native')).toBe(false);
});

browserTest('DV-002 Huawei-style click and Enter, and Flutter', async ({ run }) => {
  await run.unlock();
  for (const [account, style, method] of [
    ['huawei-click', 'huawei', 'click'], ['huawei-enter', 'huawei', 'press'], ['flutter-click', 'flutter', 'click'],
  ]) {
    await run.load({ style });
    await run.fill(account, 'fixture-script-password');
    if (method === 'press') await run.page.locator('#password').press('Enter');
    else await run.page.locator('#login').click();
    const save = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    expect(run.page.url()).toContain('/CAS/portal/loginAuth.html');
    await save.getByRole('button', { name: '忽略' }).click();
  }
});

browserTest('DV-003 rejects synthetic and failed submissions; manual fallback stays same-origin', async ({ run }) => {
  test.setTimeout(60_000);
  await run.load({ outcome: 'unclear' });
  await run.page.locator('#user').fill('incomplete-check');
  await run.page.locator('#login').click();
  await noSave(run);
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await run.fill('manual-check', 'manual-fixture-password');
  await run.page.locator('#other').click();
  await run.page.locator('#login').evaluate((button) => button.click());
  await run.page.locator('#password').evaluate((input) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await noSave(run);
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await run.page.locator('#login').click();
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await noSave(run);
  await run.ask({ type: 'open-pending' });
  await (await run.waitForHint(saveTitle, 'manual-check')).getByRole('button', { name: '忽略' }).click();
  await run.load({ outcome: 'fail' });
  await run.fill('failed-check', 'wrong-fixture-password');
  await run.page.locator('#login').click();
  await expect(run.page.locator('#password')).toHaveAttribute('aria-invalid', 'true');
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await noSave(run);
  await run.load({ style: 'native', outcome: 'fail' });
  await run.fill('restored-native', 'wrong-fixture-password');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/login-retry');
  await noSave(run);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  for (const outcome of ['restore', 'replace']) {
    await run.load({ outcome });
    await run.fill('restored-script', 'wrong-fixture-password');
    await run.page.locator('#login').click();
    await expect(run.page.locator('#password')).toBeVisible();
    await noSave(run);
    await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
    await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  }
  await run.load({ outcome: 'unclear' });
  await run.fill('cross-site', 'cross-site-fixture-password');
  await run.page.locator('#login').click();
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await run.page.goto(otherOrigin + '/outside');
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await noSave(run);
  await run.load({ outcome: 'unclear' });
  await run.fill('expiry-check', 'expiring-fixture-password');
  await run.page.locator('#login').click();
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  const { submittedAt } = await run.tracked();
  await run.worker.evaluate((time) => { Date.now = () => time; }, submittedAt + 119_999);
  expect((await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await run.worker.evaluate((time) => { Date.now = () => time; }, submittedAt + 120_000);
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
});

browserTest('DV-004 unchanged credentials are suppressed', async ({ run }) => {
  await run.unlock();
  await run.load();
  await run.fill('alice', secretFixtures.alice);
  await run.page.locator('#login').click();
  await expect(run.page.getByRole('link', { name: 'Sign out' })).toBeVisible();
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await noSave(run);
  const { items } = await run.ask({ type: 'items' });
  expect(items.filter(({ account }) => account === 'alice')).toHaveLength(1);
});

browserTest('DV-005 password change and duplicate account target', async ({ run }) => {
  await run.unlock();
  const { items } = await run.ask({ type: 'items' });
  const first = items.find(({ name }) => name === 'First duplicate');
  const second = items.find(({ name }) => name === 'Second duplicate');
  await run.load();
  await run.fill('duplicate', 'changed-duplicate-password');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.getByRole('button', { name: '更新密码' })).toBeDisabled();
  await save.locator('select').selectOption(second.id);
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByText('密码已更新')).toBeVisible();
  const updated = await run.ask({ type: 'detail', itemId: second.id });
  expect(updated).toMatchObject({ summary: { id: second.id, name: second.name, tag: second.tag, created_at: second.created_at },
    secret: { password: 'changed-duplicate-password', note: 'fixture note' } });
  expect((await run.ask({ type: 'detail', itemId: first.id })).secret.password).toBe('fixture-D1!');
  await run.load();
  await run.fill('duplicate', 'cancel-this-change');
  await run.page.locator('#login').click();
  await (await run.waitForHint(saveTitle, '更新密码')).getByRole('button', { name: '保留原密码' }).click();
  expect((await run.ask({ type: 'detail', itemId: second.id })).secret.password).toBe('changed-duplicate-password');
});

browserTest('DV-006 new username saves separately even after selecting a stored account', async ({ run }) => {
  await run.unlock();
  let { items } = await run.ask({ type: 'items' });
  const alice = items.find(({ account }) => account === 'alice');
  await run.load();
  await run.fill('independent', secretFixtures.alice);
  await run.page.locator('#login').click();
  let save = await run.waitForHint(saveTitle, 'independent');
  await expect(save.getByRole('button', { name: '更新原条目' })).toHaveCount(0);
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  await run.load();
  await choose(run, 'Alice personal');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await run.fill('alice-renamed', 'renamed-fixture-password');
  await run.page.locator('#login').click();
  save = await run.waitForHint(saveTitle, 'alice-renamed');
  await expect(save.getByRole('button', { name: '保存登录信息' })).toBeVisible();
  await expect(save.getByRole('button', { name: '更新原条目', exact: true })).toHaveCount(0);
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  expect(await run.ask({ type: 'detail', itemId: alice.id })).toMatchObject({
    summary: { id: alice.id, account: 'alice' }, secret: { password: secretFixtures.alice },
  });
  await run.load();
  await choose(run, 'Alice personal');
  await expect(run.page.locator('#user')).toHaveValue('alice');
  await run.fill('bob', 'updated-bob-password');
  await run.page.locator('#login').click();
  save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.locator('select option:checked')).toHaveText(/Bob work/u);
  await expect(save.getByRole('button', { name: '更新原条目', exact: true })).toHaveCount(0);
});

browserTest('DV-007 locked classification and conditional writes', async ({ run }) => {
  await run.load();
  await run.fill('locked-new-account', 'locked-new-password');
  await run.page.locator('#login').click();
  let save = await run.waitForHint(saveTitle, 'locked-new-account');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  await run.load();
  await run.fill('alice', secretFixtures.alice);
  await run.page.locator('#login').click();
  save = await run.waitForHint(saveTitle, '解锁以比较已有账号');
  await expect(save.getByRole('button', { name: '保存登录信息' })).toHaveCount(0);
  const opened = run.context.waitForEvent('page');
  await save.getByRole('button', { name: '解锁以比较已有账号' }).click();
  const popup = await opened;
  await popup.locator('input[type=password]').fill(master);
  await popup.getByRole('button', { name: '解锁', exact: true }).click();
  await expect.poll(async () => popup.isClosed()).toBe(true);
  await noSave(run);
  await run.load();
  await run.fill('conflict', 'user-confirmed-password');
  await run.page.locator('#login').click();
  save = await run.waitForHint(saveTitle, '更新密码');
  const { items } = await run.ask({ type: 'items' });
  const id = items.find(({ account }) => account === 'conflict').id;
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByText(/尚未保存/u)).toBeVisible();
  expect((await run.ask({ type: 'detail', itemId: id })).secret.password).toBe('external-edit');
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByText('密码已更新')).toBeVisible();
  expect((await run.ask({ type: 'detail', itemId: id })).secret.password).toBe('user-confirmed-password');
  await run.load();
  await run.fill('concurrent-new', 'first-save-race-fixture');
  await run.page.locator('#login').click();
  save = await run.waitForHint(saveTitle, 'concurrent-new');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText(/尚未保存/u)).toBeVisible();
  await expect(save.getByRole('button', { name: '更新密码' })).toBeVisible();
  const concurrent = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'concurrent-new');
  expect(concurrent).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: concurrent[0].id })).secret.password).toBe('external-first-write');
  await run.ask({ type: 'bind', appOrigin: 'https://unreadable.example.test' });
  await run.unlock();
  await run.load();
  await run.fill('unreadable', 'unreadable-fixture-password');
  await run.page.locator('#login').click();
  save = await run.waitForHint(saveTitle, '部分保险箱条目暂时无法读取');
  await expect(save.getByRole('button', { name: /保存登录信息|更新密码/u })).toHaveCount(0);
});

browserTest('DV-008 click, filter, keyboard selection and no submit', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('#password').click();
  let list = await run.waitForHint(accountsTitle, 'Alice personal');
  await expect(list.getByText('Bob work')).toBeVisible();
  await run.page.locator('#password').press('Escape');
  await expect.poll(async () => !!await run.frame(accountsTitle)).toBe(false);
  await run.page.locator('#user').click();
  await run.page.locator('#user').fill('no-such-user');
  await expect.poll(async () => !!await run.frame(accountsTitle)).toBe(false);
  await run.page.locator('#user').press('ArrowDown');
  await expectHintCount(run, accountsTitle, 0);
  await run.page.locator('#user').fill('bo');
  list = await run.waitForHint(accountsTitle, 'Bob work');
  await expect(list.getByRole('button', { name: /Bob work/u })).toHaveCount(1);
  await expect(list.getByText('Alice personal')).toHaveCount(0);
  await run.page.locator('#user').press('ArrowDown');
  await list.getByRole('button', { name: /Bob work/u }).press('Enter');
  await expect(run.page.locator('#user')).toHaveValue('bob');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.bob);
  await expect(run.page.getByRole('link', { name: 'Sign out' })).toHaveCount(0);
  await noSave(run);
});

browserTest('DV-009 unlocking resumes only the original authorized target', async ({ run }) => {
  await run.load({ style: 'native' });
  let opened = run.context.waitForEvent('page');
  await choose(run, 'Alice personal');
  let popup = await opened;
  await expect(run.page.locator('#password')).toHaveValue('');
  await popup.locator('input[type=password]').fill(master);
  await popup.getByRole('button', { name: '解锁', exact: true }).click();
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await expect.poll(async () => popup.isClosed()).toBe(true);
  await run.ask({ type: 'lock' });
  await run.load({ style: 'native' });
  opened = run.context.waitForEvent('page');
  await choose(run, 'Alice personal');
  popup = await opened;
  await run.page.goto(otherOrigin + '/fixture-login?style=native');
  await popup.locator('input[type=password]').fill(master);
  await popup.getByRole('button', { name: '解锁', exact: true }).click();
  await expect(popup.getByRole('alert')).toBeVisible();
  await expect(run.page.locator('#password')).toHaveValue('');
  await popup.close();
  await run.page.bringToFront();
  await run.page.locator('#user').click();
  const list = await run.waitForHint(accountsTitle, 'Other site account');
  await expect(list.getByText('Alice personal')).toHaveCount(0);
  for (const invalidate of ['fields', 'history', 'history-return', 'authorization']) {
    await run.load({ style: 'native' });
    opened = run.context.waitForEvent('page');
    await choose(run, 'Alice personal');
    popup = await opened;
    if (invalidate === 'fields') {
      await run.page.locator('#password').evaluate((input) => input.replaceWith(input.cloneNode()));
    } else if (invalidate === 'history') {
      await run.page.evaluate(() => history.pushState({}, '', '/login-in-new-route'));
    } else if (invalidate === 'history-return') {
      const original = run.page.url();
      await run.page.evaluate((url) => {
        history.pushState({}, '', '/login-in-new-route');
        history.pushState({}, '', url);
      }, original);
      await expect(run.page).toHaveURL(original);
    } else {
      await run.ask({ type: 'unbind' });
      await expect(popup.getByText('请先从工具栏连接密匣。')).toBeVisible();
      await expect(popup.locator('input[type=password]')).toHaveCount(0);
      await expect(run.page.locator('#password')).toHaveValue('');
      await popup.close();
      continue;
    }
    await popup.locator('input[type=password]').fill(master);
    await popup.getByRole('button', { name: '解锁', exact: true }).click();
    await expect(popup.getByRole('alert')).toBeVisible();
    await expect(run.page.locator('#password')).toHaveValue('');
    await popup.close();
  }
});

browserTest('PARITY-001 input provides a manual save or update before submitting', async ({ run }) => {
  await run.unlock();
  for (const [account, password, confirm] of [
    ['manual-new', 'manual-created-credential', '保存登录信息'],
    ['alice', 'manual-updated-credential', '更新密码'],
  ]) {
    await run.load({ style: 'native' });
    await run.fill(account, password);
    await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
    await noSave(run);
    await run.ask({ type: 'open-pending' });
    const save = await run.waitForHint(saveTitle, account);
    const before = (await run.ask({ type: 'items' })).items.find((item) => item.account === account);
    if (before) expect((await run.ask({ type: 'detail', itemId: before.id })).secret.password).toBe(secretFixtures.alice);
    await save.getByRole('button', { name: confirm, exact: true }).click();
    await expect(save.getByText(confirm === '更新密码' ? '密码已更新' : '已加密保存')).toBeVisible();
    const after = (await run.ask({ type: 'items' })).items.find((item) => item.account === account);
    if (before) expect(after.id).toBe(before.id);
    expect((await run.ask({ type: 'detail', itemId: after.id })).secret.password).toBe(password);
  }
});

browserTest('PARITY-002 an input draft refreshes, clears and expires', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.evaluate(() => {
    document.querySelector('#user').value = 'alice';
    const password = document.querySelector('#password');
    password.value = 'fixture-prepopulated';
    password.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
  await noSave(run);
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await run.page.locator('#password').fill('fixture-edited');
  await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
  const first = await run.tracked();
  await run.page.locator('#password').evaluate((input) => { input.value = 'fixture-script-refresh'; });
  await expect.poll(async () => (await run.tracked())?.submittedAt).toBeGreaterThan(first.submittedAt);
  await run.page.locator('#password').fill(secretFixtures.alice);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await run.page.locator('#password').fill('fixture-edited-again');
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await run.page.locator('#password').clear();
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await run.page.locator('#password').fill('fixture-expiry');
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await run.ask({ type: 'open-pending' });
  const save = await run.waitForHint(saveTitle, 'alice');
  await run.worker.evaluate(() => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + 90_500;
  });
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByRole('alert')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const alice = items.find((item) => item.account === 'alice');
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe(secretFixtures.alice);
});

browserTest('PARITY-004 SPA success ignores an unrelated password form', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.page.locator('form').evaluate((form) => { form.action = '/dashboard'; });
  await run.fill('spa-fixture', 'spa-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.evaluate(() => {
    history.pushState({}, '', '/dashboard');
    document.querySelector('main').innerHTML = '<h1>Welcome</h1><form action="/unrelated">' +
      '<input autocomplete="current-password" type="password" name="separate-secret"></form>';
  });
  await run.waitForHint(saveTitle, 'spa-fixture');
  await expectHintCount(run, saveTitle, 1);
});

browserTest('PARITY-006 username-first fills only the current step and preserves an associated name', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'user-step' });
  await choose(run, 'Alice personal');
  await expect(run.page.locator('#user')).toHaveValue('alice');
  await expect(run.page.locator('input[type=password]')).toHaveCount(0);
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(/\/password-step/);
  await run.page.locator('#password').fill('changed-two-step-fixture');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await save.getByRole('button', { name: '保留原密码' }).click();
  await run.page.goto(loginOrigin + '/password-step');
  await run.page.locator('#password').fill('unlinked-fixture');
  await noSave(run);
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
});

browserTest('PARITY-007 change-password uses the confirmed new field and an explicit match', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'change-no-user' });
  const { items } = await run.ask({ type: 'items' });
  const alice = items.find((item) => item.account === 'alice');
  await run.page.locator('#password').fill(secretFixtures.alice);
  await run.page.locator('#fresh').fill('new-role-fixture');
  await run.page.locator('#confirm').fill('mismatch-fixture');
  await noSave(run);
  await run.page.locator('#confirm').fill('new-role-fixture');
  await run.page.locator('#login').click();
  await noSave(run);
  await run.page.locator('main').evaluate((main) => {
    main.insertAdjacentHTML('beforeend', '<p role="status">Password changed</p>');
  });
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.getByRole('button', { name: '更新密码' })).toBeDisabled();
  await save.locator('select').selectOption(alice.id);
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByText('密码已更新')).toBeVisible();
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe('new-role-fixture');
});

browserTest('PARITY-008 prompt edits reclassify the final login', async ({ run }) => {
  await run.unlock();
  await run.load();
  await run.fill('alice', 'new-edit-fixture');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await save.getByRole('button', { name: '修改登录信息' }).click();
  await save.getByRole('textbox', { name: '账号' }).fill('edited-new-fixture');
  await save.getByRole('button', { name: '修改密码' }).click();
  await expect(save.getByRole('button', { name: '应用修改' })).toBeDisabled();
  await save.locator('input[type=password]').fill('final-edit-fixture');
  await save.getByRole('button', { name: '应用修改' }).click();
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const original = items.find((item) => item.account === 'alice');
  const created = items.find((item) => item.account === 'edited-new-fixture');
  expect((await run.ask({ type: 'detail', itemId: original.id })).secret.password).toBe(secretFixtures.alice);
  expect((await run.ask({ type: 'detail', itemId: created.id })).secret.password).toBe('final-edit-fixture');
});

browserTest('PARITY-010 repeated clicks and password selection follow field state', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('#user').evaluate((input) => { input.value = 'site-prefill-fixture'; });
  await run.page.locator('#user').click();
  await run.waitForHint(accountsTitle, 'Alice personal');
  await run.page.locator('#user').fill('bo');
  await run.page.locator('#user').click();
  let list = await run.waitForHint(accountsTitle, 'Bob work');
  await expect(list.getByText('Alice personal')).toHaveCount(0);
  await list.getByRole('button', { name: /Bob work/u }).click();
  await run.page.locator('#user').click();
  await run.waitForHint(accountsTitle, 'Alice personal');
  await run.page.locator('#user').fill('manual-stays');
  await run.page.locator('#password').click();
  list = await run.waitForHint(accountsTitle, 'Alice personal');
  await list.getByRole('button', { name: /Alice personal/u }).click();
  await expect(run.page.locator('#user')).toHaveValue('manual-stays');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
});

browserTest('PARITY-011 keyboard, caret, selection, and length have distinct triggers', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  const input = run.page.locator('#user');
  await input.focus();
  await input.press('ArrowDown');
  await run.waitForHint(accountsTitle, 'Alice personal');
  await input.press('Escape');
  await input.fill('bo');
  await input.press('Escape');
  await input.evaluate((element) => element.setSelectionRange(0, 1));
  await input.press('ArrowDown');
  await expectHintCount(run, accountsTitle, 0);
  await input.click();
  await run.waitForHint(accountsTitle, 'Bob work');
  await input.fill('a'.repeat(1001));
  await input.click();
  await expectHintCount(run, accountsTitle, 0);
  await input.clear();
  await expectHintCount(run, accountsTitle, 0);
  await input.press('ArrowDown');
  await run.waitForHint(accountsTitle, 'Alice personal');
  await input.press('ArrowDown');
  const list = await run.waitForHint(accountsTitle, 'Alice personal');
  await list.getByRole('button', { name: /Alice personal/u }).press('Enter');
  await expect(input).toHaveValue('alice');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await noSave(run);
});

browserTest('PARITY-012 authorized cross-origin frame fills and saves in its own origin', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'parent', origin: otherOrigin });
  const first = run.page.frameLocator('iframe[title=first]');
  const second = run.page.frameLocator('iframe[title=second]');
  await first.locator('#user').click();
  const options = await run.waitForHint(accountsTitle, 'Alice personal');
  await options.getByRole('button', { name: /Alice personal/u }).click();
  await expect(first.locator('#password')).toHaveValue(secretFixtures.alice);
  await expect(second.locator('#password')).toHaveValue('');
  await first.locator('#user').fill('new-frame-fixture');
  await first.locator('#password').fill('new-frame-password');
  await first.locator('#password').press('Escape');
  await first.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'new-frame-fixture');
  await expect(save.getByText(loginOrigin, { exact: true })).toBeVisible();
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
});

browserTest('PARITY-013 excluded parents cannot expose a candidate or fill a child', async ({ run }) => {
  await run.unlock();
  await run.page.goto(appOrigin + '/frame-root?style=parent');
  const child = run.page.frameLocator('iframe[title=first]');
  await child.locator('#user').click();
  await expectHintCount(run, accountsTitle, 0);
  await expect(child.locator('#password')).toHaveValue('');
  await run.load({ style: 'parent', origin: otherOrigin });
  await run.ask({ type: 'lock' });
  await child.locator('#user').click();
  const options = await run.waitForHint(accountsTitle, 'Alice personal');
  const opened = run.context.waitForEvent('page');
  await options.getByRole('button', { name: /Alice personal/u }).click();
  const popup = await opened;
  await run.page.locator('iframe[title=first]').evaluate((frame) => frame.replaceWith(frame.cloneNode()));
  await popup.locator('input[type=password]').fill(master);
  await popup.getByRole('button', { name: '解锁', exact: true }).click();
  await expect(popup.getByRole('alert')).toBeVisible();
  await expect(child.locator('#password')).toHaveValue('');
  await expect(run.page.frameLocator('iframe[title=second]').locator('#password')).toHaveValue('');
});

browserTest('PARITY-014 related XHR and Fetch pair with exit in both orders', async ({ run }) => {
  test.setTimeout(50_000);
  await run.unlock();
  for (const method of ['xhr', 'fetch']) {
    for (const exitFirst of [false, true]) {
      await run.load({ style: 'dynamic' });
      const account = 'ajax-' + method + '-' + exitFirst;
      await run.fill(account, 'dynamic-fixture');
      await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
      await run.page.evaluate(async ({ method, exitFirst }) => {
        const form = document.querySelector('main');
        if (exitFirst) form.remove();
        if (method === 'fetch') await fetch('/api-login', { method: 'POST' });
        else await new Promise((resolve) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', '/api-login');
          xhr.onloadend = resolve;
          xhr.send();
        });
        if (!exitFirst) document.querySelector('#password').hidden = true;
        document.querySelector('#result').innerHTML = '<p role="status">Login successful</p>';
      }, { method, exitFirst });
      if (!exitFirst) {
        await noSave(run);
        await run.page.locator('main').evaluate((main) => main.remove());
      }
      await run.waitForHint(saveTitle, account);
      await expectHintCount(run, saveTitle, 1);
    }
  }
  for (const outcome of ['unrelated', 'hidden-only', 'same-endpoint-without-success', 'business-error']) {
    await run.load({ style: 'dynamic' });
    await run.fill('negative-' + outcome, 'negative-fixture');
    await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
    await run.page.evaluate(async (outcome) => {
      if (outcome !== 'hidden-only') await fetch(outcome === 'unrelated' ? '/unrelated' : '/api-login');
      if (outcome === 'business-error') {
        document.querySelector('#result').innerHTML = '<p role="alert">Login failed</p>';
      }
      document.querySelector('main').remove();
    }, outcome);
    await noSave(run);
    if (outcome === 'business-error') {
      await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
      await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
    }
  }
  await run.load({ style: 'dynamic' });
  await run.page.evaluate(() => {
    const form = document.querySelector('form');
    const region = document.createElement('section');
    region.setAttribute('role', 'form');
    region.innerHTML = form.innerHTML;
    form.replaceWith(region);
    document.querySelector('#result').innerHTML = '<section id="other-region" role="form">' +
      '<input autocomplete="username"><input type="password" autocomplete="current-password"></section>';
  });
  await run.fill('formless-fixture', 'formless-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.evaluate(async () => {
    await fetch('/unrelated');
    document.querySelector('#other-region').remove();
    document.querySelector('#result').innerHTML = '<p role="status">Login successful</p>';
  });
  await expect(run.page.locator('#password')).toBeVisible();
  await noSave(run);
});

browserTest('PARITY-015 route and exit can arrive independently, but history alone stays quiet', async ({ run }) => {
  test.setTimeout(50_000);
  await run.unlock();
  for (const exitFirst of [true, false]) {
    await run.load({ style: 'dynamic' });
    await run.page.locator('form').evaluate((form) => { form.action = '/verify'; });
    const account = 'route-' + exitFirst;
    await run.fill(account, 'route-password');
    await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
    await run.page.evaluate((exitFirst) => {
      location.hash = '#section';
      const form = document.querySelector('main');
      const result = document.querySelector('#result');
      result.innerHTML = '<form action="/completed"><input autocomplete="one-time-code" name="otp"></form>';
      if (exitFirst) form.remove();
      history.pushState({}, '', '/verify');
      if (!exitFirst) form.remove();
    }, exitFirst);
    await noSave(run);
    await run.page.evaluate(() => {
      document.querySelector('#result').replaceChildren();
      history.replaceState({}, '', '/completed');
    });
    await run.waitForHint(saveTitle, account);
  }
  await run.load({ style: 'dynamic' });
  await run.page.evaluate(() => history.pushState({}, '', '/before-input'));
  await run.fill('history-only-fixture', 'history-only-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.evaluate(() => {
    document.querySelector('main').remove();
    history.back();
  });
  await noSave(run);
  await run.load({ style: 'dynamic' });
  await run.page.locator('form').evaluate((form) => { form.action = '/unhandled-expected'; });
  await run.fill('unrelated-spa-fixture', 'unrelated-spa-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.evaluate(() => {
    document.querySelector('main').remove();
    history.pushState({}, '', '/public-page');
  });
  await noSave(run);
  await run.load({ style: 'dynamic' });
  await run.page.locator('form').evaluate((form) => { form.action = location.pathname + location.search + '#/signed-in'; });
  await run.fill('hash-route-fixture', 'hash-router-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.evaluate(() => {
    document.querySelector('main').remove();
    location.hash = '#/signed-in';
  });
  await run.waitForHint(saveTitle, 'hash-route-fixture');
  for (const prefix of ['?view=', '#/portal?view=']) {
    await run.load({ style: 'dynamic' });
    const account = prefix.startsWith('#') ? 'hash-query-fixture' : 'same-path-query-fixture';
    await run.page.evaluate((prefix) => {
      history.replaceState({}, '', location.pathname + prefix + 'login');
      document.querySelector('form').action = location.pathname + prefix + 'account';
    }, prefix);
    await run.fill(account, 'route-query-password');
    await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
    await run.page.evaluate((prefix) => {
      document.querySelector('main').remove();
      history.pushState({}, '', location.pathname + prefix + 'help');
    }, prefix);
    await noSave(run);
    await run.page.evaluate((prefix) => history.replaceState({}, '', location.pathname + prefix + 'account'), prefix);
    await run.waitForHint(saveTitle, account);
  }
});

browserTest('PARITY-017 removing a submitted frame needs an associated success', async ({ run }) => {
  await run.unlock();
  for (const outcome of ['cancel', 'replace', 'navigate', 'success']) {
    await run.load({ style: 'parent', origin: otherOrigin });
    const first = run.page.frameLocator('iframe[title=first]');
    const child = run.page.frames().find((frame) => frame.url().includes('/frame-login'));
    await child.evaluate(() => document.querySelector('form').addEventListener('submit', (event) => event.preventDefault()));
    await first.locator('#user').fill('removed-frame-' + outcome);
    await first.locator('#password').fill('removed-frame-password');
    await first.locator('#password').press('Escape');
    await first.locator('#login').click();
    await expect.poll(() => run.tracked()).toMatchObject({ input: false, staged: true });
    await run.page.evaluate((outcome) => {
      const frame = document.querySelector('iframe[title=first]');
      if (outcome === 'replace') frame.replaceWith(frame.cloneNode());
      else if (outcome === 'navigate') frame.src = frame.src.replace('/frame-login', '/outside');
      else frame.remove();
      if (outcome !== 'cancel') document.querySelector('main').insertAdjacentHTML('beforeend', '<a href="/">Sign out</a>');
    }, outcome);
    if (outcome === 'success') await run.waitForHint(saveTitle, 'removed-frame-success');
    else await noSave(run);
  }
  await run.load({ style: 'parent', origin: otherOrigin });
  const child = run.page.frameLocator('iframe[title=first]');
  await child.locator('#user').click();
  const choices = await run.waitForHint(accountsTitle, 'Alice personal');
  await choices.getByRole('button', { name: /Alice personal/u }).click();
  await expect(child.locator('#password')).toHaveValue(secretFixtures.alice);
  await child.locator('form').evaluate((form) => form.remove());
  await noSave(run);
});

browserTest('PARITY-018 programmatic submissions require a real or independently confirmed result', async ({ run }) => {
  test.setTimeout(50_000);
  await run.unlock();
  for (const method of ['submit', 'requestSubmit']) {
    await run.load({ style: 'native' });
    const account = 'programmatic-' + method;
    await run.fill(account, 'programmatic-password');
    await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
    await run.page.locator('form').evaluate((form, method) => {
      new FormData(form);
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }, method);
    await noSave(run);
    await run.page.locator('form').evaluate((form, method) => form[method](), method);
    await run.waitForHint(saveTitle, account);
  }
  for (const method of ['submit', 'requestSubmit']) {
    await run.load({ style: 'native' });
    const account = 'activated-' + method;
    await run.page.evaluate(({ account, method }) => {
      const form = document.querySelector('form');
      form.querySelector('#user').value = account;
      form.querySelector('#password').value = 'activated-fixture';
      document.querySelector('#other').addEventListener('click', () => form[method]());
    }, { account, method });
    expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
    await run.page.locator('#other').click();
    await run.waitForHint(saveTitle, account);
  }
  await run.load({ style: 'native' });
  await run.page.evaluate(() => {
    const form = document.querySelector('form');
    document.querySelector('#other').addEventListener('click', () => {
      form.requestSubmit();
      new FormData(form);
    });
  });
  await run.page.locator('#other').click();
  await noSave(run);
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await run.load({ style: 'dynamic' });
  await run.fill('canceled-native-xhr', 'canceled-native-fixture');
  await run.page.evaluate(() => {
    const form = document.querySelector('form');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      await fetch(form.action, { method: 'POST' });
      form.remove();
      document.querySelector('#result').innerHTML = '<p role="status">Login successful</p>';
    });
    document.querySelector('#login').addEventListener('click', () => form.requestSubmit());
  });
  await run.page.locator('#password').press('Escape');
  await run.page.locator('#login').click();
  await run.waitForHint(saveTitle, 'canceled-native-xhr');
  await run.load({ style: 'native' });
  await run.fill('separate-target-fixture', 'separate-target-password');
  await run.page.evaluate(() => {
    const destination = document.createElement('iframe');
    destination.name = 'separate-target';
    destination.src = '/outside';
    document.body.appendChild(destination);
    document.querySelector('form').target = destination.name;
  });
  await run.page.locator('#password').press('Escape');
  await run.page.locator('#login').click();
  await expect(run.page.frameLocator('iframe[name=separate-target]').getByText('Sign out')).toBeVisible();
  await noSave(run);
});

browserTest('PARITY-019 returning to an earlier document cannot restore its discarded draft', async ({ run }) => {
  test.setTimeout(50_000);
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.page.evaluate(() => {
    window.addEventListener('pageshow', (event) => { globalThis.fixtureRestored = event.persisted; });
  });
  await run.fill('history-stale-fixture', 'stale-password');
  await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
  await run.page.locator('#password').press('Escape');
  await expect.poll(() => run.page.frames().length).toBe(1);
  await run.page.goto(otherOrigin + '/outside');
  await run.page.goBack({ waitUntil: 'commit' });
  await expect.poll(() => run.page.evaluate(() => globalThis.fixtureRestored)).toBe(true);
  await noSave(run);
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  await run.page.evaluate(() => {
    history.replaceState({}, '', '/stale-callback');
    document.querySelector('main').remove();
  });
  await noSave(run);
  await run.load({ style: 'dynamic' });
  await run.fill('lost-worker-fixture', 'worker-lifetime-password');
  await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
  await run.worker.evaluate(() => chrome.offscreen.closeDocument());
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  await noSave(run);
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.page.locator('form').evaluate((form) => { form.action = '/ready'; });
  await run.fill('late-error-fixture', 'never-confirmed-fixture');
  await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
  await run.page.evaluate(() => {
    document.querySelector('main').remove();
    history.pushState({}, '', '/ready');
  });
  await run.waitForHint(saveTitle, 'late-error-fixture');
  await run.page.locator('#result').evaluate((result) => {
    result.innerHTML = '<p role="alert">Login failed</p>';
  });
  await expect.poll(() => run.tracked()).toBeUndefined();
  expect((await run.ask({ type: 'items' })).items.some((item) => item.account === 'late-error-fixture')).toBe(false);
  await run.load({ style: 'dynamic' });
  await run.page.locator('form').evaluate((form) => { form.action = '/deferred-completion'; });
  await run.fill('deferred-fixture', 'deferred-password');
  await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
  await run.page.locator('#password').press('Escape');
  await expect.poll(() => run.page.frames().length).toBe(1);
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const replied = Promise.withResolvers();
  await run.context.route(loginOrigin + '/deferred-completion', async (route) => {
    arrived.resolve();
    await release.promise;
    try {
      await route.fulfill({ status: 200, body: '' });
    } finally {
      replied.resolve();
    }
  });
  try {
    await run.page.evaluate(() => {
      window.addEventListener('pageshow', (event) => { globalThis.deferredPageRestored = event.persisted; });
      void fetch('/deferred-completion', { method: 'POST', keepalive: true }).then(() => {
        document.querySelector('main')?.remove();
        document.querySelector('#result').innerHTML = '<p role="status">Login successful</p>';
      }).catch(() => undefined);
    });
    await arrived.promise;
    await run.page.goto(otherOrigin + '/outside');
    await run.ask({ type: 'unbind' });
    release.resolve();
    await replied.promise;
    await run.page.goBack({ waitUntil: 'commit' });
    await expect.poll(() => run.page.evaluate(() => globalThis.deferredPageRestored)).toBe(true);
    await expect(run.page.getByRole('status').filter({ hasText: 'Login successful' })).toBeVisible();
    await noSave(run);
    expect((await run.ask({ type: 'state' })).binding).toBeNull();
    await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  } finally {
    release.resolve();
  }
});

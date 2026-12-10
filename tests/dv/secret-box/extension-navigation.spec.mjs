import { chromium, expect, test } from '@playwright/test';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { build } from 'vite';

const root = resolve(import.meta.dirname, '../../..');
const login = 'https://id1.cloud.huawei.com';
const callback = 'https://oauth-login1.cloud.huawei.com';
const developer = 'https://developer.huawei.com';
const loginPath = '/CAS/portal/loginAuth.html';
const paypal = 'https://www.paypal.com';
const paypalDeveloper = 'https://developer.paypal.com';
const paypalDashboard = paypalDeveloper + '/dashboard/';
const paypalVerification = paypal + '/authflow/verify';
const site = 'https://vault.example.test';
const master = 'fixture-master-password';
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let extensionDirectory;

test.describe.configure({ mode: 'parallel' });
test.beforeAll(async () => {
  extensionDirectory = await mkdtemp(resolve(tmpdir(), 'secret-box-navigation-dv-'));
  await cp(resolve(root, 'extension/dist'), extensionDirectory, { recursive: true });
  const assets = resolve(extensionDirectory, 'assets');
  const file = (await readdir(assets)).find((name) => /^vault-worker-.*\.js$/u.test(name));
  if (!file) throw new Error('Build the extension before running the browser cases');
  await build({
    configFile: false, root, logLevel: 'error',
    plugins: [{ name: 'dv-zone-transport', enforce: 'pre',
      resolveId(source, importer) {
        if (source === './zone' && basename(importer ?? '') === 'vault-worker.ts') {
          return resolve(import.meta.dirname, 'extension-zone.fixture.ts');
        }
      },
    }],
    build: { outDir: assets, emptyOutDir: false,
      lib: { entry: resolve(root, 'extension/vault-worker.ts'), formats: ['es'], fileName: () => file } },
  });
});
test.afterAll(async () => {
  if (extensionDirectory) await rm(extensionDirectory, { recursive: true, force: true });
});

const inputs = '<input id="username" name="username" ht="input_pwdlogin_account" required autocomplete="username">' +
  '<input id="password" name="password" ht="input_pwdlogin_pwd" required type="password" autocomplete="current-password"' +
  ' onkeydown="if(event.key===\'Enter\' && !document.querySelector(\'#native\')){event.preventDefault();login()}">';
const success = '<h1>Welcome to the test account</h1>';

async function paypalResponse(route, url, releaseResource) {
  const mode = url.searchParams.get('fixture');
  const post = route.request().method() === 'POST';
  const html = (body) => route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  const returnPage = (destination, wait = false) => {
    const ready = wait ? 'fetch("/signin/fixture-return-ready")' : 'Promise.resolve()';
    return html('<h1>Returning to the dashboard</h1><script>addEventListener("load", () => ' +
      ready + '.then(() => location.replace(' + JSON.stringify(destination) + ')));</script>');
  };
  if (url.origin === paypalDeveloper) {
    if (url.pathname === '/') {
      const query = new URLSearchParams({ intent: 'developer', returnUri: paypalDashboard, fixture: mode });
      const entry = (paypal + '/signin?' + query).replaceAll('&', '&amp;');
      return html('<a href="' + entry + '">Log in to Dashboard</a>');
    }
    if (url.pathname === '/dashboard/') {
      const account = mode === 'await-user' ? '' :
        mode === 'verify-failed' ? 'paypal-verification@example.test' : 'Fixture Account';
      const email = mode === 'await-user' ? 'paypal-attribution@example.test' :
        mode === 'retry' ? 'paypal-retry@example.test' :
        mode === 'unrelated' ? 'paypal-unrelated@example.test' :
        mode === 'verify-failed' ? 'previous-session@example.test' : 'paypal-verification@example.test';
      const bootstrap = JSON.stringify({ user: { email }, stepUpNeeded: false });
      return html('<script type="application/json" id="server-data">' + bootstrap + '</script>' +
        '<h1>Developer Dashboard</h1><div class="top-nav-header__left"><strong>' + account + '</strong></div>' +
        '<script>document.querySelector("#server-data").remove();</script>' +
        '<script>document.addEventListener("fixture-dashboard-ready", () => {' +
        'document.querySelector("strong").textContent = "Fixture Account";});</script>');
    }
    return html('<h1>Signed in</h1>');
  }
  if (url.pathname === '/signin') {
    const fields = new URLSearchParams(route.request().postData() ?? '');
    const failed = post && fields.get('password') === 'wrong-fixture-password';
    if (post && !failed) {
      if (mode === 'intermediate') return returnPage(paypalDashboard + '?fixture=await-user', true);
      return returnPage(mode === 'unrelated' ? paypalDeveloper + '/unrelated' : paypalDashboard + '?fixture=retry');
    }
    const action = mode?.startsWith('verify-') ? ' action="' + paypalVerification + '?fixture=' + mode + '"' : '';
    return html((failed ? '<p role="alert">Incorrect password</p>' : '') + '<form method="post"' + action + '>' +
      '<input id="username" name="email" type="email" autocomplete="username" required>' +
      '<input id="password" name="password" type="password" autocomplete="current-password" required>' +
      '<button id="native">Log in</button></form>');
  }
  if (url.pathname === '/signin/fixture-return-ready') {
    await releaseResource;
    return route.fulfill({ status: 204 });
  }
  if (url.pathname === '/authflow/fixture-image') {
    await releaseResource;
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" />' });
  }
  if (url.pathname === '/authflow/verify') {
    const fields = new URLSearchParams(route.request().postData() ?? '');
    const destination = paypalDashboard + '?fixture=' + mode;
    const rejected = mode === 'verify-code-rejected';
    const scripted = mode === 'verify-script' || mode === 'verify-early-script' || rejected;
    if (post && fields.has('code')) {
      if (scripted) return route.fulfill({ status: rejected ? 422 : 204 });
      return returnPage(destination);
    }
    return html('<form method="post"><input name="code" autocomplete="one-time-code" required><button>Verify code</button>' +
      '<button type="button" id="resend">Resend code</button><button type="button" id="cancel">Cancel</button></form>' +
      '<div role="status"></div><div role="alert">' + (rejected ? 'Incorrect code' : '') + '</div>' +
      '<script>const form = document.querySelector("form");' +
      'const go = () => location.replace(' + JSON.stringify(destination) + ');' +
      'document.querySelector("#cancel").addEventListener("click", go);' +
      'document.addEventListener("fixture-verification-expired", go);' +
      'document.querySelector("#resend").addEventListener("click", () => {' +
      'document.querySelector("[role=status]").textContent = "New code sent";});' +
      (scripted ? 'form.addEventListener("submit", async (event) => { event.preventDefault();' +
        'const reply = await fetch(form.action, { method: "POST", body: new URLSearchParams(new FormData(form)) });' +
        'if (!reply.ok) { const alert = document.querySelector("[role=alert]"); alert.replaceWith(alert.cloneNode(true)); }' +
        'requestAnimationFrame(go); });' : '') + '</script>' +
      (mode?.startsWith('verify-early-') ? '<img src="/authflow/fixture-image">' : ''));
  }
  return route.abort();
}

async function response(route, releaseResource) {
  const url = new URL(route.request().url());
  if (url.origin === paypal || url.origin === paypalDeveloper) return paypalResponse(route, url, releaseResource);
  const mode = url.searchParams.get('mode') ?? 'cross';
  if (url.origin === login && url.pathname === loginPath) {
    const delay = Number(url.searchParams.get('delay') ?? '0');
    const updateRoute = mode === 'reroute' ? "history.replaceState({},'', '/login-progress');" : '';
    const fastScript = 'function login(){' + updateRoute +
      'setTimeout(()=>{if(document.forms[0].checkValidity())document.forms[0].submit()},' + delay + ')}';
    const action = (['same', 'native', 'reroute', 'restore'].includes(mode) ? login : callback) + '/finish?mode=' + mode;
    const native = mode === 'native' || mode === 'restore';
    const script = ['unclear', 'late-load'].includes(mode) ? 'function login(){}' : fastScript;
    const html = '<form method="post" action="' + action + '">' + inputs +
      (native ? '<button id="native" type="submit">Log in</button>' : '') + '</form>' +
      (!native ? '<div ht="click_pwdlogin_submitLogin" id="login" onclick="login()">登录</div>' : '') +
      '<a href="https://developer.huawei.com/unrelated">Help</a>' +
      '<form method="post" action="https://developer.huawei.com/unrelated-post"><button>Send feedback</button></form>' +
      '<form id="feedback" method="post" action="' + action + '"><button>Send feedback to shared endpoint</button></form>' +
      '<button type="button" onclick="document.querySelector(\'#feedback\').submit()">Submit feedback with script</button>' +
      '<button type="button" onclick="location.replace(document.querySelector(\'#feedback\').action)">Jump to shared endpoint</button>' +
      '<button type="button" onclick="location.replace(\'https://developer.huawei.com/unrelated-script\')">Elsewhere</button>' +
      '<button type="button" onclick="history.pushState({},\'\',\'/unrelated-spa\');document.forms[0].remove()">Other section</button>' +
      '<script>' + script + '</script>' + (mode === 'late-load' ? '<img src="/held-image">' : '');
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
  }
  if (url.origin === login && url.pathname === '/held-image') {
    await releaseResource;
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" />' });
  }
  if (url.origin === callback) {
    if (mode === 'network') return route.abort('failed');
    if (mode === 'http') return route.fulfill({ status: 500, contentType: 'text/html', body: '<h1>Fixture service unavailable</h1>' });
    if (mode === 'challenge' || mode === 'shadow-challenge') {
      const form = '<form action="https://developer.huawei.com/result"><input autocomplete="one-time-code" required>' +
        '<button type="submit">Continue authentication</button></form>';
      return route.fulfill({ contentType: 'text/html', body: mode === 'challenge' ? form :
        '<div id="challenge"></div><script>document.querySelector("#challenge").attachShadow({mode:"open"}).innerHTML=' +
          JSON.stringify(form) + '</script>' });
    }
    const next = developer + '/result' + (mode === 'oauth-error' ? '?error=access_denied' : '');
    return route.fulfill({ contentType: 'text/html',
      body: '<script>location.replace(' + JSON.stringify(next) + ')</script>' });
  }
  if (url.origin === login && url.pathname === '/finish') return route.fulfill({ contentType: 'text/html',
    body: mode === 'restore' ? '<h1>Try these credentials again</h1><form>' + inputs + '</form>' : success });
  if (url.origin === developer || url.origin === 'https://other.example.test') {
    return route.fulfill({ contentType: 'text/html', body: success });
  }
  return route.abort();
}

const dv = test.extend({
  run: async ({}, use) => {
    const folder = await mkdtemp(resolve(tmpdir(), 'secret-box-navigation-browser-'));
    const held = Promise.withResolvers();
    let context;
    try {
      context = await chromium.launchPersistentContext(folder, { headless: true, channel: 'chromium',
        executablePath: process.env.SECRET_BOX_CHROMIUM_EXECUTABLE ?? undefined,
        args: ['--disable-extensions-except=' + extensionDirectory, '--load-extension=' + extensionDirectory,
          '--host-resolver-rules=MAP id1.cloud.huawei.com ~NOTFOUND, MAP oauth-login1.cloud.huawei.com ~NOTFOUND, MAP developer.huawei.com ~NOTFOUND, MAP other.example.test ~NOTFOUND, MAP www.paypal.com ~NOTFOUND, MAP developer.paypal.com ~NOTFOUND'],
      });
      await context.route('https://**/*', (route) => response(route, held.promise));
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
      const extension = 'chrome-extension://' + new URL(worker.url()).hostname;
      await worker.evaluate(() => {
        const api = chrome.action.openPopup?.bind(chrome.action);
        globalThis.openCalls = 0;
        globalThis.fallbackCalls = 0;
        globalThis.disableToolbar = true;
        globalThis.disablePopupAssignment = false;
        globalThis.navigationEvents = [];
        const create = chrome.windows.create.bind(chrome.windows);
        chrome.windows.create = async (options) => {
          if (options.url?.includes('/hint.html#')) globalThis.fallbackCalls++;
          return create(options);
        };
        if (api) chrome.action.openPopup = async (options) => {
          if (globalThis.disableToolbar) throw new Error('Fixture: missing toolbar popup capability');
          globalThis.openCalls++;
          return api(options);
        };
        const assignPopup = chrome.action.setPopup.bind(chrome.action);
        chrome.action.setPopup = async (options) => {
          if (globalThis.disablePopupAssignment && options.popup?.startsWith('hint.html#')) {
            throw new Error('Fixture: toolbar setup unavailable');
          }
          return assignPopup(options);
        };
        chrome.webNavigation.onCommitted.addListener((event) => {
          if (event.frameId === 0 && event.url.startsWith('https://')) globalThis.navigationEvents.push({
            origin: new URL(event.url).origin, type: event.transitionType, qualifiers: event.transitionQualifiers,
          });
        });
      });
      const control = context.pages()[0];
      await control.goto(extension + '/popup.html');
      const ask = async (message) => {
        const reply = await control.evaluate((request) => chrome.runtime.sendMessage(request), message);
        if (reply?.error) throw new Error(reply.error);
        return reply?.value;
      };
      await ask({ type: 'bind', appOrigin: site });
      await ask({ type: 'unlock', password: master, duration: 5 });
      const internals = await context.newPage();
      await internals.goto('chrome://password-manager-internals/');
      const page = await context.newPage();
      let tabId;
      async function monitorLogin(origin) {
        tabId = await worker.evaluate(async (url) => {
          const tab = (await chrome.tabs.query({})).find((item) => item.url === url);
          await chrome.tabs.update(tab.id, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
          await chrome.tabs.sendMessage(tab.id, { type: 'site-monitor' });
          return tab.id;
        }, page.url());
        await expect.poll(async () => (await ask({ type: 'state', captureTarget: true })).toolbarTarget?.origin).toBe(origin);
      }
      async function load(mode = 'cross', delay = 0) {
        await internals.reload();
        await page.bringToFront();
        await page.goto(login + loginPath + '?mode=' + mode + '&delay=' + delay,
          { waitUntil: mode === 'late-load' ? 'domcontentloaded' : 'load' });
        await monitorLogin(login);
      }
      async function loadPayPal(mode) {
        await page.bringToFront();
        await page.goto(paypalDeveloper + '/?fixture=' + mode);
        await page.getByRole('link', { name: 'Log in to Dashboard' }).click();
        await expect(page).toHaveURL(new RegExp('^https://www\\.paypal\\.com/signin\\?', 'u'));
        await monitorLogin(paypal);
        await worker.evaluate(() => globalThis.secretBoxLoginTrace.start());
      }
      async function fill(account, password) {
        await page.locator('#username').fill(account);
        await page.locator('#password').fill(password);
      }
      function submit(method = 'click') {
        if (method === 'enter') return page.locator('#password').press('Enter');
        return page.locator('#login, #native').click();
      }
      const promptUrl = () => worker.evaluate((id) => chrome.action.getPopup({ tabId: id }), tabId);
      const findPrompt = () => context.pages().find((candidate) => candidate.url().startsWith(extension + '/hint.html#'));
      const calls = () => worker.evaluate(() => ({ open: globalThis.openCalls, fallback: globalThis.fallbackCalls }));
      async function prompt(text) {
        await expect.poll(async () => {
          const current = findPrompt();
          return current ? current.locator('main').innerText({ timeout: 1000 }).catch(() => '') : '';
        }, { timeout: 7_000, message: 'browser-owned password confirmation' }).toContain(text).catch(async (error) => {
          const contexts = await worker.evaluate(async () => (await chrome.runtime.getContexts({})).map((item) => item.contextType));
          const opened = findPrompt();
          const visible = opened && await opened.locator('body').innerText({ timeout: 1000 }).catch(() => '');
          console.log(JSON.stringify({ calls: await calls(), pending: !!await pending(), popup: await promptUrl(), contexts, visible,
            pages: context.pages().map((candidate) => candidate.url().split('#')[0]),
            loginTrace: await worker.evaluate(() => globalThis.secretBoxLoginTrace.read()),
            navigation: await worker.evaluate(() => globalThis.navigationEvents) }));
          throw error;
        });
        return findPrompt();
      }
      async function chromePrompt() {
        await expect.poll(() => internals.locator('body').innerText(), { timeout: 10_000 }).toContain('Show password prompt');
      }
      async function noPrompt() {
        await sleep(550);
        expect(findPrompt()).toBeUndefined();
        expect(await promptUrl()).toBe(extension + '/popup.html');
      }
      const pending = () => worker.evaluate(async (id) => (await chrome.storage.session.get('login-navigation:' + id))['login-navigation:' + id], tabId);
      try {
        await use({ context, worker, extension, page, tabId: () => tabId, ask, load, loadPayPal, fill, submit, promptUrl, prompt,
          chromePrompt, noPrompt, pending, calls, releaseResource: held.resolve });
      } finally {
        const events = await worker.evaluate(() => globalThis.navigationEvents).catch(() => []);
        await test.info().attach('navigation-events', { contentType: 'application/json', body: JSON.stringify(events) });
      }
    } finally {
      held.resolve();
      await context?.close();
      await rm(folder, { recursive: true, force: true, maxRetries: 4 });
    }
  },
});

dv('PayPal TC-001 prompts once after authentication and saves to the login origin', async ({ run }) => {
  const account = 'paypal-attribution@example.test';
  const password = 'valid-fixture-password';
  const before = (await run.ask({ type: 'items' })).items;
  const related = before.find((item) => item.account === account);
  expect(related).toBeDefined();
  expect((await run.ask({ type: 'detail', itemId: related.id })).secret).toMatchObject({ url: paypalDeveloper, password });
  await run.loadPayPal('intermediate');
  await run.fill(account, password);
  await run.submit();
  await expect(run.page.getByRole('heading', { name: 'Returning to the dashboard' })).toBeVisible();
  await run.noPrompt();
  run.releaseResource();
  await expect(run.page).toHaveURL(paypalDashboard + '?fixture=await-user');
  await run.noPrompt();
  await run.page.evaluate(() => document.dispatchEvent(new Event('fixture-dashboard-ready')));
  const prompt = await run.prompt(account);
  expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
  await expect(prompt.getByText(paypal, { exact: true })).toBeVisible();
  expect((await run.ask({ type: 'items' })).items).toEqual(before);
  await prompt.getByRole('button', { name: '保存登录信息' }).click();
  await expect(prompt.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const added = items.filter((item) => !before.some((existing) => existing.id === item.id));
  expect(added).toHaveLength(1);
  expect(added[0].account).toBe(account);
  const { secret } = await run.ask({ type: 'detail', itemId: added[0].id });
  expect(secret).toMatchObject({ url: paypal, password });
});

dv('PayPal TC-002 waits for a successful retry', async ({ run }) => {
  const account = 'paypal-retry@example.test';
  const before = (await run.ask({ type: 'items' })).items;
  await run.loadPayPal('retry');
  await run.fill(account, 'wrong-fixture-password');
  await run.submit();
  await expect(run.page.getByRole('alert')).toHaveText('Incorrect password');
  await run.noPrompt();
  expect((await run.ask({ type: 'items' })).items).toEqual(before);
  await run.fill(account, 'valid-fixture-password');
  await run.submit();
  await expect(run.page).toHaveURL(paypalDashboard + '?fixture=retry');
  await run.prompt(account);
  expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
});

dv('PayPal TC-003 waits through verification and discards cancellation', async ({ run }) => {
  test.setTimeout(75_000);
  const account = 'paypal-verification@example.test';
  const before = (await run.ask({ type: 'items' })).items;
  for (const mode of ['cancel', 'timeout', 'early-timeout', 'failed', 'code-rejected', 'native', 'script', 'early-script']) {
    const fixture = 'verify-' + mode;
    await run.loadPayPal(fixture);
    await run.fill(account, 'valid-fixture-password');
    await run.submit();
    await expect(run.page).toHaveURL(paypalVerification + '?fixture=' + fixture);
    await expect(run.page.locator('[autocomplete="one-time-code"]')).toBeVisible();
    await expect.poll(() => run.pending()).toMatchObject({
      destination: { origin: paypal }, completed: !mode.startsWith('early-'),
    });
    await run.noPrompt();
    if (mode === 'cancel') {
      await run.page.getByRole('button', { name: 'Cancel' }).click();
    } else if (mode === 'timeout' || mode === 'early-timeout') {
      await run.page.evaluate(() => document.dispatchEvent(new Event('fixture-verification-expired')));
    } else {
      if (mode === 'script') {
        await run.page.getByRole('button', { name: 'Resend code' }).click();
        await expect(run.page.getByRole('status')).toHaveText('New code sent');
        await run.noPrompt();
      }
      await run.page.locator('[autocomplete="one-time-code"]').fill('123456');
      await run.page.getByRole('button', { name: 'Verify code' }).click();
    }
    await expect(run.page).toHaveURL(paypalDashboard + '?fixture=' + fixture);
    if (mode === 'native' || mode.endsWith('script')) {
      const prompt = await run.prompt(account);
      await prompt.getByRole('button', { name: '忽略' }).click();
      await expect.poll(() => prompt.isClosed()).toBe(true);
    } else {
      await run.noPrompt();
      expect((await run.ask({ type: 'items' })).items).toEqual(before);
    }
  }
  expect(await run.calls()).toEqual({ open: 0, fallback: 3 });
});

dv('PayPal TC-004 rejects manual navigation and unrelated results', async ({ run }) => {
  const before = (await run.ask({ type: 'items' })).items;
  await run.loadPayPal('unrelated');
  await run.fill('paypal-unrelated@example.test', 'valid-fixture-password');
  await run.page.goto(paypalDashboard + '?fixture=unrelated');
  await run.noPrompt();
  await run.loadPayPal('unrelated');
  await run.fill('paypal-unrelated@example.test', 'valid-fixture-password');
  await run.submit();
  await expect(run.page).toHaveURL(paypalDeveloper + '/unrelated');
  await run.noPrompt();
  expect(await run.calls()).toEqual({ open: 0, fallback: 0 });
  expect((await run.ask({ type: 'items' })).items).toEqual(before);
});

dv('DV-001 matches Chrome for immediate and delayed Huawei-style OAuth', async ({ run }) => {
  for (const [method, delay] of [['click', 0], ['enter', 850]]) {
    const account = 'cross-fixture-' + method;
    await run.load('cross', delay);
    await run.fill(account, 'test-password-cross!');
    await run.submit(method);
    await expect(run.page).toHaveURL(developer + '/result');
    await run.chromePrompt();
    const popup = await run.prompt(account);
    expect(await run.calls()).toEqual({ open: 0, fallback: method === 'click' ? 1 : 2 });
    await expect(popup.getByText(login, { exact: true })).toBeVisible();
    await expect(run.page.getByText(account, { exact: true })).toHaveCount(0);
    await expect(run.page.locator('iframe')).toHaveCount(0);
    expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
    await popup.getByRole('button', { name: '保存登录信息' }).click();
    await expect(popup.getByText('已加密保存')).toBeVisible();
    const item = (await run.ask({ type: 'items' })).items.find((row) => row.account === account);
    const detail = await run.ask({ type: 'detail', itemId: item.id });
    expect(detail.secret.url).toBe(login);
    await popup.close();
  }
});

dv('DV-002 matches Chrome on same-origin success without a logout control', async ({ run }) => {
  for (const mode of ['native', 'same', 'reroute']) {
    await run.load(mode, mode === 'reroute' ? 200 : 0);
    await run.fill('same-fixture-' + mode, 'test-password-same!');
    await run.submit();
    await expect(run.page.getByRole('heading', { name: 'Welcome to the test account' })).toBeVisible();
    await run.chromePrompt();
    const popup = await run.prompt('same-fixture-' + mode);
    await popup.getByRole('button', { name: '忽略' }).click();
    await expect.poll(() => popup.isClosed()).toBe(true);
  }
});

dv('DV-003 discards errors and waits through a challenge', async ({ run }) => {
  for (const mode of ['http', 'network', 'oauth-error', 'restore']) {
    await run.load(mode);
    await run.fill('error-fixture', 'test-password-error!');
    await run.submit();
    await expect.poll(() => run.page.url()).not.toContain(loginPath);
    await expect.poll(() => run.pending()).toBeUndefined();
    await run.noPrompt();
    await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  }
  for (const mode of ['challenge', 'shadow-challenge']) {
    await run.load(mode);
    const account = mode + '-fixture';
    await run.fill(account, 'test-password-challenge!');
    await run.submit();
    await expect(run.page.getByRole('button', { name: 'Continue authentication' })).toBeVisible();
    await run.noPrompt();
    expect(await run.pending()).toBeTruthy();
    await run.page.locator('[autocomplete=one-time-code]').fill('123456');
    await run.page.getByRole('button', { name: 'Continue authentication' }).click();
    await expect(run.page.getByRole('heading', { name: 'Welcome to the test account' })).toBeVisible();
    await (await run.prompt(account)).getByRole('button', { name: '忽略' }).click();
  }
});

dv('DV-004 rejects incomplete and synthetic gestures and unrelated navigation', async ({ run }) => {
  await run.load('unclear');
  await run.page.locator('#username').fill('unrelated-fixture');
  await run.submit();
  expect(await run.pending()).toBeUndefined();
  await run.page.locator('#password').fill('test-password-unrelated!');
  await run.page.locator('#login').evaluate((button) => button.click());
  await run.noPrompt();
  expect((await run.pending())?.input).toBe(true);
  await run.submit();
  await expect.poll(async () => !!await run.pending()).toBe(true);
  const unrelated = await run.context.newPage();
  await unrelated.goto(developer + '/unrelated');
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  await unrelated.close();
  await run.page.getByRole('link', { name: 'Help' }).click();
  await expect.poll(() => run.pending()).toBeUndefined();
  await run.noPrompt();

  for (const label of ['Send feedback', 'Send feedback to shared endpoint', 'Submit feedback with script',
    'Jump to shared endpoint', 'Elsewhere', 'Other section']) {
    await run.load('unclear');
    await run.fill('unrelated-fixture', 'test-password-unrelated!');
    await run.submit();
    await expect.poll(async () => !!await run.pending()).toBe(true);
    await run.page.getByRole('button', { name: label, exact: true }).click();
    await expect.poll(() => run.page.url()).not.toContain(loginPath);
    if (label !== 'Other section') {
      await expect.poll(() => run.pending(), { message: `No pending login after ${label}` }).toBeUndefined();
    }
    await run.noPrompt();
    await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  }

  await run.load('unclear');
  await run.fill('unrelated-fixture', 'test-password-unrelated!');
  await run.submit();
  await expect.poll(async () => !!await run.pending()).toBe(true);
  await run.page.locator('#feedback').evaluate((form) => form.submit());
  await expect.poll(() => run.pending()).toBeUndefined();
  await run.noPrompt();

  await run.load('late-load');
  await run.fill('unfinished-document-fixture', 'test-password-unfinished!');
  await run.submit();
  await expect.poll(async () => !!await run.pending()).toBe(true);
  expect(await run.page.evaluate(() => document.readyState)).toBe('interactive');
  await run.page.getByRole('button', { name: 'Other section' }).click();
  run.releaseResource();
  await run.page.waitForLoadState('load');
  await run.noPrompt();
  expect((await run.pending())?.destination).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();

  await run.load('unclear');
  await run.fill('typed-fixture', 'test-password-typed!');
  await run.submit();
  await expect.poll(async () => !!await run.pending()).toBe(true);
  const cdp = await run.context.newCDPSession(run.page);
  await cdp.send('Page.navigate', { url: developer + '/typed', transitionType: 'typed' });
  await expect.poll(() => run.pending()).toBeUndefined();
  await run.noPrompt();

  await run.load('unclear');
  await run.fill('expiry-fixture', 'test-password-expiry!');
  await run.submit();
  await expect.poll(async () => !!await run.pending()).toBe(true);
  await run.worker.evaluate(() => {
    globalThis.originalNow = Date.now;
    Date.now = () => globalThis.originalNow() + 121000;
  });
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  await run.worker.evaluate(() => { Date.now = globalThis.originalNow; });

  await run.load('unclear');
  await run.fill('revoked-fixture', 'test-password-revoked!');
  await run.submit();
  await expect.poll(async () => !!await run.pending()).toBe(true);
  const settings = await run.context.newPage();
  const extensionId = new URL(run.extension).hostname;
  await settings.goto('chrome://extensions/?id=' + extensionId);
  const changeHostAccess = (hostAccess) => settings.evaluate(({ extensionId, hostAccess }) =>
    new Promise((resolveChange, rejectChange) => chrome.developerPrivate.updateExtensionConfiguration({ extensionId, hostAccess }, () => {
      if (chrome.runtime.lastError) rejectChange(new Error(chrome.runtime.lastError.message));
      else resolveChange();
    })), { extensionId, hostAccess });
  await changeHostAccess('ON_CLICK');
  await expect.poll(() => run.worker.evaluate((origin) => chrome.permissions.contains({ origins: [origin + '/*'] }), login)).toBe(false);
  await run.worker.evaluate((id) => chrome.tabs.update(id, { active: true }), run.tabId());
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  await changeHostAccess('ON_ALL_SITES');
  await settings.close();
  await expect.poll(() => run.pending()).toBeUndefined();
  await run.load('unclear');
  await run.fill('closed-fixture', 'test-password-closed!');
  await run.submit();
  await expect.poll(async () => !!await run.pending()).toBe(true);
  await run.page.close();
  await expect.poll(() => run.pending()).toBeUndefined();
});

dv('DV-005 classifies original-site credentials and requires confirmation', async ({ run }) => {
  const alice = (await run.ask({ type: 'items' })).items.find((item) => item.account === 'alice');
  await run.load();
  await run.fill('alice', 'fixture-A1!');
  await run.submit();
  await expect(run.page).toHaveURL(developer + '/result');
  await expect.poll(() => run.pending()).toBeUndefined();
  await run.noPrompt();

  await run.load();
  await run.fill('alice', 'cross-fixture-updated!');
  await run.submit();
  let popup = await run.prompt('更新密码');
  await popup.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe('fixture-A1!');

  await run.load();
  await run.fill('alice', 'cross-fixture-updated!');
  await run.submit();
  popup = await run.prompt('更新密码');
  await popup.getByRole('button', { name: '更新密码' }).click();
  await expect(popup.getByText('密码已更新')).toBeVisible();
  const updated = await run.ask({ type: 'detail', itemId: alice.id });
  expect(updated).toMatchObject({ summary: { id: alice.id, created_at: alice.created_at },
    secret: { url: login, password: 'cross-fixture-updated!' } });

  await popup.close();
  await run.load();
  await run.fill('fresh-bound-origin', 'cross-fixture-new!');
  await run.submit();
  popup = await run.prompt('fresh-bound-origin');
  await expect(popup.getByRole('button', { name: '保存登录信息' })).toBeVisible();
  await popup.close();

  await run.ask({ type: 'lock' });
  await run.load();
  await run.fill('bob', 'cross-fixture-bob-updated!');
  await run.submit();
  popup = await run.prompt('解锁以比较已有账号');
  const opened = run.context.waitForEvent('page');
  await popup.getByRole('button', { name: '解锁以比较已有账号' }).click();
  const unlock = await opened;
  await unlock.locator('input[type=password]').fill(master);
  await unlock.getByRole('button', { name: '解锁', exact: true }).click();
  await expect.poll(() => popup.isClosed() && unlock.isClosed()).toBe(true);
  await run.prompt('更新密码');
});

dv('DV-006 uses the toolbar API and the compatibility popup only once', async ({ run }) => {
  await run.worker.evaluate(() => { globalThis.disableToolbar = false; });
  await run.load();
  await run.fill('toolbar-fixture', 'test-password-toolbar!');
  await run.submit();
  await expect.poll(() => run.calls()).toEqual({ open: 1, fallback: 0 });
  await expect.poll(() => run.worker.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['POPUP'] }))
    .filter(({ documentUrl }) => documentUrl?.includes('/hint.html#')).length)).toBe(1);
  const toolbarId = await run.promptUrl();
  expect(toolbarId).toContain('/hint.html#');
  await run.worker.evaluate(() => { globalThis.disableToolbar = true; });
  await run.load();
  await run.fill('fallback-fixture', 'test-password-fallback!');
  await run.submit();
  await run.prompt('fallback-fixture');
  await sleep(500);
  expect(await run.calls()).toEqual({ open: 1, fallback: 1 });
  await (await run.prompt('fallback-fixture')).getByRole('button', { name: '忽略' }).click();
  await run.worker.evaluate(() => { globalThis.disablePopupAssignment = true; });
  await run.load();
  await run.fill('fallback-without-assignment', 'test-password-fallback!');
  await run.submit();
  await run.prompt('fallback-without-assignment');
  expect(await run.calls()).toEqual({ open: 1, fallback: 2 });
});

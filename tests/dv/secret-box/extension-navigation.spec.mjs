import { chromium, expect, test } from '@playwright/test';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, resolve } from 'node:path';
import { build } from 'vite';
import { inspectNativePrompts, nativePromptReader } from './native-password-prompt.mjs';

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
  await cp(resolve(root, process.env.SECRET_BOX_EXTENSION_DIST ?? 'extension/dist'), extensionDirectory, { recursive: true });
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
  if (url.origin === login && url.pathname === loginPath && mode === 'frame-removal') {
    return route.fulfill({ contentType: 'text/html', body: '<main><iframe title="Account login" src="' +
      callback + '/framed-login"></iframe><p role="status">Account panel open</p></main>' });
  }
  if (url.origin === callback && url.pathname === '/framed-login') {
    return route.fulfill({ contentType: 'text/html', body: '<form onsubmit="event.preventDefault()">' + inputs +
      '<button id="native" type="submit">Log in</button></form>' });
  }
  if (url.origin === login && url.pathname === loginPath && mode === 'slow-script') {
    return route.fulfill({ contentType: 'text/html', body: '<form onsubmit="event.preventDefault();' +
      'setTimeout(() => location.assign(\'/slow-result\'), 0)">' + inputs + '<button id="native">Log in</button></form>' });
  }
  if (url.origin === login && url.pathname === '/slow-result') {
    await releaseResource;
    return route.fulfill({ contentType: 'text/html', body: '<main><h1>Account settings</h1></main>' });
  }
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

const panelDv = test.extend({
  legacySaveWindow: [false, { option: true }],
  run: async ({ viewport, legacySaveWindow }, use) => {
    const folder = await mkdtemp(resolve(tmpdir(), 'secret-box-navigation-browser-'));
    const held = Promise.withResolvers();
    let context;
    try {
      context = await chromium.launchPersistentContext(folder, { headless: true, channel: 'chromium', viewport,
        executablePath: process.env.SECRET_BOX_CHROMIUM_EXECUTABLE ?? undefined,
        args: ['--screen-info={1280x900}', '--disable-extensions-except=' + extensionDirectory, '--load-extension=' + extensionDirectory,
          '--host-resolver-rules=MAP id1.cloud.huawei.com ~NOTFOUND, MAP oauth-login1.cloud.huawei.com ~NOTFOUND, MAP developer.huawei.com ~NOTFOUND, MAP other.example.test ~NOTFOUND, MAP www.paypal.com ~NOTFOUND, MAP developer.paypal.com ~NOTFOUND'],
      });
      await context.route('https://**/*', (route) => response(route, held.promise));
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
      const extension = 'chrome-extension://' + new URL(worker.url()).hostname;
      await worker.evaluate((legacy) => {
        if (legacy) {
          // Legacy window suites exercise a browser without an in-page save host.
          const send = chrome.tabs.sendMessage.bind(chrome.tabs);
          chrome.tabs.sendMessage = (id, message, ...args) =>
            message.type === 'save-panel-show' ? Promise.resolve(false) : send(id, message, ...args);
        } else {
          // Count only accepted requests forwarded to the vault, without retaining their contents.
          const send = chrome.runtime.sendMessage.bind(chrome.runtime);
          globalThis.saveCommands = 0;
          chrome.runtime.sendMessage = (message, ...args) => {
            if (message.channel === 'vault' && message.command?.type === 'hint-save') globalThis.saveCommands++;
            return send(message, ...args);
          };
        }
        const api = chrome.action.openPopup?.bind(chrome.action);
        globalThis.openCalls = 0;
        globalThis.fallbackCalls = 0;
        globalThis.saveWindowRequests = [];
        globalThis.disableToolbar = true;
        globalThis.disablePopupAssignment = false;
        globalThis.navigationEvents = [];
        const create = chrome.windows.create.bind(chrome.windows);
        chrome.windows.create = async (options) => {
          if (!options.url?.startsWith(chrome.runtime.getURL('hint.html?surface=save#'))) return create(options);
          const positioned = options.left !== undefined || options.top !== undefined;
          globalThis.saveWindowRequests.push(positioned ? 'positioned' : 'unpositioned');
          const { left, top, width, height, type } = options;
          if (positioned) globalThis.saveBounds = { left, top, width, height, type };
          if (globalThis.saveWindowError && positioned) throw new Error(globalThis.saveWindowError);
          const created = await create(options);
          if (created?.id !== undefined) globalThis.fallbackCalls++;
          return created;
        };
        if (api) chrome.action.openPopup = async (options) => {
          if (globalThis.disableToolbar) throw new Error('Fixture: missing toolbar popup capability');
          const opened = await api(options);
          globalThis.openCalls++;
          return opened;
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
      }, legacySaveWindow);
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
      const findPrompt = () => context.pages().find((candidate) => candidate.url().startsWith(extension + '/hint.html?surface=save#'));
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

const dv = panelDv.extend({ legacySaveWindow: true });
// Let the popup's content viewport follow the native browser window during resize.
const compact = dv.extend({ viewport: null });

const saveFrames = (run) => run.page.frames().filter((frame) =>
  frame.url().startsWith(run.extension + '/hint.html?surface=panel&'));
const button = (frame, name) => frame.getByRole('button', { name, exact: true });
const saveCommands = (run) => run.worker.evaluate(() => globalThis.saveCommands);
const accountRows = async (run, account) => (await run.ask({ type: 'items' })).items.filter((row) => row.account === account);

async function noSaveWindow(run) {
  expect(await run.worker.evaluate(() => globalThis.saveWindowRequests)).toEqual([]);
  expect(await run.calls()).toEqual({ open: 0, fallback: 0 });
  expect(await run.promptUrl()).toBe(run.extension + '/popup.html');
}

async function showPanel(run, account, { manual = false, password = 'panel-fixture-password!' } = {}) {
  await run.load('native');
  await run.fill(account, password);
  if (manual) {
    await expect.poll(() => run.pending()).toMatchObject({ input: true, staged: true });
    await run.ask({ type: 'open-pending' });
  } else await run.submit();
  return visiblePanel(run, account);
}

async function visiblePanel(run, account) {
  await expect.poll(() => saveFrames(run).length, { timeout: 7_000 }).toBe(1);
  const [frame] = saveFrames(run);
  expect(frame.parentFrame()).toBe(run.page.mainFrame());
  await expect(frame.locator('main.save-panel')).toContainText(account);
  await expect(button(frame, '关闭')).toBeInViewport();
  await noSaveWindow(run);
  return frame;
}

// Inspect the actual iframe in its closed shadow root through Chromium's debugger.
// Listening before login also catches short animations that finish before a locator resolves.
async function watchPanelMotion(run) {
  const session = await run.context.newCDPSession(run.page);
  const animations = [];
  await session.send('Animation.enable');
  session.on('Animation.animationStarted', ({ animation }) => {
    if (animation.type === 'WebAnimation') animations.push(animation.source);
  });
  return async (reduced) => {
    if (reduced) {
      expect(animations).toHaveLength(0);
    } else {
      await expect.poll(() => animations.length).toBe(1);
      const [{ backendNodeId, duration }] = animations;
      const { node } = await session.send('DOM.describeNode', { backendNodeId });
      expect(node.nodeName).toBe('IFRAME');
      expect(node.attributes).toContain('密匣保存登录信息');
      expect(duration).toBeGreaterThan(0);
      expect(duration).toBeLessThan(400);
    }
    await session.detach();
  };
}

async function panelGeometry(frame) {
  const iframe = await frame.frameElement();
  return iframe.evaluate(async (element) => {
    await Promise.all(element.getAnimations().map((animation) => animation.finished));
    const { top, right, width, height } = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return { top, right: innerWidth - right, width, height, radius: parseFloat(style.borderRadius), shadow: style.boxShadow };
  });
}

for (const manual of [false, true]) {
  panelDv('Save panel T01 ' + (manual ? 'manual update' : 'automatic save') + ' uses the top-right iframe', async ({ run }) => {
    const checkMotion = await watchPanelMotion(run);
    const frame = await showPanel(run, manual ? 'alice' : 'panel-auto', { manual });
    const geometry = await panelGeometry(frame);
    expect(geometry).toMatchObject({ top: 16, right: 16, width: 360 });
    expect(geometry.radius).toBeGreaterThan(0);
    expect(geometry.shadow).not.toBe('none');
    await checkMotion(false);
    const main = frame.locator('main');
    expect(await main.evaluate((el) => getComputedStyle(el).padding)).toBe('16px');
    await expect(main.locator('header, h1, h2, .brand-mark')).toHaveCount(0);
    await expect(frame.getByRole('button', { name: /最大化|最小化|Maximize|Minimize/u })).toHaveCount(0);
    await expect(frame.getByLabel('密码已遮挡')).toHaveText('••••••••');
    await expect(main).not.toContainText('panel-fixture-password!');
    await expect(button(frame, manual ? '更新密码' : '保存登录信息')).toBeEnabled();
    await run.page.screenshot({ path: test.info().outputPath('save-panel.png') });
    await button(frame, '关闭').click();
    await expect.poll(() => saveFrames(run).length).toBe(0);
    expect(await saveCommands(run)).toBe(0);
    await noSaveWindow(run);
  });
}

panelDv('Save panel T02 fits narrow screens, respects reduced motion and scrolls long edits', async ({ run }) => {
  await run.page.emulateMedia({ reducedMotion: 'reduce' });
  await run.page.setViewportSize({ width: 340, height: 760 });
  const checkMotion = await watchPanelMotion(run);
  const frame = await showPanel(run, 'panel-narrow');
  const size = await panelGeometry(frame);
  expect(size).toMatchObject({ top: 16, right: 16, width: 308 });
  await checkMotion(true);
  const height = () => frame.evaluate(() => innerHeight);
  await button(frame, '修改登录信息').click();
  await button(frame, '修改密码').click();
  await expect.poll(height).toBeGreaterThan(size.height);
  await button(frame, '取消修改').click();
  await expect.poll(height).toBe(size.height);
  await button(frame, '修改登录信息').click();
  const long = 'panel-long-'.repeat(150);
  await frame.getByRole('textbox', { name: '账号' }).fill(long);
  await button(frame, '应用修改').click();
  await expect(frame.locator('.credentials')).toContainText(long);
  await run.page.setViewportSize({ width: 320, height: 420 });
  await expect.poll(() => panelGeometry(frame)).toMatchObject({ top: 16, right: 16, width: 288, height: 388 });
  expect(await frame.evaluate(() => {
    const el = document.scrollingElement;
    return el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth;
  })).toBe(true);
  await button(frame, '忽略').scrollIntoViewIfNeeded();
  await expect(button(frame, '忽略')).toBeInViewport();
  await button(frame, '忽略').click();
  await expect.poll(() => frame.isDetached()).toBe(true);
  expect(await saveCommands(run)).toBe(0);
  await noSaveWindow(run);
});

panelDv('Save panel T03 edits a new credential and commits once only after confirmation', async ({ run }) => {
  await run.page.addInitScript(() => {
    if (window !== top) return;
    window.panelNotices = [];
    window.addEventListener('message', (event) => {
      if (!event.origin.startsWith('chrome-extension://') ||
          !event.data?.type?.startsWith('secret-box-panel-')) return;
      window.panelNotices.push({ type: event.data.type, keys: Object.keys(event.data).sort(),
        validHeight: Number.isSafeInteger(event.data.height) });
    });
  });
  const original = 'panel-before-edit';
  const edited = 'panel-after-edit';
  const frame = await showPanel(run, original);
  await button(frame, '修改登录信息').click();
  await frame.getByRole('textbox', { name: '账号' }).fill(edited);
  await button(frame, '修改密码').click();
  await frame.locator('input[type=password]').fill('panel-edited-password!');
  await button(frame, '应用修改').click();
  await expect(frame.locator('.credentials')).toContainText(edited);
  await expect(frame.locator('main')).not.toContainText('panel-edited-password!');
  expect(await accountRows(run, original)).toHaveLength(0);
  expect(await accountRows(run, edited)).toHaveLength(0);
  expect(await saveCommands(run)).toBe(0);
  await button(frame, '保存登录信息').dblclick();
  await expect(frame.getByText('已加密保存')).toBeVisible();
  await expect(button(frame, '保存登录信息')).toHaveCount(0);
  expect(await saveCommands(run)).toBe(1);
  const rows = await accountRows(run, edited);
  expect(rows).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: rows[0].id })).secret)
    .toMatchObject({ url: login, password: 'panel-edited-password!' });
  await button(frame, '关闭').click();
  await expect.poll(() => frame.isDetached()).toBe(true);
  const notices = await run.page.evaluate(() => window.panelNotices);
  expect(notices.at(-1)).toMatchObject({ type: 'secret-box-panel-close', keys: ['type'] });
  expect(notices.length).toBeGreaterThan(1);
  for (const notice of notices.slice(0, -1)) {
    expect(notice).toEqual({ type: 'secret-box-panel-size', keys: ['height', 'type'], validHeight: true });
  }
  await noSaveWindow(run);
});

panelDv('Save panel T03 returns to a locked update after unlock without writing early', async ({ run }) => {
  const [alice] = await accountRows(run, 'alice');
  const password = async () => (await run.ask({ type: 'detail', itemId: alice.id })).secret.password;
  expect(await password()).toBe('fixture-A1!');
  await run.ask({ type: 'lock' });
  const locked = await showPanel(run, 'alice', { password: 'panel-updated!' });
  await expect(button(locked, '更新密码')).toHaveCount(0);
  const opened = run.context.waitForEvent('page');
  await button(locked, '解锁以更新密码').click();
  const unlock = await opened;
  await expect.poll(() => locked.isDetached()).toBe(true);
  await unlock.locator('input[type=password]').fill(master);
  await button(unlock, '解锁').click();
  await expect.poll(() => unlock.isClosed()).toBe(true);
  const frame = await visiblePanel(run, 'alice');
  await expect(button(frame, '更新密码')).toBeEnabled();
  expect(await password()).toBe('fixture-A1!');
  expect(await saveCommands(run)).toBe(0);
  await button(frame, '更新密码').click();
  await expect(frame.getByText('密码已更新')).toBeVisible();
  expect(await password()).toBe('panel-updated!');
  expect(await saveCommands(run)).toBe(1);
  expect(await accountRows(run, 'alice')).toHaveLength(1);
  await noSaveWindow(run);
});

panelDv('Save panel T03 ignore and never-save do not write or suppress an exact update', async ({ run }) => {
  const ignored = await showPanel(run, 'panel-ignore');
  await button(ignored, '忽略').click();
  await expect.poll(() => ignored.isDetached()).toBe(true);
  const preference = await showPanel(run, 'panel-preference');
  await button(preference, '此站点不再自动询问').click();
  await expect.poll(() => preference.isDetached()).toBe(true);
  await run.load('native');
  await run.fill('panel-suppressed', 'panel-suppressed-password!');
  await run.submit();
  await expect.poll(async () => !!(await run.pending())?.hintId).toBe(true);
  await run.noPrompt();
  expect(saveFrames(run)).toHaveLength(0);
  const update = await showPanel(run, 'alice');
  await button(update, '保留原密码').click();
  await expect.poll(() => update.isDetached()).toBe(true);
  expect(await saveCommands(run)).toBe(0);
  const { items } = await run.ask({ type: 'items' });
  expect(items.filter((row) => ['panel-ignore', 'panel-preference', 'panel-suppressed'].includes(row.account))).toHaveLength(0);
  await noSaveWindow(run);
});

panelDv('Save panel T05 reuses one frame, recovers a removed host and revokes it on navigation', async ({ run }) => {
  const account = 'panel-reopen';
  const first = await showPanel(run, account);
  await Promise.all([run.ask({ type: 'open-pending' }), run.ask({ type: 'open-pending' })]);
  expect(await visiblePanel(run, account)).toBe(first);
  // Simulate the site replacing its top-level DOM without dismissing the pending credential.
  await run.page.evaluate(() => document.elementFromPoint(innerWidth - 60, 60).remove());
  await expect.poll(() => first.isDetached()).toBe(true);
  await run.ask({ type: 'open-pending' });
  const next = await visiblePanel(run, account);
  expect(next.url()).not.toBe(first.url());
  await run.page.goto('https://other.example.test/unrelated');
  await expect.poll(() => next.isDetached()).toBe(true);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  expect(saveFrames(run)).toHaveLength(0);
  expect(await saveCommands(run)).toBe(0);
  expect(await accountRows(run, account)).toHaveLength(0);
  await noSaveWindow(run);
});

panelDv('Save panel T05 rejects a trusted click through an opaque overlay', async ({ run }) => {
  const account = 'panel-covered';
  const frame = await showPanel(run, account);
  await panelGeometry(frame);
  await run.page.evaluate(() => {
    const cover = document.createElement('div');
    cover.id = 'cover';
    cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:white;pointer-events:none';
    document.documentElement.appendChild(cover);
  });
  await button(frame, '保存登录信息').click();
  await expect(frame.getByRole('alert')).toContainText('遮挡');
  expect(await saveCommands(run)).toBe(0);
  expect(await accountRows(run, account)).toHaveLength(0);
  await run.page.evaluate(() => document.querySelector('#cover').remove());
  await button(frame, '关闭').press('Escape');
  await expect.poll(() => frame.isDetached()).toBe(true);
  await noSaveWindow(run);
});

panelDv('Save panel T05 keeps the account picker independent of a manual prompt', async ({ run }) => {
  const frame = await showPanel(run, 'panel-manual', { manual: true });
  await run.page.locator('#password').click();
  const picker = () => run.page.frames().find((f) => f.url().startsWith(run.extension + '/hint.html#'));
  await expect.poll(() => !!picker()).toBe(true);
  const accounts = picker();
  const alice = accounts.getByRole('button', { name: /Alice personal/u });
  await expect(alice).toBeVisible();
  expect(saveFrames(run)).toHaveLength(1);
  expect(frame.isDetached()).toBe(false);
  await alice.click();
  // Choosing from a password field preserves a manually entered username.
  await expect(run.page.locator('#username')).toHaveValue('panel-manual');
  await expect(run.page.locator('#password')).toHaveValue('fixture-A1!');
  await expect.poll(() => accounts.isDetached()).toBe(true);
  expect(await saveCommands(run)).toBe(0);
  await noSaveWindow(run);
});

// Only intercept the show request. The original check/close messages, frame, vault,
// timeout and fallback window are exercised by Chromium throughout these cases.
async function interruptPanelShow(run, mode) {
  await run.worker.evaluate((mode) => {
    const send = chrome.tabs.sendMessage.bind(chrome.tabs);
    globalThis.panelShows = 0;
    chrome.tabs.sendMessage = async (id, message, ...args) => {
      if (message.type !== 'save-panel-show') return send(id, message, ...args);
      globalThis.panelShows++;
      if (mode === 'unsupported') throw new Error('Fixture: unsupported panel message');
      if (mode === 'failed') return false;
      const shown = await send(id, message, ...args);
      if (!shown) return false;
      await new Promise((resolve) => { globalThis.releasePanelReply = resolve; });
      return shown;
    };
  }, mode);
}

for (const mode of ['unsupported', 'failed', 'late']) {
  panelDv('Save panel T06 falls back once for a valid candidate when show is ' + mode, async ({ run }) => {
    await interruptPanelShow(run, mode);
    const account = 'panel-fallback-' + mode;
    await run.load('native');
    await run.fill(account, 'panel-fallback-password!');
    await run.submit();
    if (mode === 'late') {
      const stale = await visiblePanel(run, account);
      await expect.poll(() => run.worker.evaluate(() => !!globalThis.releasePanelReply)).toBe(true);
      await button(stale, '保存登录信息').click();
      await expect(stale.getByRole('alert')).toContainText('失效');
      await expect.poll(() => stale.isDetached(), { timeout: 6_000 }).toBe(true);
    }
    const popup = await run.prompt(account);
    if (mode === 'late') await run.worker.evaluate(() => globalThis.releasePanelReply());
    expect(saveFrames(run)).toHaveLength(0);
    expect(await saveCommands(run)).toBe(0);
    expect(await accountRows(run, account)).toHaveLength(0);
    await button(popup, '保存登录信息').click();
    await expect(popup.getByText('已加密保存')).toBeVisible();
    expect(await accountRows(run, account)).toHaveLength(1);
    expect(await saveCommands(run)).toBe(1);
    expect(await run.worker.evaluate(() => globalThis.panelShows)).toBe(1);
    expect(await run.worker.evaluate(() => globalThis.saveWindowRequests)).toHaveLength(1);
    expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
    expect(saveFrames(run)).toHaveLength(0);
  });
}

panelDv('Save panel T06 never falls back when navigation revokes a pending show', async ({ run }) => {
  await interruptPanelShow(run, 'late');
  const account = 'panel-revoked';
  const frame = await showPanel(run, account);
  await expect.poll(() => run.worker.evaluate(() => !!globalThis.releasePanelReply)).toBe(true);
  await run.page.goto('https://other.example.test/unrelated');
  await expect.poll(() => frame.isDetached()).toBe(true);
  await run.worker.evaluate(() => globalThis.releasePanelReply());
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await run.noPrompt();
  await noSaveWindow(run);
  expect(saveFrames(run)).toHaveLength(0);
  expect(await saveCommands(run)).toBe(0);
  expect(await accountRows(run, account)).toHaveLength(0);
});

async function moveSource(run, left, top, width) {
  return run.worker.evaluate(async ({ id, left, top, width }) => {
    const { windowId } = await chrome.tabs.get(id);
    await chrome.windows.update(windowId, { left, top, width, height: 650, focused: true });
    return chrome.windows.get(windowId);
  }, { id: run.tabId(), left, top, width });
}

function expectPlacement(source, bounds) {
  const inset = source.left + source.width - bounds.left - bounds.width;
  expect(bounds.type).toBe('popup');
  expect(bounds.width).toBeLessThan(385);
  expect(bounds.height).toBeLessThan(410);
  expect(bounds.top - source.top).toBeGreaterThanOrEqual(75);
  expect(bounds.top - source.top).toBeLessThanOrEqual(105);
  if (source.width >= 700) {
    expect(Math.abs(inset - 130)).toBeLessThanOrEqual(10);
  } else {
    expect(bounds.left).toBeGreaterThanOrEqual(source.left);
    expect(inset).toBeGreaterThanOrEqual(0);
    expect(inset).toBeLessThan(120);
  }
}

async function fittedHeight(popup) {
  const main = popup.locator('main');
  await expect.poll(() => main.evaluate((box) =>
    Math.abs(innerHeight - box.getBoundingClientRect().height))).toBeLessThanOrEqual(2);
  await expect(main.locator('header, h1, h2, .brand-mark')).toHaveCount(0);
  await expect(popup.getByRole('button', { name: '关闭' })).toBeVisible();
  const padding = await main.evaluate((box) => {
    const style = getComputedStyle(box);
    return [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft];
  });
  for (const side of padding) expect(side).toMatch(/^1[456]px$/u);
  return popup.evaluate(() => innerHeight);
}

compact('Compact prompt T01/T03 repositions the same save window on a narrower source', async ({ run }) => {
  await run.load('native');
  const source = await moveSource(run, 50, 40, 980);
  await run.fill('compact-fixture', 'compact-password!');
  await run.submit();
  const popup = await run.prompt('compact-fixture');
  expectPlacement(source, await run.worker.evaluate(() => globalThis.saveBounds));
  await expect(popup.getByLabel('密码已遮挡')).toHaveText('••••••••');
  await expect(popup.locator('main')).not.toContainText('compact-password!');
  const height = await fittedHeight(popup);
  expect(height).toBeLessThan(410);
  // Headless Chromium can mark both windows focused. Restore the source so
  // lastFocusedWindow observes the same transition as a user switching back.
  await run.worker.evaluate(async (id) => {
    const { windowId } = await chrome.tabs.get(id);
    await chrome.windows.update(windowId, { state: 'minimized' });
    await chrome.windows.update(windowId, { state: 'normal', focused: true });
  }, run.tabId());
  const narrow = await moveSource(run, 240, 110, 480);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(login);
  await run.ask({ type: 'open-pending' });
  expect(await run.prompt('compact-fixture')).toBe(popup);
  expectPlacement(narrow, await popup.evaluate(() => chrome.windows.getCurrent()));
  expect(await fittedHeight(popup)).toBe(height);
  expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
  expect(await run.promptUrl()).toBe(run.extension + '/popup.html');
  await popup.getByRole('button', { name: '关闭' }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  expect((await run.ask({ type: 'items' })).items.some((item) => item.account === 'compact-fixture')).toBe(false);
});

compact('Compact prompt T01 opens a manual update at the source window', async ({ run }) => {
  await run.load('native');
  const source = await moveSource(run, 150, 85, 890);
  await run.fill('alice', 'compact-updated!');
  await expect.poll(() => run.pending()).toMatchObject({ input: true, staged: true });
  await run.ask({ type: 'open-pending' });
  const popup = await run.prompt('更新密码');
  expectPlacement(source, await run.worker.evaluate(() => globalThis.saveBounds));
  const height = await fittedHeight(popup);
  expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
  const alice = (await run.ask({ type: 'items' })).items.find((item) => item.account === 'alice');
  const password = async () => (await run.ask({ type: 'detail', itemId: alice.id })).secret.password;
  expect(await password()).toBe('fixture-A1!');
  await popup.getByRole('button', { name: '更新密码' }).click();
  await expect(popup.getByText('密码已更新')).toBeVisible();
  expect(await fittedHeight(popup)).toBeLessThan(height);
  expect(await password()).toBe('compact-updated!');
});

compact('Compact prompt T02 grows and shrinks during edits and scrolls for long accounts', async ({ run }) => {
  await run.load('native');
  await run.fill('compact-edit', 'compact-password!');
  await run.submit();
  const popup = await run.prompt('compact-edit');
  const click = (name) => popup.getByRole('button', { name, exact: true }).click();
  const height = await fittedHeight(popup);
  await click('修改登录信息');
  await click('修改密码');
  expect(await fittedHeight(popup)).toBeGreaterThan(height);
  await click('取消修改');
  expect(await fittedHeight(popup)).toBe(height);
  await click('修改登录信息');
  const longAccount = 'long-account-'.repeat(150);
  await popup.getByRole('textbox', { name: '账号' }).fill(longAccount);
  await click('应用修改');
  await expect(popup.getByText(longAccount, { exact: true })).toBeVisible();
  await expect.poll(() => popup.evaluate(() => innerHeight)).toBeGreaterThan(height);
  const root = popup.locator('html');
  expect(await root.evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth)).toBe(true);
  await click('保存登录信息');
  await expect(popup.getByText('已加密保存')).toBeInViewport();
  expect((await run.ask({ type: 'items' })).items.filter((item) => item.account === longAccount)).toHaveLength(1);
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
    if (mode === 'restore') {
      await expect(run.page.locator('input[type=password]')).toBeVisible();
      await run.page.locator('form').evaluate((form) => form.remove());
    }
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

dv('DV-006 presents one save window independently of toolbar popup availability', async ({ run }) => {
  await run.worker.evaluate(() => { globalThis.disableToolbar = false; });
  await run.load();
  await run.fill('toolbar-fixture', 'test-password-toolbar!');
  await run.submit();
  const first = await run.prompt('toolbar-fixture');
  expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
  expect(await run.promptUrl()).toBe(run.extension + '/popup.html');
  await first.getByRole('button', { name: '忽略' }).click();
  await expect.poll(() => first.isClosed()).toBe(true);
  await run.worker.evaluate(() => { globalThis.disableToolbar = true; });
  await run.load();
  await run.fill('fallback-fixture', 'test-password-fallback!');
  await run.submit();
  await run.prompt('fallback-fixture');
  await sleep(500);
  expect(await run.calls()).toEqual({ open: 0, fallback: 2 });
  await (await run.prompt('fallback-fixture')).getByRole('button', { name: '忽略' }).click();
  await run.worker.evaluate(() => { globalThis.disablePopupAssignment = true; });
  await run.load();
  await run.fill('fallback-without-assignment', 'test-password-fallback!');
  await run.submit();
  await run.prompt('fallback-without-assignment');
  expect(await run.calls()).toEqual({ open: 0, fallback: 3 });
});

dv('CONFORMANCE T-006 keeps a slow renderer navigation bound to its source and presents once on foreground return', async ({ run }) => {
  test.setTimeout(45_000);
  const account = 'slow-navigation-fixture';
  await run.load('slow-script');
  await run.fill(account, 'fixture-slow-navigation!');
  const submitted = run.submit();
  try {
    await expect.poll(async () => (await run.pending())?.attempt?.address).toBe(login + '/slow-result');
    const source = (await run.pending()).source.documentId;
    const other = await run.context.newPage();
    await other.goto(developer + '/unrelated');
    await other.bringToFront();
    // The source report and navigation start must survive the ten-second recent-event cache.
    await sleep(10_300);
    run.releaseResource();
    await submitted;
    await expect(run.page.getByRole('heading', { name: 'Account settings' })).toBeVisible();
    await expect.poll(async () => !!(await run.pending())?.hintId).toBe(true);
    const confirmed = await run.pending();
    expect(confirmed.source.documentId).toBe(source);
    expect(confirmed.destination.documentId).not.toBe(source);
    expect(confirmed.saveOfferDocumentId).toBe(confirmed.destination.documentId);
    expect(confirmed.progressDeadline).toBeGreaterThan(confirmed.submittedAt + 120_000);
    expect(confirmed.progressDeadline).toBeLessThanOrEqual(confirmed.submittedAt + 300_000);
    expect(await run.calls()).toEqual({ open: 0, fallback: 0 });
    await run.page.bringToFront();
    const popup = await run.prompt(account);
    expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
    await popup.getByRole('button', { name: '忽略' }).click();
    await expect.poll(() => popup.isClosed()).toBe(true);
    expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
  } finally {
    run.releaseResource();
    await submitted.catch(() => undefined);
  }
});

dv('CONFORMANCE T-007 waits for the parent authentication result after a submitted child frame disappears', async ({ run }) => {
  const account = 'frame-removal-fixture';
  await run.load('frame-removal');
  const child = run.page.frameLocator('iframe[title="Account login"]');
  await child.locator('#username').fill(account);
  await child.locator('#password').fill('fixture-child-frame!');
  await child.locator('#password').press('Enter');
  await expect.poll(async () => {
    const attempt = await run.pending();
    return attempt?.source.origin === callback && attempt.staged && !attempt.input;
  }).toBe(true);
  await run.page.locator('iframe').evaluate((frame) => frame.remove());
  await run.noPrompt();
  expect(await run.calls()).toEqual({ open: 0, fallback: 0 });
  await run.page.getByRole('status').evaluate((node) => { node.textContent = 'Login successful'; });
  const popup = await run.prompt(account);
  await expect(popup.getByText(callback, { exact: true })).toBeVisible();
  expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
  await popup.getByRole('button', { name: '保存登录信息' }).click();
  await expect(popup.getByText('已加密保存')).toBeVisible();
  const item = (await run.ask({ type: 'items' })).items.find((row) => row.account === account);
  expect((await run.ask({ type: 'detail', itemId: item.id })).secret.url).toBe(callback);
});

for (const witness of ['parent', 'top', 'removed-only', 'stale-success', 'sibling', 'revoked-ancestor']) {
  dv('G07 nested login frame disappears / ' + witness, async ({ run }) => {
    const account = 'nested-' + witness;
    const middle = developer + '/nested-parent';
    const status = '<p role="status">Account panel open</p>';
    await run.context.route(middle, (route) => route.fulfill({ contentType: 'text/html', body:
      (witness === 'stale-success' ? '<p role="status">Login successful</p>' : status) +
      '<iframe title="Account login" src="' + callback + '/framed-login"></iframe>' }));
    await run.context.route(login + loginPath + '?mode=nested&delay=0', (route) => route.fulfill({ contentType: 'text/html',
      body: status + '<iframe title="Middle frame" src="' + middle + '"></iframe>' +
        '<iframe title="Sibling frame" src="' + developer + '/nested-sibling"></iframe>' }));
    await run.context.route(developer + '/nested-sibling', (route) => route.fulfill({
      contentType: 'text/html', body: status + '<iframe src="about:blank"></iframe>',
    }));
    let settings;
    if (witness === 'revoked-ancestor') {
      const extensionId = new URL(run.extension).hostname;
      settings = await run.context.newPage();
      await settings.goto('chrome://extensions/?id=' + extensionId);
      await settings.evaluate(async ({ extensionId, origins }) => {
        await chrome.developerPrivate.updateExtensionConfiguration({ extensionId, hostAccess: 'ON_SPECIFIC_SITES' });
        for (const origin of origins) await chrome.developerPrivate.addHostPermission(extensionId, origin + '/*');
      }, { extensionId, origins: [login, developer, callback, site] });
    }
    await run.load('nested');
    const parent = run.page.frameLocator('iframe[title="Middle frame"]');
    const child = parent.frameLocator('iframe[title="Account login"]');
    const sibling = run.page.frameLocator('iframe[title="Sibling frame"]');
    await child.locator('#username').fill(account);
    await child.locator('#password').fill('fixture-nested-login!');
    await child.locator('#password').press('Enter');
    await expect.poll(() => run.pending()).toMatchObject({ staged: true, input: false, source: { origin: callback } });
    await parent.locator('iframe[title="Account login"]').evaluate((frame) => frame.remove());
    await run.noPrompt();
    if (settings) {
      await settings.evaluate(async ({ extensionId, origin }) => {
        await chrome.developerPrivate.removeHostPermission(extensionId, origin + '/*');
      }, { extensionId: new URL(run.extension).hostname, origin: developer });
      await expect.poll(() => run.worker.evaluate((origin) => chrome.permissions.contains({ origins: [origin + '/*'] }), developer)).toBe(false);
      await run.page.bringToFront();
    }
    if (witness === 'sibling') await sibling.locator('iframe').evaluate((frame) => frame.remove());
    const reporter = witness === 'sibling' ? sibling : witness === 'parent' ? parent : run.page;
    if (!['removed-only', 'stale-success'].includes(witness)) {
      await reporter.getByRole('status').evaluate((node) => { node.textContent = 'Login successful'; });
    }
    if (witness === 'parent' || witness === 'top') {
      const prompt = await run.prompt(account);
      await expect(prompt.getByText(callback, { exact: true })).toBeVisible();
      expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
      await prompt.getByRole('button', { name: '保存登录信息' }).click();
      await expect(prompt.getByText('已加密保存')).toBeVisible();
      const item = (await run.ask({ type: 'items' })).items.find((entry) => entry.account === account);
      expect((await run.ask({ type: 'detail', itemId: item.id })).secret).toMatchObject({ url: callback, password: 'fixture-nested-login!' });
    } else {
      await run.noPrompt();
      expect(await run.calls()).toEqual({ open: 0, fallback: 0 });
      expect((await run.ask({ type: 'items' })).items.some((entry) => entry.account === account)).toBe(false);
    }
  });
}

dv('CONFORMANCE T-006 rejects browser reload and same-document back after a staged submission', async ({ run }) => {
  for (const navigation of ['reload', 'back']) {
    await run.load('native');
    await run.page.evaluate(() => document.forms[0].addEventListener('submit', (event) => event.preventDefault()));
    if (navigation === 'back') await run.page.evaluate(() => history.pushState({}, '', '#password'));
    await run.fill('browser-navigation-' + navigation, 'fixture-manual-navigation!');
    await run.submit();
    await expect.poll(async () => {
      const attempt = await run.pending();
      return !!attempt?.staged && !attempt.input;
    }).toBe(true);
    if (navigation === 'reload') await run.page.reload();
    else await run.page.goBack();
    await expect.poll(() => run.pending()).toBeUndefined();
    await run.noPrompt();
    await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
  }
});

dv('CONFORMANCE T-010 a new-login site preference suppresses new offers and still presents an exact update', async ({ run }) => {
  await run.load('native');
  await run.fill('set-site-preference', 'fixture-new-login-preference!');
  await run.submit();
  const first = await run.prompt('set-site-preference');
  await first.getByRole('button', { name: '此站点不再自动询问' }).click();
  await expect.poll(() => first.isClosed()).toBe(true);

  await run.load('native');
  await run.fill('suppressed-new-account', 'fixture-new-login-preference!');
  await run.submit();
  await expect.poll(async () => !!(await run.pending())?.hintId).toBe(true);
  await run.noPrompt();
  expect((await run.ask({ type: 'items' })).items.some((row) => row.account === 'suppressed-new-account')).toBe(false);

  const alice = (await run.ask({ type: 'items' })).items.find((row) => row.account === 'alice');
  const original = (await run.ask({ type: 'detail', itemId: alice.id })).secret.password;
  await run.load('native');
  await run.fill('alice', 'fixture-updated-with-site-preference!');
  await run.submit();
  const update = await run.prompt('更新密码');
  expect(await run.calls()).toEqual({ open: 0, fallback: 2 });
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe(original);
  await update.getByRole('button', { name: '更新密码' }).click();
  await expect(update.getByText('密码已更新')).toBeVisible();
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe('fixture-updated-with-site-preference!');
});

compact('CONFORMANCE T-010 retries rejected popup coordinates once and saves only after confirmation / Compact prompt T03', async ({ run }) => {
  await run.worker.evaluate(() => {
    globalThis.saveWindowError = 'Invalid value for bounds. Bounds must be at least 50% within visible screen space.';
  });
  const account = 'popup-placement-fixture';
  await run.load('native');
  const source = await moveSource(run, 100, 75, 900);
  await run.fill(account, 'fixture-popup-placement!');
  await run.submit();
  const popup = await run.prompt(account);
  expect(await run.worker.evaluate(() => globalThis.saveWindowRequests)).toEqual(['positioned', 'unpositioned']);
  expectPlacement(source, await run.worker.evaluate(() => globalThis.saveBounds));
  expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
  expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
  await popup.getByRole('button', { name: '保存登录信息' }).click();
  await expect(popup.getByText('已加密保存')).toBeVisible();
  const saved = (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.url).toBe(login);
});

dv('CONFORMANCE T-010 does not retry unrelated popup creation errors with different coordinates', async ({ run }) => {
  await run.worker.evaluate(() => { globalThis.saveWindowError = 'Fixture: could not create browser window'; });
  const account = 'popup-error-fixture';
  await run.load('native');
  await run.fill(account, 'fixture-create-error!');
  await run.submit();
  await expect.poll(() => run.worker.evaluate(() => globalThis.saveWindowRequests)).toEqual(['positioned']);
  await run.noPrompt();
  expect(await run.worker.evaluate(() => globalThis.saveWindowRequests)).toEqual(['positioned']);
  expect(await run.calls()).toEqual({ open: 0, fallback: 0 });
  expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
});

dv('CONFORMANCE T-010 scopes three ignored new-login prompts to that account', async ({ run }) => {
  test.setTimeout(50_000);
  const ignoredAccount = 'three-dismissals-fixture';
  async function loginWith(account, password) {
    await run.load('native');
    await run.fill(account, password);
    await run.submit();
  }
  for (let index = 0; index < 3; index++) {
    await loginWith(ignoredAccount, 'fixture-three-dismissals!');
    const popup = await run.prompt(ignoredAccount);
    await popup.getByRole('button', { name: '忽略' }).click();
    await expect.poll(() => popup.isClosed()).toBe(true);
  }
  await loginWith(ignoredAccount, 'fixture-three-dismissals!');
  await expect.poll(async () => !!(await run.pending())?.hintId).toBe(true);
  await run.noPrompt();
  expect(await run.calls()).toEqual({ open: 0, fallback: 3 });
  expect((await run.ask({ type: 'items' })).items.some((item) => item.account === ignoredAccount)).toBe(false);

  await loginWith('other-new-fixture', 'fixture-unrelated-new!');
  const other = await run.prompt('other-new-fixture');
  await other.getByRole('button', { name: '忽略' }).click();
  await expect.poll(() => other.isClosed()).toBe(true);
  await loginWith('alice', 'fixture-after-dismissals!');
  const update = await run.prompt('更新密码');
  expect(await run.calls()).toEqual({ open: 0, fallback: 5 });
  await update.getByRole('button', { name: '更新密码' }).click();
  await expect(update.getByText('密码已更新')).toBeVisible();
  const alice = (await run.ask({ type: 'items' })).items.find((item) => item.account === 'alice');
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe('fixture-after-dismissals!');
});

dv('CONFORMANCE T-006 an old commit queued during dismissal cannot discard a later native submission', async ({ run }) => {
  await run.load('native');
  await run.page.evaluate(() => document.forms[0].addEventListener('submit', (event) => event.preventDefault()));
  await run.fill('old-queued-fixture', 'fixture-old-queued!');
  await run.submit();
  await expect.poll(async () => (await run.pending())?.input).toBe(false);
  const old = await run.pending();
  await run.worker.evaluate((submissionId) => {
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    const gate = Promise.withResolvers();
    globalThis.releaseDismissal = () => gate.resolve();
    chrome.runtime.sendMessage = async (...args) => {
      const reply = await original(...args);
      const command = args[0]?.command;
      if (command?.type === 'pending-dismiss' && command.submissionId === submissionId) {
        globalThis.dismissalWaiting = true;
        await gate.promise;
      }
      return reply;
    };
  }, old.id);
  try {
    await run.page.goto(developer + '/leave-old-form');
    await expect.poll(() => run.worker.evaluate(() => globalThis.dismissalWaiting)).toBe(true);
    await run.page.goto(developer + '/intermediate');
    await run.load('native');
    await run.fill('later-native-fixture', 'fixture-later-native!');
    await run.submit();
    await expect(run.page.getByRole('heading', { name: 'Welcome to the test account' })).toBeVisible();
    await expect.poll(async () => {
      const current = await run.pending();
      return !!current?.staged && !current.input && current.id !== old.id;
    }).toBe(true);
  } finally {
    await run.worker.evaluate(() => globalThis.releaseDismissal());
  }
  const popup = await run.prompt('later-native-fixture');
  expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
  await popup.getByRole('button', { name: '忽略' }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  const items = (await run.ask({ type: 'items' })).items;
  expect(items.some((item) => ['old-queued-fixture', 'later-native-fixture'].includes(item.account))).toBe(false);
});

for (const outcome of ['success', 'failure', 'cancel']) {
  dv('CONFORMANCE T-008 native Chrome and Secret Box at verification and ' + outcome, async ({ run }) => {
    test.setTimeout(60_000);
    const account = 'challenge-' + outcome + '-fixture';
    const password = 'fixture-login-password!';
    const loginForm = '<main><form action="/verification" method="post">' +
      '<input id="username" name="username" autocomplete="username" required>' +
      '<input id="password" name="password" type="password" autocomplete="current-password" required>' +
      '<button>Continue</button></form></main>';
    const challenge = '<main><h1>Verify your identity</h1><form><label>Code<input name="code" autocomplete="one-time-code" required></label>' +
      '<button>Verify</button><button type="button" id="cancel">Cancel</button></form><p role="alert"></p></main>' +
      '<script>const form=document.forms[0];form.onsubmit=async event=>{event.preventDefault();' +
      'const reply=await fetch("/check-code",{method:"POST",body:form.elements.code.value});' +
      'if(reply.ok)document.querySelector("main").innerHTML="<h1>Signed in</h1>";' +
      'else document.querySelector("[role=alert]").textContent="Incorrect verification code";};' +
      'document.querySelector("#cancel").onclick=()=>{document.querySelector("main").innerHTML="<h1>Authentication cancelled</h1>";};</script>';
    async function fixture(route) {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== login) return route.abort();
      if (url.pathname === '/check-code') return route.fulfill({ status: request.postData() === '123456' ? 204 : 422 });
      if (url.pathname === loginPath) return route.fulfill({ contentType: 'text/html', body: loginForm });
      if (url.pathname === '/verification' && request.method() === 'POST') return route.fulfill({ contentType: 'text/html', body: challenge });
      return route.abort();
    }
    const native = await chromium.launchPersistentContext('', { headless: !inspectNativePrompts, channel: 'chromium',
      executablePath: process.env.SECRET_BOX_CHROMIUM_EXECUTABLE, locale: 'en-US',
      args: ['--screen-info={1280x900}', '--lang=en-US', '--force-renderer-accessibility'] });
    try {
      await native.route('https://**/*', fixture);
      await run.context.route(login + '/**', fixture);
      const internals = native.pages()[0];
      await internals.goto('chrome://password-manager-internals/');
      const reference = await native.newPage();
      await run.load('native');
      await reference.goto(run.page.url());
      const decisions = async () => (await internals.locator('body').innerText()).split('Show password prompt').length - 1;
      const baseline = await decisions();
      async function signIn(page) {
        await page.bringToFront();
        await page.locator('#username').fill(account);
        await page.locator('#password').fill(password);
        await page.getByRole('button', { name: 'Continue' }).click();
        await expect(page.getByRole('heading', { name: 'Verify your identity' })).toBeVisible();
      }
      async function resolveChallenge(page) {
        await page.bringToFront();
        if (outcome === 'cancel') {
          await page.getByRole('button', { name: 'Cancel' }).click();
          await expect(page.getByRole('heading', { name: 'Authentication cancelled' })).toBeVisible();
        } else {
          await page.getByLabel('Code').fill(outcome === 'success' ? '123456' : '000000');
          const [reply] = await Promise.all([
            page.waitForResponse((response) => response.url() === login + '/check-code' && response.request().method() === 'POST'),
            page.getByRole('button', { name: 'Verify', exact: true }).click(),
          ]);
          expect(reply.status()).toBe(outcome === 'success' ? 204 : 422);
          if (outcome === 'success') await expect(page.getByRole('heading', { name: 'Signed in' })).toBeVisible();
          else await expect(page.getByRole('alert')).toHaveText('Incorrect verification code');
        }
      }
      await signIn(reference);
      await expect.poll(decisions, { timeout: 10_000 }).toBe(baseline + 1);
      const nativeAtChallenge = await decisions() - baseline;
      const readPrompt = inspectNativePrompts && await nativePromptReader(native);
      if (readPrompt) await expect.poll(readPrompt).toEqual(['save']);
      await resolveChallenge(reference);
      const nativeVisibleAfterOutcome = readPrompt ? await readPrompt() : undefined;
      if (readPrompt) expect(nativeVisibleAfterOutcome).toEqual(['save']);
      await signIn(run.page);
      const popup = await run.prompt(account);
      const save = popup.getByRole('button', { name: '保存登录信息' });
      await expect(save).toBeVisible();
      const records = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
      const recordsAtChallenge = (await records()).length;
      expect(recordsAtChallenge).toBe(0);
      await resolveChallenge(run.page);
      if (outcome === 'success') await expect(save).toBeVisible();
      else {
        await expect.poll(() => popup.isClosed()).toBe(true);
        await run.noPrompt();
      }
      const visibleAfterOutcome = !popup.isClosed();
      const recordsAfterOutcome = (await records()).length;
      expect(recordsAfterOutcome).toBe(0);
      if (outcome === 'success') {
        await popup.bringToFront();
        await save.click();
        await expect(popup.getByText('已加密保存')).toBeVisible();
        const saved = await records();
        expect(saved).toHaveLength(1);
        const detail = await run.ask({ type: 'detail', itemId: saved[0].id });
        expect(detail.secret).toMatchObject({ url: login, password });
      }
      const nativeAfterOutcome = await decisions() - baseline;
      expect(nativeAfterOutcome).toBe(nativeAtChallenge);
      expect(await run.calls()).toEqual({ open: 0, fallback: 1 });
      await test.info().attach('verification-password-decisions', { contentType: 'application/json', body: JSON.stringify({
        outcome, browser: native.browser().version(), nativeAtChallenge, nativeAfterOutcome, nativeVisibleAfterOutcome,
        nativeVisibleAtChallenge: readPrompt ? ['save'] : undefined,
        extensionVisibleAtChallenge: true, extensionVisibleAfterOutcome: visibleAfterOutcome, recordsAtChallenge,
        recordsAfterOutcome, userConfirmed: outcome === 'success', finalRecords: (await records()).length,
      }) });
    } finally {
      await native.close();
    }
  });
}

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
const relatedSource = 'https://login.psl-fixture.test';
const relatedTarget = 'https://accounts.psl-fixture.test';
const matchingOrigins = [relatedSource, relatedTarget, 'https://profile.psl-fixture.test', 'https://different.psl-fixture.test',
  'https://profile.psl-fixture.test:444', 'https://second.github.io', 'https://two.alpha.ck', 'https://another.one.alpha.ck', 'https://two.www.ck',
  'https://entry.realm-rank.test', 'https://empty.realm-rank.test', 'https://unmarked.fixture-user.test'];
const master = 'fixture-master-password';
let extensionDirectory;

test.describe.configure({ mode: 'parallel' });

const fields = '<input id="user" name="username" autocomplete="username" required>' +
  '<input id="password" name="password" type="password" autocomplete="current-password" required>';
const authenticated = '<main><h1>Account home</h1><a href="/login">Sign out</a></main>';
const secretFixtures = { alice: 'fixture-A1!', bob: 'fixture-B2!' };
const scriptLoginFields = '<input id="email" name="email" autocomplete="off"><input type="password" hidden>' +
  '<input id="pwd" name="password" type="password" autocomplete="new-password">';

function loginHtml(style, outcome) {
  const next = outcome === 'fail'
    ? 'document.querySelector("#password").setAttribute("aria-invalid","true");' +
      'document.querySelector("#status").innerHTML = \'<span role="alert">Login failed</span>\''
    : outcome === 'replace' ? 'document.querySelector("form").outerHTML=' + JSON.stringify('<form>' + fields + '</form>')
    : outcome === 'restore' ? 'const form=document.querySelector("form");form.hidden=true;setTimeout(()=>form.hidden=false,150)'
    : outcome === 'unclear' ? 'document.querySelector("#status").textContent = "Working"'
      : 'document.querySelector("main").outerHTML = ' + JSON.stringify(authenticated);
  const extras = '<p id="status"></p><button type="button" id="other">Learn more</button>';
  if (style === 'user-step') return '<main><form action="/password-step">' +
    '<input id="user" autocomplete="username" required><button id="login">Next</button></form></main>';
  if (style === 'unmarked-user-step') return '<main id="user"><form method="post" action="/password-step">' +
    '<input id="identifier" name="entry"><input id="search" type="search"><input id="otp" autocomplete="one-time-code">' +
    '<button id="login">Next</button></form></main>';
  if (style === 'related-user-step') return '<main><form method="post" action="https://profile.psl-fixture.test/password-step' +
    (outcome === 'in-form' ? '-with-user' : '') + '"><input id="user" autocomplete="username">' +
    '<button id="login">Next</button></form></main>';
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
  if (style === 'script-login-parent') {
    const reloadResult = ['ticket-restore', 'cleanup-restore'].includes(outcome) ? 'restore' : outcome;
    const waitsForTicket = outcome?.startsWith('ticket-');
    const clearsFrame = outcome?.startsWith('cleanup-');
    return '<main id="user"><button id="unrelated-reload">Refresh settings</button>' +
      '<iframe width="450" height="350" src="' + loginOrigin +
      '/frame-script-login?outcome=' + outcome + '"></iframe></main><script>' +
      'const main = document.querySelector("main");' +
      'const result = sessionStorage.getItem(location.href);' +
      'if (result === "restore") main.insertAdjacentHTML("afterbegin","<h1>Login restored</h1>");' +
      'else if (result) main.innerHTML = "<h1>Account settings</h1>";' +
      'function reloadAfterLogin(){ sessionStorage.setItem(location.href,' + JSON.stringify(reloadResult) + '); location.reload(); }' +
      'function refreshSettings(){ setTimeout(() => { sessionStorage.setItem(location.href,"unrelated"); location.reload(); }, 100); }' +
      'document.querySelector("#unrelated-reload")?.addEventListener("click", refreshSettings);' +
      'document.addEventListener("keydown", (event) => { if (event.key === "r") refreshSettings(); });' +
      (waitsForTicket ? 'let sessionRequest; window.startSession = () => sessionRequest ??= fetch(' +
        JSON.stringify(outcome === 'ticket-redirect' ? loginOrigin + '/fixture-session-redirect' : '/fixture-session') +
        ', { method: "POST" });' : '') +
      'addEventListener("message", (event) => { if (event.origin !== ' + JSON.stringify(loginOrigin) +
        '|| event.data !== "fixture-login-success") return;' +
        (outcome === 'frame-only' ? 'main.innerHTML = "<p>Login closed</p>";' :
          waitsForTicket ? 'void window.startSession().then(() => window.earlierSession).then(reloadAfterLogin, reloadAfterLogin);' :
          clearsFrame ? 'setTimeout(() => { document.querySelector("iframe").src = "about:blank"; }, 120);' +
            (outcome === 'cleanup-only' ? '' : 'reloadAfterLogin();') :
            'reloadAfterLogin();') +
      '});</script>';
  }
  if (style === 'manual-parent') return '<main><input id="user"><iframe src="' + otherOrigin +
    '/fixture-login?style=manual" title="manual target" width="450" height="220"></iframe></main>';
  if (style === 'username-context' || style === 'stored-username' || style === 'stored-autofocus') {
    const account = style === 'username-context' ? '<label>Username <input id="user" name="login_name"></label>'
      : '<input id="user" name="entry_a" value="alice"' + (style === 'stored-autofocus' ? ' autofocus' : '') + '>';
    return '<form method="post" action="/done">' + account +
      '<input id="unrelated" name="department" value="west"><input id="password" type="password" autocomplete="current-password">' +
      '<button id="login">Log in</button></form>';
  }
  if (style === 'webauthn-current') return '<main><form method="post" action="/done">' + fields +
    '<input id="fresh" type="password" autocomplete="new-password webauthn"><button id="login">Log in</button></form></main>';
  if (style === 'prefilled') return '<form method="post" action="/done">' +
    fields.replace('id="user"', 'id="user" value="' + (outcome === 'unknown' ? 'unknown-user' : 'alice') + '"') +
    '<button id="login">Log in</button></form>';
  if (style === 'password-only') return '<main id="user"><form method="post" action="/done">' +
    '<input id="password" type="password" autocomplete="current-password" required><button id="login">Log in</button></form></main>';
  if (style === 'generated') return '<main><form method="post" action="' +
    (outcome === 'fail' ? '/login-retry' : outcome === 'spa' ? '/api-login' : '/done') + '">' +
    '<input id="user" name="username" autocomplete="username">' +
    '<input id="fresh" type="password" autocomplete="new-password" maxlength="12" required>' +
    '<input id="confirm" type="password" autocomplete="new-password" maxlength="12" required>' +
    (outcome === 'spa' ? '<button id="login" type="button" onclick="fetch(\'/api-login\').then(() => this.closest(\'main\').remove())">Continue</button>'
      : '<button id="login">Continue</button>') + '</form></main>';
  const successRequest = outcome == null ? 'await fetch("/api-login");' : '';
  const script = '<script>async function login(){' + successRequest + next + '}</script>';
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
        if (![loginOrigin, otherOrigin, appOrigin, ...matchingOrigins].includes(url.origin)) return route.abort();
        if (route.request().resourceType() === 'fetch' || route.request().resourceType() === 'xhr') {
          return route.fulfill({ status: url.pathname === '/api-fail' ? 400 : 200, body: '' });
        }
        const body = url.pathname === '/done' ? authenticated : url.pathname === '/outside' ? '<h1>Other page</h1>'
          : url.searchParams.get('style') === 'manual' ? '<input id="user"><input id="other"><input id="custom-password" type="password" autocomplete="one-time-code">'
          : url.pathname === '/password-step' ? '<main><form method="post" action="/done">' +
              '<input id="password" type="password" autocomplete="current-password" required><button id="login">Sign in</button></form></main>'
          : url.pathname === '/password-step-with-user' ? '<main><form method="post" action="/done">' +
              '<input id="inside" name="entry_a" value="inside-account">' +
              '<input id="password" type="password" autocomplete="current-password" required><button id="login">Sign in</button></form></main>'
          : url.pathname === '/frame-login' ? loginHtml('native')
          : url.pathname === '/frame-script-login' ? '<form id="login-form">' + scriptLoginFields +
              '<a id="dologin" href="javascript:void(0)">登&nbsp;&nbsp;录</a></form><script>' +
              'function login(){if(!["manual","unrelated","shortcut"].includes(' + JSON.stringify(url.searchParams.get('outcome')) + '))' +
              'parent.postMessage("fixture-login-success", ' + JSON.stringify(otherOrigin) + ')}' +
              'document.querySelector("#dologin").addEventListener("click",login);' +
              'document.querySelector("#pwd").addEventListener("keydown", (event) =>' +
              '{ if (event.key === "Enter") { event.preventDefault(); login() } });</script>'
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
          if (key === 'fragment') url.hash = value;
          else if (key !== 'origin') url.searchParams.set(key, value);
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
      await use({ context, control, page, ask, frame, hints, saveFrames, waitForHint, load, fill, unlock, tracked, worker });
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
  await run.page.locator('#user').press('ArrowDown');
  const list = await run.waitForHint(accountsTitle, name);
  await list.getByRole('button', { name: new RegExp(name, 'u') }).click();
}

browserTest('PARITY-032 prefers exact candidates and copies a successful PSL match without prompting', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native', origin: relatedTarget });
  await run.page.locator('#password').press('ArrowDown');
  let hint = await run.waitForHint(accountsTitle, 'related-user');
  await expect(hint.locator('.hint-accounts strong')).toHaveText(['exact-user', 'related-user']);
  await expect(hint.getByRole('button', { name: /related-user/ })).toContainText(new URL(relatedSource).host);
  await run.control.reload();
  const recommended = run.control.getByRole('region', { name: '当前站点的建议账号' });
  await expect(recommended.locator('strong')).toHaveText(['Exact site account', 'Related site account']);
  await expect(run.control.getByRole('region', { name: '其他密码' })).toContainText('Alice personal');

  const target = 'https://profile.psl-fixture.test';
  await run.load({ style: 'native', origin: target });
  await run.page.locator('#password').press('ArrowDown');
  hint = await run.waitForHint(accountsTitle, 'related-user');
  await expect(run.page.locator('#password')).toHaveValue('');
  await hint.getByRole('button', { name: /related-user/ }).click();
  await expect(run.page.locator('#user')).toHaveValue('related-user');
  await expect(run.page.locator('#password')).toHaveValue('fixture-R1!');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(target + '/done');
  await expect.poll(async () => (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'related-user')).toHaveLength(2);
  const { items } = await run.ask({ type: 'items' });
  const records = await Promise.all(items.filter(({ account }) => account === 'related-user')
    .map(({ id }) => run.ask({ type: 'detail', itemId: id })));
  expect(records.map(({ secret }) => secret.url).sort()).toEqual([relatedSource, target]);
  expect(records.every(({ secret }) => secret.password === 'fixture-R1!')).toBe(true);
  await noSave(run);
});

browserTest('PARITY-033 isolates registered domains and preserves a weak match when the submitted password differs', async ({ run }) => {
  await run.unlock();
  for (const [origin, account] of [['https://another.one.alpha.ck', 'wildcard-user'], ['https://two.www.ck', 'exception-user']]) {
    await run.load({ style: 'native', origin });
    await run.page.locator('#password').press('ArrowDown');
    await run.waitForHint(accountsTitle, account);
  }
  for (const origin of ['https://profile.psl-fixture.test:444', 'https://second.github.io', 'https://two.alpha.ck']) {
    await run.load({ style: 'native', origin });
    await run.page.locator('#user').press('ArrowDown');
    await expectHintCount(run, accountsTitle, 0);
  }
  const target = 'https://different.psl-fixture.test';
  await run.load({ style: 'native', origin: target });
  await run.fill('related-user', 'different-from-weak-match');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'related-user');
  await expect(save.getByRole('button', { name: '保存登录信息' })).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const related = items.filter(({ account }) => account === 'related-user');
  expect(related).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: related[0].id })).secret.password).toBe('fixture-R1!');
});

browserTest('PARITY-034 confirms cross-site toolbar fill and binds it to the selected editable field', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'manual', origin: otherOrigin });
  const user = run.page.locator('#user');
  const other = run.page.locator('#other');
  const password = run.page.locator('#custom-password');
  await user.click();
  await run.control.reload();
  await run.control.getByRole('button', { name: /Alice personal/ }).click();
  await run.control.getByRole('button', { name: '填入选中的账号字段' }).click();
  const confirmation = run.control.getByRole('group', { name: '跨站填充确认' });
  await expect(confirmation).toContainText(loginOrigin);
  await expect(confirmation).toContainText(otherOrigin);
  await expect(user).toHaveValue('');
  await other.click();
  await confirmation.getByRole('button', { name: '确认填充' }).click();
  await expect(run.control.getByText('原登录页面或表单已变化，请重新操作')).toBeVisible();
  await expect(user).toHaveValue('');
  await expect(other).toHaveValue('');
  await expect(password).toHaveValue('');

  await confirmation.getByRole('button', { name: '取消' }).click();
  await password.click();
  await run.control.getByRole('button', { name: '填入选中的密码字段' }).click();
  await expect(confirmation).toContainText('的密码填入');
  await expect(password).toHaveValue('');
  await confirmation.getByRole('button', { name: '确认填充' }).click();
  await expect(password).toHaveValue(secretFixtures.alice);
  await expect(user).toHaveValue('');
  await expect(other).toHaveValue('');
});

browserTest('PARITY-035 uses HTML context and known usernames to resolve ambiguous fields', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'username-context' });
  await run.page.locator('#user').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'alice');
  await run.load({ style: 'stored-username' });
  await run.page.locator('#user').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'alice');
  await run.page.locator('#password').fill('updated-fixture-A1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'alice');
  await expect(save.getByRole('button', { name: '更新密码' })).toBeVisible();
});

browserTest('PARITY-036 confirms toolbar fill against the focused subframe origin', async ({ run }) => {
  await run.unlock();
  await run.load({ origin: relatedTarget, style: 'manual-parent' });
  const child = run.page.frameLocator('iframe[title="manual target"]');
  const password = child.locator('#custom-password');
  await password.click();
  const captured = await run.ask({ type: 'state', captureTarget: true });
  expect(captured.toolbarTarget).toMatchObject({ origin: otherOrigin, topOrigin: relatedTarget });
  await run.control.reload();
  await run.control.getByRole('button', { name: /Alice personal/ }).click();
  await run.control.getByRole('button', { name: '填入选中的密码字段' }).click();
  const confirmation = run.control.getByRole('group', { name: '跨站填充确认' });
  await expect(confirmation).toContainText(otherOrigin);
  await expect(confirmation).not.toContainText(relatedTarget);
  await expect(password).toHaveValue('');
  await confirmation.getByRole('button', { name: '确认填充' }).click();
  await expect(password).toHaveValue(secretFixtures.alice);
  await expect(run.page.locator('#user')).toHaveValue('');
});

browserTest('PARITY-037 does not use unmarked, search, or OTP inputs as a saved username', async ({ run }) => {
  await run.unlock();
  const origin = 'https://unmarked.fixture-user.test';
  await run.load({ style: 'unmarked-user-step', origin });
  await run.page.locator('#identifier').fill('unmarked-account');
  await run.page.locator('#search').fill('ignore-search');
  await run.page.locator('#otp').fill('681299');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(/\/password-step$/u);
  await run.page.locator('#password').fill('fixture-unmarked-password');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '保存登录信息');
  await expect(save.locator('main')).not.toContainText(/unmarked-account|ignore-search|681299/u);
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const item = items.find(({ name, account }) => name === new URL(origin).host && account === '');
  expect((await run.ask({ type: 'detail', itemId: item.id })).secret.password).toBe('fixture-unmarked-password');
});

browserTest('PARITY-038 ranks the same PSL account for both filling and saving', async ({ run }) => {
  await run.unlock();
  const { binding } = await run.ask({ type: 'state' });
  const { items } = await run.ask({ type: 'items' });
  const preferred = items.find(({ name }) => name === 'Preferred ranked match');
  await run.worker.evaluate(({ bindingId, id }) =>
    chrome.storage.local.set({ ['account-used:' + bindingId + ':' + id]: Date.now() }), { bindingId: binding.bindingId, id: preferred.id });
  const origin = 'https://entry.realm-rank.test';
  await run.load({ style: 'native', origin });
  await run.fill('ranked-user', 'fixture-Lower1!');
  await run.page.locator('#login').click();
  await (await run.waitForHint(saveTitle, 'ranked-user')).getByRole('button', { name: '忽略' }).click();
  await run.load({ style: 'native', origin });
  await run.page.locator('#user').press('ArrowDown');
  const hint = await run.waitForHint(accountsTitle, 'ranked-user');
  const ranked = hint.getByRole('button', { name: /ranked-user/u });
  await expect(ranked).toHaveCount(1);
  await expect(ranked).toContainText('preferred.realm-rank.test');
  await ranked.click();
  await expect(run.page.locator('#password')).toHaveValue('fixture-Preferred2!');
  await run.page.locator('#login').click();
  await expect.poll(async () => (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'ranked-user')).toHaveLength(3);
  await noSave(run);
});

browserTest('PARITY-039 preserves an in-form username and uses a marked PSL username only when missing', async ({ run }) => {
  await run.unlock();
  for (const outcome of ['missing', 'in-form']) {
    await run.load({ style: 'related-user-step', origin: relatedTarget, outcome });
    await run.page.locator('#user').fill('prior-account');
    await run.page.locator('#login').click();
    await expect(run.page).toHaveURL(new RegExp('profile\\.psl-fixture\\.test/password-step' + (outcome === 'in-form' ? '-with-user' : '') + '$', 'u'));
    const password = run.page.locator('#password');
    await expect.poll(async () => {
      const login = await run.tracked();
      if (login?.source.origin === 'https://profile.psl-fixture.test' && login.input && login.staged) return true;
      await password.clear();
      await password.fill('fixture-cross-step-password');
      return false;
    }).toBe(true);
    await run.page.locator('#login').click();
    const save = await run.waitForHint(saveTitle, outcome === 'in-form' ? 'inside-account' : 'prior-account');
    if (outcome === 'in-form') await expect(save.locator('main')).not.toContainText('prior-account');
    await save.getByRole('button', { name: '忽略' }).click();
  }
});

browserTest('PARITY-040 rejects a changed record after cross-origin confirmation is displayed', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'manual', origin: otherOrigin });
  const field = run.page.locator('#custom-password');
  await field.click();
  await run.control.reload();
  await run.control.getByRole('button', { name: /Toolbar rotating record/ }).click();
  await run.control.getByRole('button', { name: '填入选中的密码字段' }).click();
  await run.control.getByRole('button', { name: '确认填充' }).click();
  await expect(run.control.getByText(/条目已变化/u)).toBeVisible();
  await expect(field).toHaveValue('');
});

browserTest('PARITY-041 retries autofocus after loading known usernames and keeps the current WebAuthn password role', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'stored-autofocus' });
  await run.waitForHint(accountsTitle, 'alice');
  await run.load({ style: 'stored-username' });
  await run.page.locator('#user').evaluate((input) => {
    input.autofocus = true;
    input.focus();
  });
  await run.waitForHint(accountsTitle, 'alice');
  await run.load({ style: 'webauthn-current' });
  await run.page.locator('#password').click();
  await expect(run.page.locator('#password')).not.toHaveValue('');
  await expect(run.page.locator('#fresh')).toHaveValue('');
});

browserTest('PARITY-042 keeps a prefilled username and only autofills its exact matching password', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'prefilled' });
  await run.page.locator('#password').click();
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await expect(run.page.locator('#user')).toHaveValue('alice');
  await run.load({ style: 'prefilled', outcome: 'unknown' });
  await run.page.locator('#password').click();
  await run.waitForHint(accountsTitle, 'alice');
  await expect(run.page.locator('#password')).toHaveValue('');
  await expect(run.page.locator('#user')).toHaveValue('unknown-user');
});

browserTest('PARITY-043 generates a password draft and commits only a successful new login', async ({ run }) => {
  await run.unlock();
  for (const [account, outcome] of [['generated-failure', 'fail'], ['generated-success', 'success'],
    ['generated-spa', 'spa'], ['generated-script', 'script'], ['alice', 'update']]) {
    await run.load({ style: 'generated', outcome });
    await run.page.locator('#user').fill(account);
    await run.page.locator('#fresh').click();
    const offer = await run.waitForHint(accountsTitle, '生成密码，成功后保存');
    await offer.getByRole('button', { name: '生成密码，成功后保存' }).click();
    await expect(run.page.locator('#fresh')).toHaveValue(/^.{12}$/u);
    const password = await run.page.locator('#fresh').inputValue();
    await expect(run.page.locator('#confirm')).toHaveValue(password);
    const records = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(await records()).toHaveLength(outcome === 'update' ? 1 : 0);
    if (outcome === 'script') await run.page.locator('#fresh').evaluate((field) => { field.value = 'script-value'; });
    await run.page.locator('#login').click();
    if (outcome === 'update') {
      const save = await run.waitForHint(saveTitle, '更新密码');
      expect((await run.ask({ type: 'detail', itemId: (await records())[0].id })).secret.password).toBe(secretFixtures.alice);
      await save.getByRole('button', { name: '保留原密码' }).click();
    } else if (outcome === 'success' || outcome === 'spa') {
      await expect.poll(records).toHaveLength(1);
      expect((await run.ask({ type: 'detail', itemId: (await records())[0].id })).secret.password).toBe(password);
      await noSave(run);
    } else if (outcome === 'script') {
      const save = await run.waitForHint(saveTitle, '保存登录信息');
      expect(await records()).toHaveLength(0);
      await save.getByRole('button', { name: '忽略' }).click();
    } else {
      await expect(run.page).toHaveURL(/login-retry$/u);
      await noSave(run);
      expect(await records()).toHaveLength(0);
    }
  }
});

browserTest('PARITY-044 prioritizes a known password over an unrelated exact empty username', async ({ run }) => {
  await run.unlock();
  const origin = 'https://empty.realm-rank.test';
  await run.load({ origin, style: 'password-only' });
  await run.page.locator('#password').fill('fixture-Lower1!');
  await run.page.locator('#login').click();
  await expect.poll(async () => (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'ranked-user')).toHaveLength(3);
  const { items } = await run.ask({ type: 'items' });
  const exactEmpty = items.find(({ name }) => name === 'Empty username fixture');
  const copy = items.find(({ name, account }) => name === new URL(origin).host && account === 'ranked-user');
  expect((await run.ask({ type: 'detail', itemId: exactEmpty.id })).secret.password).toBe('fixture-ExactEmpty1!');
  expect((await run.ask({ type: 'detail', itemId: copy.id })).secret.password).toBe('fixture-Lower1!');
  await noSave(run);
});

browserTest('PARITY-045 links a trusted script login in a child frame to the parent reload', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  for (const outcome of ['click', 'enter', 'manual', 'synthetic', 'draft', 'unrelated', 'shortcut', 'restore', 'frame-only']) {
    await test.step(outcome, async () => {
      await run.load({ origin: otherOrigin, style: 'script-login-parent', outcome });
      const child = run.page.frameLocator('iframe');
      const username = 'script-reload-' + outcome;
      await child.locator('#email').fill(username);
      await child.locator('#pwd').fill('fixture-script-reload');
      await expect.poll(async () => {
        const state = await run.ask({ type: 'state' });
        if (!state.pendingSite) {
          await child.locator('#pwd').clear();
          await child.locator('#pwd').fill('fixture-script-reload');
        }
        return state.pendingSite;
      }).toBe(loginOrigin);
      if (outcome === 'draft') {
        await run.page.evaluate(() => { sessionStorage.setItem(location.href, 'draft'); location.reload(); });
      } else if (outcome === 'synthetic') {
        await child.locator('#dologin').evaluate((link) => link.click());
      } else if (outcome === 'enter') {
        await child.locator('#pwd').press('Enter');
      } else {
        await child.locator('#dologin').click();
        if (outcome === 'manual') await run.page.reload();
        if (outcome === 'unrelated') await run.page.locator('#unrelated-reload').click();
        if (outcome === 'shortcut') await run.page.locator('#unrelated-reload').press('r');
      }
      if (outcome === 'click' || outcome === 'enter') {
        await expect(run.page.getByRole('heading', { name: 'Account settings' })).toBeVisible();
        const hint = await run.waitForHint(saveTitle, username);
        await expect(hint.getByText(loginOrigin, { exact: true })).toBeVisible();
        await hint.getByRole('button', { name: '保存登录信息' }).click();
        await expect(hint.getByText('已加密保存')).toBeVisible();
        const { items } = await run.ask({ type: 'items' });
        const item = items.find(({ account }) => account === username);
        const { secret } = await run.ask({ type: 'detail', itemId: item.id });
        expect(secret).toMatchObject({ url: loginOrigin, password: 'fixture-script-reload' });
      } else {
        const result = run.page.locator(outcome === 'frame-only' ? '#user p' : outcome === 'manual' ? 'iframe' : 'h1');
        await expect(result).toBeVisible();
        if (outcome === 'restore') await expect(child.locator('#email')).toBeVisible();
        await noSave(run);
      }
    });
  }
});

browserTest('PARITY-046 corroborates a delayed parent reload with a request started after the child login', async ({ run }) => {
  test.setTimeout(100_000);
  await run.unlock();
  for (const outcome of ['ticket-redirect', 'ticket-competing', 'ticket-success', 'ticket-failed', 'ticket-prior', 'ticket-restore']) {
    await test.step(outcome, async () => {
      const requestUrl = otherOrigin + '/fixture-session';
      const earlierUrl = otherOrigin + '/fixture-earlier-session';
      const redirectUrl = loginOrigin + '/fixture-session-redirect';
      const response = Promise.withResolvers();
      const earlier = Promise.withResolvers();
      const redirectedResponse = Promise.withResolvers();
      let redirectSession;
      const holdResponse = async (route) => {
        await response.promise;
        await route.fulfill({ status: outcome === 'ticket-failed' ? 403 : 200 });
      };
      const holdEarlier = async (route) => {
        await earlier.promise;
        await route.fulfill({ status: 200 });
      };
      const holdRedirect = async (route) => {
        await earlier.promise;
        await route.fulfill({ status: 307, headers: { 'access-control-allow-origin': '*', location: requestUrl } });
      };
      await run.context.route(requestUrl, holdResponse);
      if (outcome === 'ticket-competing') await run.context.route(earlierUrl, holdEarlier);
      if (outcome === 'ticket-redirect') await run.context.route(redirectUrl, holdRedirect);
      try {
        await run.load({ origin: otherOrigin, style: 'script-login-parent', outcome });
        if (outcome === 'ticket-redirect') {
          // Playwright continues redirected requests outside its route handlers.
          redirectSession = await run.context.newCDPSession(run.page);
          redirectSession.on('Fetch.requestPaused', (event) => {
            void redirectSession.send('Fetch.fulfillRequest', {
              requestId: event.requestId, responseCode: 200, body: '',
              responseHeaders: [{ name: 'access-control-allow-origin', value: '*' }],
            }).then(() => redirectedResponse.resolve(event.request.method), redirectedResponse.reject);
          });
          await redirectSession.send('Fetch.enable', { patterns: [{ urlPattern: requestUrl }] });
        }
        const child = run.page.frameLocator('iframe');
        await child.locator('#email').fill(outcome);
        await child.locator('#pwd').fill('fixture-script-reload');
        if (outcome === 'ticket-prior' || outcome === 'ticket-redirect') {
          await Promise.all([
            run.page.waitForRequest(outcome === 'ticket-redirect' ? redirectUrl : requestUrl),
            run.page.evaluate((redirected) => {
              if (redirected) window.earlierSession = new Promise((finish) => { window.finishSession = finish; });
              void window.startSession();
            }, outcome === 'ticket-redirect'),
          ]);
        } else if (outcome === 'ticket-competing') {
          await Promise.all([
            run.page.waitForRequest(earlierUrl),
            run.page.evaluate(() => { window.earlierSession = fetch('/fixture-earlier-session', { method: 'POST' }); }),
          ]);
        }
        await child.locator('#dologin').click();
        await expect.poll(() => run.tracked()).toMatchObject({ scriptSubmit: true, staged: true });
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10_250));
        response.resolve();
        if (outcome === 'ticket-competing') {
          await run.page.evaluate(async () => { await (await window.startSession()).text(); });
          earlier.resolve();
        } else if (outcome === 'ticket-redirect') {
          earlier.resolve();
          const [method, redirected] = await Promise.all([
            redirectedResponse.promise,
            run.page.evaluate(async () => {
              const completed = await window.startSession();
              await completed.text();
              return { status: completed.status, redirected: completed.redirected };
            }),
          ]);
          expect(method).toBe('POST');
          expect(redirected).toEqual({ status: 200, redirected: true });
          await run.page.evaluate(() => { window.finishSession(); });
        }
        const heading = outcome === 'ticket-restore' ? 'Login restored' : 'Account settings';
        await expect(run.page.getByRole('heading', { name: heading })).toBeVisible();
        if (outcome === 'ticket-success' || outcome === 'ticket-competing') {
          const hint = await run.waitForHint(saveTitle, outcome);
          await expect(hint.getByText(loginOrigin, { exact: true })).toBeVisible();
          await expectHintCount(run, saveTitle, 1);
        } else {
          if (outcome === 'ticket-restore') await expect(child.locator('#email')).toBeVisible();
          await noSave(run);
        }
      } finally {
        response.resolve();
        earlier.resolve();
        await redirectSession?.detach();
        await run.context.unroute(requestUrl, holdResponse);
        await run.context.unroute(earlierUrl, holdEarlier);
        await run.context.unroute(redirectUrl, holdRedirect);
      }
    });
  }
});

browserTest('PARITY-047 links a parent reload to its completed same-origin server redirect', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  for (const outcome of ['redirect-success', 'redirect-cross-origin', 'redirect-http-error', 'redirect-restore', 'redirect-draft']) {
    await test.step(outcome, async () => {
      await run.load({ origin: otherOrigin, style: 'script-login-parent', outcome, fragment: 'account' });
      await run.worker.evaluate(() => secretBoxLoginTrace.start());
      const child = run.page.frameLocator('iframe');
      await child.locator('#email').fill(outcome);
      await child.locator('#pwd').fill('fixture-redirect-password');
      await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });

      const source = new URL(run.page.url());
      const landing = new URL(source);
      landing.searchParams.set('session-ready', '1');
      const bounceUrl = 'https://redirect.example.test/bounce';
      const location = outcome === 'redirect-cross-origin' ? bounceUrl : landing.href;
      const sourceRequest = (url) => url.origin === source.origin && url.pathname === source.pathname && url.search === source.search;
      const respondWithRedirect = (route) => route.fulfill({ status: 302, headers: { location } });
      await run.context.route(sourceRequest, respondWithRedirect);
      const cdp = await run.context.newCDPSession(run.page);
      const restore = outcome === 'redirect-restore';
      const body = '<h1>Redirected account settings</h1>' + (restore
        ? '<iframe src="' + loginOrigin + '/frame-script-login?outcome=redirect-restore"></iframe>' : '');
      cdp.on('Fetch.requestPaused', (event) => {
        const bounce = new URL(event.request.url).origin === new URL(bounceUrl).origin;
        const responseCode = bounce ? 302 : outcome === 'redirect-http-error' ? 403 : 200;
        const responseHeaders = bounce ? [{ name: 'Location', value: landing.href }]
          : [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }];
        // Playwright continues the redirected request outside its route handlers.
        void cdp.send('Fetch.fulfillRequest', {
          requestId: event.requestId, responseCode, responseHeaders, body: bounce ? '' : Buffer.from(body).toString('base64'),
        }).catch(() => {});
      });
      try {
        await cdp.send('Fetch.enable', { patterns: [
          { urlPattern: landing.href.split('#')[0] + '*' }, { urlPattern: bounceUrl + '*' },
        ] });
        if (outcome === 'redirect-draft') await run.page.evaluate(() => location.reload());
        else await child.locator('#dologin').click();
        await expect(run.page).toHaveURL(landing.href);
        await expect(run.page.getByRole('heading', { name: 'Redirected account settings' })).toBeVisible();
        if (outcome === 'redirect-success') {
          await expect.poll(() => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code)))
            .toContain('renderer-reload');
          const hint = await run.waitForHint(saveTitle, outcome);
          await expect(hint.getByText(loginOrigin, { exact: true })).toBeVisible();
          await expectHintCount(run, saveTitle, 1);
        } else {
          if (restore) await expect(child.locator('#email')).toBeVisible();
          await noSave(run);
        }
      } finally {
        await cdp.detach();
        await run.context.unroute(sourceRequest, respondWithRedirect);
      }
    });
  }
});

browserTest('PARITY-048 lets a started parent reload decide the result after login-frame cleanup', async ({ run }) => {
  await run.unlock();
  for (const outcome of ['cleanup-reload', 'cleanup-only', 'cleanup-aborted', 'cleanup-restore']) {
    await test.step(outcome, async () => {
      await run.load({ origin: otherOrigin, style: 'script-login-parent', outcome });
      await run.worker.evaluate(() => secretBoxLoginTrace.start());
      const child = run.page.frameLocator('iframe');
      await child.locator('#email').fill(outcome);
      await child.locator('#pwd').fill('fixture-cleanup-password');
      await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
      const url = run.page.url();
      const released = Promise.withResolvers();
      const holdReload = async (route) => {
        await released.promise;
        if (outcome === 'cleanup-aborted') await route.abort('aborted');
        else await route.fallback();
      };
      await run.context.route(url, holdReload);
      const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code));
      try {
        const button = await child.locator('#dologin').boundingBox();
        expect(button).not.toBeNull();
        await run.page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
        if (outcome === 'cleanup-only') {
          await expect.poll(trace).toContain('navigation-association-rejected');
          expect(await trace()).not.toContain('navigation-source-cleanup-deferred');
          await noSave(run);
          return;
        }
        await expect.poll(trace).toContain('navigation-source-cleanup-deferred');
        expect(await run.tracked()).toMatchObject({ scriptSubmit: true, staged: true });
        await noSave(run);
        released.resolve();
        if (outcome === 'cleanup-aborted') {
          await expect.poll(() => run.tracked()).toBeFalsy();
          await noSave(run);
        } else if (outcome === 'cleanup-restore') {
          await expect(run.page.getByRole('heading', { name: 'Login restored' })).toBeVisible();
          await expect(child.locator('#email')).toBeVisible();
          await expect.poll(trace).toContain('result-failed');
          await noSave(run);
        } else {
          await expect(run.page.getByRole('heading', { name: 'Account settings' })).toBeVisible();
          const hint = await run.waitForHint(saveTitle, outcome);
          await expect(hint.getByText(loginOrigin, { exact: true })).toBeVisible();
          await expectHintCount(run, saveTitle, 1);
        }
      } finally {
        released.resolve();
        await run.context.unroute(url, holdReload);
      }
    });
  }
});

browserTest('PARITY-049 recovers an authorized monitor when the first document inspection is unavailable', async ({ run }) => {
  await run.unlock();
  await run.page.bringToFront();
  const protectedUrl = appOrigin + '/monitor-fixture-start';
  await run.page.goto(protectedUrl);
  const tabId = await run.worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].id, protectedUrl);
  await run.worker.evaluate((targetTab) => {
    const execute = chrome.scripting.executeScript;
    globalThis.fixtureDocumentInspections = 0;
    const retry = Promise.withResolvers();
    globalThis.fixtureReleaseInspection = retry.resolve;
    chrome.scripting.executeScript = (details, ...args) => {
      if (details.target.tabId === targetTab && details.target.frameIds?.[0] === 0 &&
          details.func && details.injectImmediately) {
        globalThis.fixtureDocumentInspections++;
        if (globalThis.fixtureDocumentInspections === 1) {
          return Promise.reject(new Error('Fixture document is unavailable at first inspection'));
        }
        if (globalThis.fixtureDocumentInspections === 2) {
          return retry.promise.then(() => execute.call(chrome.scripting, details, ...args));
        }
      }
      return execute.call(chrome.scripting, details, ...args);
    };
  }, tabId);
  const loginUrl = huaweiLogin + '?style=native';
  await run.page.goto(loginUrl);
  // The normal document-start flow retries without a toolbar or trace request.
  try {
    await expect.poll(() => run.worker.evaluate(() => fixtureDocumentInspections)).toBe(2);
    await run.worker.evaluate(async (id) => {
      await Promise.all([chrome.tabs.sendMessage(id, { type: 'site-monitor' }),
        chrome.tabs.sendMessage(id, { type: 'site-monitor' })]);
    }, tabId);
    await new Promise((wait) => setTimeout(wait, 150));
    expect(await run.worker.evaluate(() => fixtureDocumentInspections)).toBe(2);
  } finally {
    await run.worker.evaluate(() => fixtureReleaseInspection());
  }
  await run.fill('recovered-monitor', 'fixture-monitor-password');
  await expect.poll(async () => {
    const pending = await run.tracked();
    if (!pending) {
      await run.page.locator('#password').clear();
      await run.page.locator('#password').fill('fixture-monitor-password');
    }
    return pending;
  }).toMatchObject({ input: true, staged: true });
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/done');
  const hint = await run.waitForHint(saveTitle, 'recovered-monitor');
  await hint.getByRole('button', { name: '忽略' }).click();

  for (const [reason, deniedOrigin] of [
    ['page-monitor-node-permission-missing', appOrigin],
    ['page-monitor-ancestor-permission-missing', otherOrigin],
    ['page-monitor-binding-required', undefined],
  ]) {
    await test.step(reason, async () => {
      if (deniedOrigin) {
        await run.worker.evaluate((origin) => {
          const contains = chrome.permissions.contains;
          globalThis.fixtureRestorePermissions = () => { chrome.permissions.contains = contains; };
          chrome.permissions.contains = (permissions, ...args) => permissions.origins?.includes(origin + '/*')
            ? Promise.resolve(false) : contains.call(chrome.permissions, permissions, ...args);
        }, deniedOrigin);
      } else {
        await run.ask({ type: 'unbind' });
      }
      try {
        await run.page.bringToFront();
        const inFrame = deniedOrigin === otherOrigin;
        const url = inFrame ? otherOrigin + '/fixture-login?style=script-login-parent&outcome=permission-denied' : loginUrl;
        await run.page.goto(url);
        await run.worker.evaluate(() => secretBoxLoginTrace.start());
        const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code));
        await expect.poll(trace).toContain(reason);
        if (inFrame) {
          const child = run.page.frameLocator('iframe');
          await child.locator('#email').fill('unavailable-monitor');
          await child.locator('#pwd').fill('fixture-unauthorized-password');
          await child.locator('#dologin').click();
          await expect(run.page.getByRole('heading', { name: 'Account settings' })).toBeVisible();
        } else {
          await run.fill('unavailable-monitor', 'fixture-unauthorized-password');
          await run.page.locator('#login').click();
          await expect(run.page).toHaveURL(loginOrigin + '/done');
        }
        expect(await trace()).not.toContain('login-submitted');
        await noSave(run);
      } finally {
        if (deniedOrigin) {
          await run.worker.evaluate(() => fixtureRestorePermissions());
        }
      }
    });
  }
});

browserTest('PARITY-050 moves an unfinished frame result to the verified parent reload', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  for (const outcome of ['pending-check', 'pending-vault', 'pending-toolbar', 'prior-view', 'manual-open', 'restore', 'manual-refresh']) {
    await test.step(outcome, async () => {
      await run.load({ origin: otherOrigin, style: 'script-login-parent', outcome });
      await run.worker.evaluate((mode) => {
        const tabsSend = chrome.tabs.sendMessage;
        const runtimeSend = chrome.runtime.sendMessage;
        const setPopup = chrome.action.setPopup;
        const gate = Promise.withResolvers();
        const holdOldValidation = !['pending-vault', 'pending-toolbar', 'prior-view', 'manual-open'].includes(mode);
        globalThis.fixtureReleaseOldResult = gate.resolve;
        globalThis.fixtureOldResultHeld = false;
        globalThis.fixtureConfirmationRequests = 0;
        chrome.tabs.sendMessage = (tabId, message, ...args) => {
          if (holdOldValidation && !fixtureOldResultHeld && message.type === 'navigation-result' &&
              message.frameExit && !message.observeUntil) {
            globalThis.fixtureOldResultHeld = true;
            return gate.promise.then(() => tabsSend.call(chrome.tabs, tabId, message, ...args));
          }
          return tabsSend.call(chrome.tabs, tabId, message, ...args);
        };
        chrome.runtime.sendMessage = (...args) => {
          const request = args[0];
          const response = runtimeSend.call(chrome.runtime, ...args);
          if (request?.channel !== 'vault') return response;
          if (request.command.type === 'submission-confirm') globalThis.fixtureConfirmationRequests++;
          const holdConfirmation = mode === 'pending-vault' && request.command.type === 'submission-confirm';
          const holdView = ['prior-view', 'manual-open'].includes(mode) && request.command.type === 'hint-view';
          if ((!holdConfirmation && !holdView) || fixtureOldResultHeld) return response;
          globalThis.fixtureOldResultHeld = true;
          return response.then(async (reply) => {
            await gate.promise;
            return holdView ? { value: { kind: 'save', action: 'none' } } : reply;
          });
        };
        chrome.action.setPopup = (details) => {
          if (mode === 'pending-toolbar' && details.popup.startsWith('hint.html#') && !fixtureOldResultHeld) {
            globalThis.fixtureOldResultHeld = true;
            return gate.promise.then(() => setPopup.call(chrome.action, details));
          }
          return setPopup.call(chrome.action, details);
        };
        globalThis.fixtureRestoreOldResult = () => {
          gate.resolve();
          chrome.tabs.sendMessage = tabsSend;
          chrome.runtime.sendMessage = runtimeSend;
          chrome.action.setPopup = setPopup;
        };
      }, outcome);
      try {
        await run.worker.evaluate(() => secretBoxLoginTrace.start());
        const child = run.page.frameLocator('iframe');
        await child.locator('#email').fill(outcome);
        await child.locator('#pwd').fill('fixture-result-handoff-password');
        await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
        const link = child.locator('#dologin');
        await link.evaluate((element) => {
          element.addEventListener('click', (event) => {
            event.stopImmediatePropagation();
            event.preventDefault();
            void fetch('/api-login', { method: 'POST' });
          }, { capture: true });
        });
        await link.click();
        await expect.poll(() => run.tracked()).toMatchObject({ scriptSubmit: true, requestSucceeded: true });
        await run.page.evaluate(() => document.querySelector('iframe').remove());
        await expect.poll(() => run.worker.evaluate(() => fixtureOldResultHeld)).toBe(true);
        await expect.poll(() => run.tracked()).toMatchObject({ frameExit: true, result: { origin: otherOrigin, frameId: 0 } });

        const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code));
        if (outcome === 'manual-open') {
          await run.ask({ type: 'open-pending' });
        } else if (outcome === 'manual-refresh') {
          await run.page.evaluate(() => { sessionStorage.setItem(location.href, 'manual-refresh'); });
          await run.page.reload();
          await expect.poll(trace).toContain('navigation-association-rejected');
        } else {
          await run.page.evaluate(() => { reloadAfterLogin(); });
          await expect.poll(trace).toContain('parent-reload-result-transferred');
          await expect.poll(trace).toContain(outcome === 'restore' ? 'result-failed' : 'result-confirmed');
        }
        await run.worker.evaluate(() => fixtureReleaseOldResult());
        if (outcome === 'restore' || outcome === 'manual-refresh') {
          if (outcome === 'restore') await expect(child.locator('#email')).toBeVisible();
          await noSave(run);
          expect(await run.worker.evaluate(() => fixtureConfirmationRequests)).toBe(0);
        } else {
          const hint = await run.waitForHint(saveTitle, outcome);
          await expect(hint.getByText(loginOrigin, { exact: true })).toBeVisible();
          await expectHintCount(run, saveTitle, 1);
          expect(await run.worker.evaluate(() => fixtureConfirmationRequests)).toBe(1);
          if (outcome === 'pending-vault') {
            await hint.getByRole('button', { name: '保存登录信息' }).click();
            await expect(hint.getByText('已加密保存')).toBeVisible();
            const { items } = await run.ask({ type: 'items' });
            const saved = items.filter(({ account }) => account === outcome);
            expect(saved).toHaveLength(1);
            const { secret } = await run.ask({ type: 'detail', itemId: saved[0].id });
            expect(secret).toMatchObject({ url: loginOrigin, password: 'fixture-result-handoff-password' });
          }
        }
      } finally {
        await run.worker.evaluate(() => fixtureRestoreOldResult());
      }
    });
  }
});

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
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  const staged = await run.tracked();
  await run.page.locator('#other').click();
  await run.page.locator('#login').evaluate((button) => button.click());
  await run.page.locator('#password').evaluate((input) => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await noSave(run);
  expect((await run.tracked()).id).toBe(staged.id);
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
  await run.worker.evaluate((time) => { Date.now = () => time; }, submittedAt + 89_999);
  expect((await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await run.worker.evaluate((time) => { Date.now = () => time; }, submittedAt + 90_000);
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
  await noSave(run);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
});

browserTest('DV-008 click, filter, keyboard selection and no submit', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('#password').evaluate((input) => { input.value = 'site-provided-value'; });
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
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByRole('alert')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const alice = items.find((item) => item.account === 'alice');
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe(secretFixtures.alice);
});

browserTest('PARITY-004 SPA success ignores an unrelated password form', async ({ run }) => {
  await run.unlock();
  for (const useHistory of [true, false]) {
    const account = useHistory ? 'spa-history-fixture' : 'spa-fragment-fixture';
    await run.load({ style: 'dynamic' });
    await run.page.locator('form').evaluate((form) => { form.action = '/dashboard'; });
    await run.fill(account, 'spa-password');
    await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
    await run.page.evaluate((historyTransition) => {
      if (historyTransition) history.pushState({}, '', '/dashboard');
      else location.hash = '#dashboard';
      document.querySelector('main').innerHTML = '<h1>Welcome</h1><form action="/unrelated">' +
        '<input autocomplete="current-password" type="password" name="separate-secret"></form>';
    }, useHistory);
    await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
  }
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
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  expect((await run.tracked()).signature.accountHash).toBeUndefined();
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
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.getByRole('button', { name: '更新密码' })).toBeDisabled();
  await save.locator('select').selectOption(alice.id);
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByText('密码已更新')).toBeVisible();
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe('new-role-fixture');
});

browserTest('PARITY-020 payment and identity fields do not replace the login credentials', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('form').evaluate((form) => {
    form.querySelector('#user').removeAttribute('autocomplete');
    const password = form.querySelector('#password');
    password.removeAttribute('autocomplete');
    password.insertAdjacentHTML('beforebegin', '<input id="ssn" name="social_security">' +
      '<input id="prefilled" readonly value="other-account">');
    password.insertAdjacentHTML('afterend', '<input id="cvv" name="card_cvv" type="password" autocomplete="username">');
  });
  await run.fill('new-login', 'actual-password');
  await run.page.locator('#ssn').fill('123-45-6789');
  await run.page.locator('#cvv').fill('543');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'new-login');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const item = items.find(({ account }) => account === 'new-login');
  expect((await run.ask({ type: 'detail', itemId: item.id })).secret.password).toBe('actual-password');
});

browserTest('PARITY-021 clearing only the new unowned password can confirm a staged change', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('form').evaluate((form) => {
    form.outerHTML = '<section role="form"><input id="user" autocomplete="username">' +
      '<input id="password" type="password" autocomplete="current-password">' +
      '<input id="fresh" type="password" autocomplete="new-password"></section>';
  });
  await run.fill('alice', secretFixtures.alice);
  await run.page.locator('#fresh').fill('changed-unowned-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await noSave(run);
  await run.page.locator('#fresh').evaluate((input) => {
    input.value = '';
    input.value = 'restored-by-page';
  });
  await noSave(run);
  await expect.poll(() => run.tracked()).toBeUndefined();
  await run.page.locator('#fresh').fill('changed-unowned-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.locator('#fresh').evaluate((input) => { input.value = ''; });
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await expect(save.getByRole('button', { name: '更新密码' })).toBeEnabled();
});

browserTest('PARITY-022 a result form ignores extra password fields and checks submitted fields', async ({ run }) => {
  await run.unlock();
  await run.page.route('**/change-result*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const uncleared = params.has('uncleared');
    const newField = params.has('omitted') ? '' : '<input name="fresh" type="password" autocomplete="new-password">';
    await route.fulfill({ contentType: 'text/html', body:
      `<form action="${route.request().url()}">
        <input name="username" autocomplete="username">
        <input name="password" type="password" autocomplete="current-password" ${uncleared ? 'value="still-present"' : ''}>
        ${newField}
        <input name="confirm" type="password" autocomplete="new-password">
        <input name="other-secret" type="password" value="unrelated">
      </form>`,
    });
  });

  for (const result of ['uncleared', 'cleared', 'omitted']) {
    await run.load({ style: 'change' });
    const destination = '/change-result?' + result + '=1';
    await run.page.locator('form').evaluate((form, action) => {
      form.removeAttribute('onsubmit');
      form.method = 'post';
      form.action = action;
    }, destination);
    await run.fill('alice', secretFixtures.alice);
    await run.page.locator('#fresh').fill('changed-navigated-password');
    await run.page.locator('#confirm').fill('changed-navigated-password');
    await run.page.locator('#login').click();
    await expect(run.page).toHaveURL(loginOrigin + destination);
    if (result === 'uncleared') await noSave(run);
    else await run.waitForHint(saveTitle, '更新密码');
  }
});

browserTest('PARITY-023 exact matches hide manual and automatic save prompts', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.fill('alice', 'changed-before-duplicate');
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await run.page.locator('#password').fill(secretFixtures.alice);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();

  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/done');
  await noSave(run);
  const { items } = await run.ask({ type: 'items' });
  expect(items.filter(({ account }) => account === 'alice')).toHaveLength(1);
});

browserTest('PARITY-024 a password already present delays automatic fill and allows account selection', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('#password').evaluate((input) => { input.value = 'site-provided-value'; });
  await run.page.locator('#password').click();
  const list = await run.waitForHint(accountsTitle, 'Alice personal');
  await expect(list.getByRole('button', { name: /Alice personal|Bob work/u })).toHaveCount(2);
  await list.getByRole('button', { name: /Bob work/u }).click();
  await expect(run.page.locator('#user')).toHaveValue('bob');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.bob);
  await noSave(run);
});

browserTest('PARITY-025 AJAX success waits for form exit and HTTP failure does not confirm', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.fill('ajax-staged', 'ajax-staged-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.evaluate(async () => { await fetch('/api-login'); });
  await noSave(run);
  await run.page.locator('main').evaluate((main) => main.remove());
  await run.waitForHint(saveTitle, 'ajax-staged');

  await run.load({ style: 'dynamic' });
  await run.fill('ajax-failed', 'ajax-failed-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.evaluate(async () => {
    await fetch('/api-fail');
    document.querySelector('main').remove();
  });
  await noSave(run);
});

browserTest('PARITY-026 a sole new-password field is eligible for a new login after navigation', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('#password').evaluate((input) => {
    input.name = 'new_password';
    input.autocomplete = 'new-password';
  });
  await run.fill('fixture-native-user', 'fixture-native-password');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/done');
  const save = await run.waitForHint(saveTitle, 'fixture-native-user');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const item = items.find(({ account }) => account === 'fixture-native-user');
  expect((await run.ask({ type: 'detail', itemId: item.id })).secret.password).toBe('fixture-native-password');
});

browserTest('PARITY-027 explicit autocomplete roles override weak field name hints', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('form').evaluate((form) => {
    form.querySelector('#user').name = 'otp_input';
    const password = form.querySelector('#password');
    password.name = 'security_code';
    password.insertAdjacentHTML('afterend',
      '<input id="actual-otp" name="verification_code" type="password" autocomplete="one-time-code">');
  });
  await run.fill('explicit-role-user', 'explicit-role-password');
  await run.page.locator('#actual-otp').fill('012345');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'explicit-role-user');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const item = items.find(({ account }) => account === 'explicit-role-user');
  expect((await run.ask({ type: 'detail', itemId: item.id })).secret.password).toBe('explicit-role-password');
});

browserTest('PARITY-028 a weak password candidate is available only from manual save', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('#password').evaluate((input) => {
    input.name = 'otp_password';
    input.removeAttribute('autocomplete');
  });
  await run.fill('manual-weak-field', 'actual-weak-field-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true, onlyForFallback: true });
  await noSave(run);

  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/done');
  await noSave(run);
  await run.ask({ type: 'open-pending' });
  const save = await run.waitForHint(saveTitle, 'manual-weak-field');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const item = items.find(({ account }) => account === 'manual-weak-field');
  expect((await run.ask({ type: 'detail', itemId: item.id })).secret.password).toBe('actual-weak-field-password');
});

browserTest('PARITY-029 editing a weak password field does not displace an ordinary field', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.page.locator('#password').evaluate((input) => {
    input.removeAttribute('autocomplete');
    input.value = 'ordinary-prefilled-password';
    input.insertAdjacentHTML('afterend', '<input id="weak" name="email_code" type="password">');
  });
  await run.page.locator('#user').fill('ordinary-password-user');
  await run.page.locator('#weak').fill('weak-secondary-value');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true, onlyForFallback: false });
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'ordinary-password-user');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const item = items.find(({ account }) => account === 'ordinary-password-user');
  expect((await run.ask({ type: 'detail', itemId: item.id })).secret.password).toBe('ordinary-prefilled-password');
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
  for (const outcome of ['sibling-frame-request', 'hidden-only', 'http-failure']) {
    await run.load({ style: 'dynamic' });
    await run.fill('negative-' + outcome, 'negative-fixture');
    await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
    if (outcome === 'sibling-frame-request') {
      await run.page.locator('#result').evaluate((result) => {
        result.innerHTML = '<iframe title="unrelated request" src="/outside"></iframe>';
      });
      const unrelated = run.page.frameLocator('iframe[title="unrelated request"]');
      await unrelated.getByRole('heading', { name: 'Other page' }).evaluate(async () => { await fetch('/api-login'); });
    } else if (outcome === 'http-failure') {
      await run.page.evaluate(async () => { await fetch('/api-fail'); });
    }
    await run.page.locator('main').evaluate((main) => main.remove());
    await noSave(run);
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
    await run.page.evaluate(() => {
      location.hash = '#section';
      const result = document.querySelector('#result');
      result.innerHTML = '<form action="/completed"><input autocomplete="one-time-code" name="otp"></form>';
      history.pushState({}, '', '/verify');
    });
    await noSave(run);
    await run.page.evaluate((exitFirst) => {
      const form = document.querySelector('main');
      document.querySelector('#result').replaceChildren();
      if (exitFirst) form.remove();
      history.replaceState({}, '', '/completed');
      if (!exitFirst) form.remove();
    }, exitFirst);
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
    document.querySelector('#result').innerHTML = '<a href="#public-page">Public page</a>';
    document.querySelector('#result a').addEventListener('click', () => document.querySelector('main').remove());
  });
  await run.page.getByRole('link', { name: 'Public page' }).click();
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
    await run.page.evaluate((prefix) => history.pushState({}, '', location.pathname + prefix + 'help'), prefix);
    await noSave(run);
    await run.page.evaluate((prefix) => {
      document.querySelector('main').remove();
      history.replaceState({}, '', location.pathname + prefix + 'account');
    }, prefix);
    await run.waitForHint(saveTitle, account);
  }
});

browserTest('PARITY-017 removing a submitted frame can confirm its own attempt', async ({ run }) => {
  await run.unlock();
  for (const outcome of ['detach', 'replace', 'navigate']) {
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
    }, outcome);
    if (outcome === 'detach') await run.waitForHint(saveTitle, 'removed-frame-detach');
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
  await noSave(run);
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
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

browserTest('PARITY-030 an existing failure message does not cancel a successful retry', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.page.locator('#result').evaluate((result) => {
    result.innerHTML = '<p role="alert">Login failed</p><input autocomplete="one-time-code">';
  });
  await run.fill('successful-retry', 'retry-fixture-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.evaluate(async () => {
    await fetch('/api-login');
    document.querySelector('main').remove();
  });
  await run.waitForHint(saveTitle, 'successful-retry');

  await run.load({ style: 'dynamic' });
  await run.page.locator('#result').evaluate((result) => {
    result.innerHTML = '<p role="alert">Login failed</p>';
  });
  await run.fill('failed-retry', 'retry-fixture-password');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  const alert = run.page.getByRole('alert');
  await alert.evaluate((element) => { element.hidden = true; });
  await expect(alert).toBeHidden();
  await run.page.evaluate(async () => {
    await fetch('/api-login');
    document.querySelector('main').remove();
  });
  await run.waitForHint(saveTitle, 'failed-retry');
  await run.page.locator('#result p').evaluate((element) => { element.hidden = false; });
  await expect.poll(() => run.tracked()).toBeUndefined();
  await noSave(run);
});

browserTest('PARITY-031 a failure during staging cannot leave a manual save candidate', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.worker.evaluate(() => {
    const gate = Promise.withResolvers();
    const state = { waiting: false, failed: false, persisted: false, release: gate.resolve };
    globalThis.failureDuringStaging = state;
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    const set = chrome.storage.session.set.bind(chrome.storage.session);
    chrome.runtime.sendMessage = async (message, ...args) => {
      if (message?.channel === 'vault' && message.command?.type === 'submission-stage' && !state.waiting) {
        state.waiting = true;
        await gate.promise;
      }
      return send(message, ...args);
    };
    chrome.storage.session.set = async (items) => {
      await set(items);
      if (Object.keys(items).some((key) => key.startsWith('login-navigation:'))) state.persisted = true;
    };
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type === 'site-failed') state.failed = true;
    });
  });
  await run.fill('failed-while-staging', 'fixture-staging-password');
  try {
    await expect.poll(() => run.worker.evaluate(() => globalThis.failureDuringStaging.waiting)).toBe(true);
    await run.page.locator('#result').evaluate((result) => {
      result.innerHTML = '<p role="alert">Login failed</p>';
    });
    await expect.poll(() => run.worker.evaluate(() => globalThis.failureDuringStaging.failed)).toBe(true);
  } finally {
    await run.worker.evaluate(() => globalThis.failureDuringStaging.release());
  }
  await expect.poll(() => run.worker.evaluate(() => globalThis.failureDuringStaging.persisted)).toBe(true);
  await expect.poll(() => run.tracked()).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
});

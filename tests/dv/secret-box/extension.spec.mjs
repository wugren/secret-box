import { expect, test, chromium } from '@playwright/test';
import { cp, readFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { build } from 'vite';
import { createHash } from 'node:crypto';
import { inspectNativePrompts, nativePromptReader } from './native-password-prompt.mjs';
import { registerPopupCases } from './popup-access.mjs';

const root = resolve(import.meta.dirname, '../../..');
const loginOrigin = 'https://id1.cloud.huawei.com';
const huaweiLogin = loginOrigin + '/CAS/portal/loginAuth.html';
const otherOrigin = 'https://other.example.test';
const appOrigin = 'https://vault.example.test';
const relatedSource = 'https://login.psl-fixture.test';
const relatedTarget = 'https://accounts.psl-fixture.test';
const flutterOrigin = 'https://v.mynode.site';
const matchingOrigins = [flutterOrigin, relatedSource, relatedTarget, 'https://profile.psl-fixture.test', 'https://different.psl-fixture.test',
  'https://profile.psl-fixture.test:444', 'https://second.github.io', 'https://two.alpha.ck', 'https://another.one.alpha.ck', 'https://two.www.ck',
  'https://entry.realm-rank.test', 'https://empty.realm-rank.test', 'https://unmarked.fixture-user.test', 'https://opaque.example.test'];
const httpOrigin = 'http://plain.fixture.test';
const httpsPairOrigin = 'https://plain.fixture.test';
const unprotectedHttpOrigin = 'http://vault.example.test';
const httpFrameOrigin = 'http://frame.plain.fixture.test';
const loopbackHttpOrigin = 'http://localhost';
const master = 'fixture-master-password';
let extensionDirectory;

test.describe.configure({ mode: 'parallel' });

const fields = '<input id="user" name="username" autocomplete="username" required>' +
  '<input id="password" name="password" type="password" autocomplete="current-password" required>';
const authenticated = '<main><h1>Account home</h1><a href="/login">Sign out</a></main>';
const secretFixtures = { alice: 'fixture-A1!', bob: 'fixture-B2!' };
const scriptLoginFields = '<input id="email" name="email" autocomplete="off"><input type="password" hidden>' +
  '<input id="pwd" name="password" type="password" autocomplete="new-password">';

function loginHtml(style, outcome, lang) {
  if (style === 'shadow-probe') return '<button id="other">Learn more</button><textarea id="user"></textarea>';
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
  if (style === 'flutter-labels') return '<main><flutter-view><flt-semantics-host><flt-semantics role="group">' +
    '<input id="user" aria-label="Username"><input id="password" type="password" aria-label="Password">' +
    '<flt-semantics role="button" id="login" onclick="login()">Login</flt-semantics>' +
    '</flt-semantics></flt-semantics-host></flutter-view></main>' +
    '<script>async function login(){' + (outcome === 'claim' ? '' : 'await fetch("/api-login",{method:"POST"});') + next + '}</script>';
  if (style === 'native') return '<main><form method="post" action="' + (outcome === 'fail' ? '/login-retry' : '/done') + '">' + fields +
    '<button type="submit" id="login">Log in</button></form>' + extras + '</main>';
  if (style === 'spanish-widget') return '<main><div id="widget">' +
    '<label for="user">Usuario</label><input id="user" name="campo_usuario">' +
    '<label for="password">Contraseña</label><input id="password" type="password" autocomplete="off">' +
    '<button type="button" id="login">Iniciar sesión</button></div></main><script>' +
    'document.querySelector("#login").addEventListener("click", async () => {' +
    'await fetch("/api-login", {method:"POST"});' +
    'document.querySelector("main").innerHTML = \'<h1>Inicio de sesión correcto</h1><a href="/login">Cerrar sesión</a>\';' +
    '});</script>';
  if (style === 'exit-only') return '<main><form id="login-form" method="post" action="/never">' + fields +
    '<button type="submit" id="login">Log in</button></form></main><script>' +
    'document.getElementById("login-form").addEventListener("submit", (event) => {' +
    'event.preventDefault(); document.querySelector("main").innerHTML = \'<h1>Account home</h1><a href="/login">Sign out</a>\'; });</script>';
  if (style === 'remain') return '<main><form id="login-form" method="post" action="/never">' + fields +
    '<button type="submit" id="login">Log in</button></form></main><script>' +
    'document.getElementById("login-form").addEventListener("submit", (event) => event.preventDefault());</script>';
  if (style === 'exit-failure') return '<main><form id="login-form" method="post" action="/never">' + fields +
    '<button type="submit" id="login">Log in</button></form></main><script>' +
    'document.getElementById("login-form").addEventListener("submit", (event) => {' +
    'event.preventDefault(); document.querySelector("main").innerHTML = \'<h1>Login failed</h1>\'; });</script>';
  if (style === 'exit-navigate') return '<main><form id="login-form" method="post" action="/never">' + fields +
    '<button type="submit" id="login">Log in</button></form></main><script>' +
    'document.getElementById("login-form").addEventListener("submit", (event) => {' +
    'event.preventDefault(); document.querySelector("main").insertAdjacentHTML("beforeend",' +
    '\'<a id="continue" href="/outside">Continue browsing</a>\'); });</script>';
  if (style === 'exit-route-change') return '<main><form id="login-form" method="post" action="/never">' + fields +
    '<button type="submit" id="login">Log in</button></form></main><script>' +
    'document.getElementById("login-form").addEventListener("submit", (event) => {' +
    'event.preventDefault();' +
    'window.navigation?.updateCurrentEntry?.({ state: { phase: "after-login" } });' +
    'setTimeout(() => { document.querySelector("main").innerHTML =' +
    '\'<h1>Account home</h1><a href="/login">Sign out</a>\'; }, 50); });</script>';
  const localized = {
    de: ['Benutzername', 'Passwort', 'Anmelden', 'Anmeldung erfolgreich', 'Abmelden'],
    fr: ["Nom d'utilisateur", 'Mot de passe', 'Se connecter', 'Connexion réussie', 'Se déconnecter'],
    es: ['Usuario', 'Contraseña', 'Iniciar sesión', 'Inicio de sesión correcto', 'Cerrar sesión'],
    it: ['Nome utente', 'Password', 'Accedi', 'Accesso riuscito', 'Disconnetti'],
    nl: ['Gebruikersnaam', 'Wachtwoord', 'Inloggen', 'Succesvol ingelogd', 'Uitloggen'],
    pt: ['Usuário', 'Senha', 'Entrar', 'Login realizado com sucesso', 'Sair'],
    zh: ['用户名', '密码', '登录', '登录成功', '退出登录'],
  }[lang ?? 'de'];
  if (style === 'localized-widget') return '<main><div id="widget">' +
    '<label for="user">' + localized[0] + '</label><input id="user" name="campo_usuario">' +
    '<label for="password">' + localized[1] + '</label><input id="password" type="password" autocomplete="off">' +
    '<button type="button" id="login">' + localized[2] + '</button></div></main><script>' +
    'document.querySelector("#login").addEventListener("click", async () => {' +
    'await fetch("/api-login", {method:"POST"});' +
    'document.querySelector("main").innerHTML = \'<h1>' + localized[3] + '</h1><a href="/login">' + localized[4] + '</a>\';' +
    '});</script>';
  if (style === 'localized-nonlogin') return '<main><div id="widget">' +
    '<label for="user">' + localized[0] + '</label><input id="user" name="campo_usuario">' +
    '<input id="password" type="password" autocomplete="off">' +
    '<button type="button" id="search">Buscar</button>' +
    '<button type="button" id="signup">Crear cuenta</button>' +
    '<button type="button" id="forgot">Olvidé mi contraseña</button></div></main>';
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
  await cp(resolve(root, process.env.SECRET_BOX_EXTENSION_DIST ?? 'extension/dist'), extensionDirectory, { recursive: true });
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
  nativePasswords: [false, { option: true }],
  nativeChooser: [false, { option: true }],
  run: async ({ nativePasswords, nativeChooser }, use) => {
    const profile = await mkdtemp(resolve(tmpdir(), 'secret-box-browser-dv-'));
    const preferences = resolve(profile, 'Default/Preferences');
    await mkdir(dirname(preferences), { recursive: true });
    await writeFile(preferences, JSON.stringify({
      credentials_enable_service: nativePasswords, profile: { password_manager_enabled: nativePasswords },
    }));
    let context;
    let worker;
    let extension;
    let control;
    let page;
    const saveFrames = new Set();
    const fixtureOrigins = [loginOrigin, otherOrigin, appOrigin, httpOrigin, httpsPairOrigin, unprotectedHttpOrigin, httpFrameOrigin, loopbackHttpOrigin, ...matchingOrigins];
    const routeFixture = async (route) => {
      const url = new URL(route.request().url());
      if (!fixtureOrigins.includes(url.origin)) return route.abort();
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
        : loginHtml(url.searchParams.get('style') ?? 'huawei', url.searchParams.get('outcome'), url.searchParams.get('lang'));
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    };
    const browserSave = (candidate) => candidate.url().startsWith(extension + '/hint.html?surface=save#');
    const panelSave = (candidate) => candidate.url().startsWith(extension + '/hint.html?surface=panel&');
    async function launch() {
      context = await chromium.launchPersistentContext(profile, {
        channel: 'chromium',
        headless: !nativeChooser,
        executablePath: process.env.SECRET_BOX_CHROMIUM_EXECUTABLE ?? undefined,
        ignoreDefaultArgs: ['--disable-back-forward-cache'],
        args: ['--screen-info={1280x900}', '--disable-extensions-except=' + extensionDirectory, '--load-extension=' + extensionDirectory,
          ...(nativeChooser ? ['--force-renderer-accessibility', '--lang=en-US'] : [])],
        viewport: { width: 1024, height: 768 },
      });
      await context.route('https://**/*', routeFixture);
      await context.route('http://**/*', routeFixture);
      worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 15_000 });
      extension = 'chrome-extension://' + new URL(worker.url()).hostname;
      await worker.evaluate(() => { chrome.action.openPopup = undefined; });
      control = context.pages()[0];
      await control.goto(extension + '/popup.html');
      page = await context.newPage();
      page.on('framenavigated', (frame) => { if (panelSave(frame)) saveFrames.add(frame); });
      context.on('page', (candidate) => {
        const recordSave = () => { if (browserSave(candidate)) saveFrames.add(candidate); };
        candidate.on('domcontentloaded', recordSave);
        recordSave();
      });
      saveFrames.clear();
    }
    try {
      await launch();
      async function ask(message) {
        const reply = await control.evaluate((request) => chrome.runtime.sendMessage(request), message);
        if (reply?.error) throw new Error(reply.error);
        return reply?.value;
      }
      await ask({ type: 'bind', appOrigin });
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
        if (title === saveTitle) {
          const prompts = [...context.pages().filter(browserSave), ...page.frames().filter(panelSave)];
          prompts.forEach((candidate) => saveFrames.add(candidate));
          return prompts;
        }
        const matching = [];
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
        let current;
        await expect.poll(async () => {
          current = await frame(title);
          return current ? current.evaluate(() => {
            const bounds = document.querySelector('main')?.getBoundingClientRect();
            return !!bounds && bounds.top >= -1 && bounds.bottom <= innerHeight + 1;
          }).catch(() => false) : false;
        }, { timeout: 12_000 }).toBe(true);
        if (title === saveTitle) {
          // Give the prompt frame a painted surface before tests click inside it.
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => undefined);
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
        }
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
      async function restart() {
        await context.close();
        await launch();
      }
      await use({
        get context() { return context; },
        get control() { return control; },
        get page() { return page; },
        get worker() { return worker; },
        ask, frame, hints, saveFrames, waitForHint, load, fill, unlock, tracked, restart,
      });
    } finally {
      await context?.close();
      await rm(profile, { recursive: true, force: true, maxRetries: 4 });
    }
  },
});

registerPopupCases(browserTest, { appOrigin, master, secretFixtures, fixtureSnapshot });

const saveTitle = '密匣保存提示';
const accountsTitle = '密匣账号列表';
const saveClosed = (hint) => hint.isDetached ? hint.isDetached() : hint.isClosed();
const closeSave = (hint) => hint.getByRole('button', { name: '关闭' }).click();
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
// After a prompt appears, its iframe may not be composited for a moment, so a coordinate click can
// fall through without reaching the page; a browser may also replace the panel with a standalone
// prompt window. Resolve the hint again on every attempt: click first, then activate the focused
// button with Enter when the prompt has not advanced.
async function confirmHintAction(run, account, buttonName, doneText) {
  let attempt = 0;
  await expect.poll(async () => {
    for (const candidate of await run.hints(saveTitle)) {
      const text = await candidate.locator('main').innerText({ timeout: 1000 }).catch(() => '');
      if (!text.includes(account)) continue;
      if (text.includes(doneText)) return true;
      const button = candidate.getByRole('button', { name: buttonName });
      if (!await button.isEnabled({ timeout: 1000 }).catch(() => false)) continue;
      attempt++;
      if (attempt % 2 === 1) {
        await button.click({ timeout: 1500 }).catch(() => undefined);
      } else {
        await button.focus({ timeout: 1000 }).catch(() => undefined);
        await (candidate.keyboard ?? run.page.keyboard).press('Enter').catch(() => undefined);
      }
    }
    return false;
  }, { timeout: 25_000 }).toBe(true);
}
async function confirmSavedHint(run, account) {
  await confirmHintAction(run, account, '保存登录信息', '已加密保存');
}
async function noSave(run) {
  await expectHintCount(run, saveTitle, 0);
}
async function choose(run, name) {
  await run.page.locator('#user').press('ArrowDown');
  const list = await run.waitForHint(accountsTitle, name);
  await list.getByRole('button', { name: new RegExp(name, 'u') }).click();
}

browserTest('PARITY-032 keeps the longest domain match and saves a related-domain login after confirmation', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native', origin: relatedTarget });
  await run.page.locator('#password').press('ArrowDown');
  let hint = await run.waitForHint(accountsTitle, 'exact-user');
  await expect(hint.locator('.hint-accounts strong')).toHaveText(['exact-user']);
  await expect(hint.getByText('related-user')).toHaveCount(0);
  await run.control.reload();
  const recommended = run.control.getByRole('region', { name: '当前站点的建议账号' });
  await expect(recommended.locator('strong')).toHaveText(['Exact site account']);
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
  const save = await run.waitForHint(saveTitle, '保存登录信息');
  expect((await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'related-user')).toHaveLength(1);
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  await expect.poll(async () => (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'related-user')).toHaveLength(2);
  const { items } = await run.ask({ type: 'items' });
  const records = await Promise.all(items.filter(({ account }) => account === 'related-user')
    .map(({ id }) => run.ask({ type: 'detail', itemId: id })));
  expect(records.map(({ secret }) => secret.url).sort()).toEqual([relatedSource, target]);
  expect(records.every(({ secret }) => secret.password === 'fixture-R1!')).toBe(true);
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

browserTest('H1 hint messages wait for the hint page before posting to the iframe', async ({ run }) => {
  await run.unlock();
  const consoleMessages = [];
  const pageErrors = [];
  await run.page.addInitScript(() => {
    window.__hintProbe = { ready: 0, queries: [] };
    window.addEventListener('message', (event) => {
      if (event.data?.type === 'secret-box-ready') window.__hintProbe.ready++;
      else if (event.data?.type === '__hint_probe_query') {
        window.__hintProbe.queries.push({ ready: window.__hintProbe.ready, revision: event.data.revision });
      } else if (event.data?.type === 'secret-box-query') {
        window.parent.postMessage({ type: '__hint_probe_query', revision: event.data.revision }, '*');
      }
    });
  });
  run.page.on('console', (message) => consoleMessages.push(message.text()));
  run.page.on('pageerror', (error) => pageErrors.push(error.message));
  await run.load({ style: 'native' });
  await run.page.locator('#user').fill('al');
  await run.page.locator('#user').press('ArrowDown');
  const hint = await run.waitForHint(accountsTitle, 'alice');
  await expect(hint.getByRole('button', { name: /bob/u })).toHaveCount(0);
  await hint.getByRole('button', { name: /alice/u }).click();
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await expect.poll(async () => (await run.page.evaluate(() => window.__hintProbe)).queries.length).toBeGreaterThan(0);
  const probe = await run.page.evaluate(() => window.__hintProbe);
  expect(probe.ready).toBeGreaterThan(0);
  expect(probe.queries.filter(({ ready }) => ready === 0)).toEqual([]);
  await run.page.waitForTimeout(200);
  expect(consoleMessages.filter((text) => /Failed to execute 'postMessage' on 'DOMWindow'/u.test(text))).toEqual([]);
  expect(pageErrors).toEqual([]);
});

async function contentScriptContext(cdp) {
  const extensionContexts = [];
  cdp.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.auxData?.type === 'isolated' && context.name === 'Secret Box') extensionContexts.push(context);
  });
  await cdp.send('Runtime.enable');
  await expect.poll(() => extensionContexts.length).toBeGreaterThan(0);
  return extensionContexts[0].id;
}

browserTest('SC03 field recheck handles context invalidation while probing the focused element', async ({ run }) => {
  await run.unlock();
  // No login candidates yet, so a mutation must recheck the focused element.
  await run.load({ style: 'shadow-probe' });
  await run.page.locator('#other').focus();
  const errors = [];
  run.page.on('pageerror', (error) => errors.push(error.stack ?? error.message));
  const cdp = await run.context.newCDPSession(run.page);
  try {
    const contextId = await contentScriptContext(cdp);
    async function evaluate(expression) {
      const probe = await cdp.send('Runtime.evaluate', { contextId, expression, returnByValue: true });
      expect(probe.exceptionDetails).toBeUndefined();
      return probe.result.value;
    }
    await evaluate(`{
      const frame = document.body.appendChild(document.createElement('iframe'));
      const FrameError = frame.contentWindow.Error;
      frame.remove();
      const original = chrome.dom.openOrClosedShadowRoot;
      const calls = window.shadowCalls = { mutation: 0, visible: 0 };
      let returning = false;
      function onVisibility() { returning = document.visibilityState === 'visible'; }
      window.addEventListener('visibilitychange', onVisibility, true);
      chrome.dom.openOrClosedShadowRoot = (element) => {
        if (element === document.activeElement && element.id === 'other' && chrome.runtime.id) {
          if (returning) {
            calls.visible++;
            throw new FrameError('Extension context invalidated.');
          }
          calls.mutation++;
          throw new Error('Extension context invalidated.');
        }
        return original.call(chrome.dom, element);
      };
      window.restoreProbe = () => {
        window.removeEventListener('visibilitychange', onVisibility, true);
        chrome.dom.openOrClosedShadowRoot = original;
        delete window.shadowCalls;
        delete window.restoreProbe;
      };
      document.body.append(document.createElement('span'));
    }`);
    try {
      await expect.poll(() => evaluate('window.shadowCalls.mutation')).toBeGreaterThan(0);
      // Disable Playwright's focus override so switching tabs triggers a real visibility change.
      const client = run.page._connection.toImpl(run.page).delegate._mainFrameSession._client;
      await client.send('Emulation.setFocusEmulationEnabled', { enabled: false });
      await run.control.bringToFront();
      await expect.poll(() => run.page.evaluate(() => document.visibilityState)).toBe('hidden');
      await run.page.bringToFront();
      await expect.poll(() => evaluate('window.shadowCalls.visible')).toBeGreaterThan(0);
    } finally {
      await evaluate('window.restoreProbe()');
    }
  } finally {
    await cdp.detach();
  }
  await run.page.locator('#user').pressSequentially('alice');
  await expect(run.page.locator('#user')).toHaveValue('alice');
  expect(errors).toEqual([]);
});

browserTest('RT02 invalidation during startup or hint URL lookup leaves the page usable', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  const errors = [];
  run.page.on('pageerror', (error) => errors.push(error.message));
  const cdp = await run.context.newCDPSession(run.page);
  try {
    const contextId = await contentScriptContext(cdp);
    async function evaluate(expression) {
      const result = await cdp.send('Runtime.evaluate', { contextId, expression, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
      return result.result.value;
    }
    await evaluate(`{
      const original = chrome.runtime.getURL;
      window.urlCalls = [];
      chrome.runtime.getURL = (path) => {
        window.urlCalls.push(path);
        throw new Error('Extension context invalidated.');
      };
      window.restoreURL = () => {
        chrome.runtime.getURL = original;
        delete window.urlCalls;
        delete window.restoreURL;
      };
    }`);
    try {
      await run.page.locator('#user').fill('al');
      await run.page.locator('#user').press('ArrowDown');
      await expect.poll(() => evaluate('window.urlCalls')).toContain('hint.html');
      // Re-run the actual bundle in the extension world with a still-readable runtime ID.
      const content = await readFile(resolve(extensionDirectory, 'content.js'), 'utf8');
      await evaluate(`delete window.secretBoxContent;\n${content}`);
      expect(await evaluate('window.urlCalls')).toContain('');
      expect(await evaluate(`Array.from(document.querySelectorAll('div')).some(host =>
        chrome.dom.openOrClosedShadowRoot(host)?.querySelector('iframe[title="密匣账号列表"]'))`)).toBe(false);
      await run.page.locator('#user').pressSequentially('ice');
      await expect(run.page.locator('#user')).toHaveValue('alice');
      expect(errors).toEqual([]);
    } finally {
      await evaluate('window.restoreURL()');
    }
  } finally {
    await cdp.detach();
  }
});

browserTest('CI01 content script ignores invalidated extension APIs after the extension reloads', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  const pageErrors = [];
  const consoleErrors = [];
  run.page.on('pageerror', (error) => pageErrors.push(error.message));
  run.page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  const cdp = await run.context.newCDPSession(run.page);
  const contextId = await contentScriptContext(cdp);
  await run.worker.evaluate(() => chrome.runtime.reload()).catch(() => undefined);
  await expect.poll(async () => {
    const result = await cdp.send('Runtime.evaluate', {
      contextId, expression: 'chrome.runtime?.id ?? ""', returnByValue: true });
    return result.result?.value;
  }, { timeout: 15_000 }).toBe('');
  await cdp.detach().catch(() => undefined);
  await run.page.locator('#other').click();
  await run.page.locator('#user').click();
  await run.page.keyboard.type('alice', { delay: 20 });
  await run.page.locator('#user').press('ArrowDown');
  await run.page.keyboard.press('Tab');
  await run.page.keyboard.type('fixture-secret', { delay: 20 });
  await run.page.keyboard.press('Tab');
  await run.page.waitForTimeout(500);
  await expect(run.page.locator('#user')).toHaveValue('alice');
  await expect(run.page.locator('#password')).toHaveValue('fixture-secret');
  expect(pageErrors).toEqual([]);
  expect(consoleErrors.filter((text) => /Extension context invalidated/u.test(text))).toEqual([]);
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

browserTest('PARITY-038 ranks the same PSL account for filling and offers a new login after a related fill', async ({ run }) => {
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
  const save = await run.waitForHint(saveTitle, '保存登录信息');
  expect((await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'ranked-user')).toHaveLength(2);
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  await expect.poll(async () => (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'ranked-user')).toHaveLength(3);
  const copy = (await run.ask({ type: 'items' })).items.find(({ name, account }) => name === new URL(origin).host && account === 'ranked-user');
  expect((await run.ask({ type: 'detail', itemId: copy.id })).secret).toMatchObject({ url: origin, password: 'fixture-Preferred2!' });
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

browserTest('PARITY-040 cached toolbar fill uses the cached record without server rotation reads', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'manual', origin: otherOrigin });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const field = run.page.locator('#custom-password');
  await field.click();
  const before = await fixtureCounts(run);
  await run.control.reload();
  await run.control.getByRole('button', { name: /Toolbar rotating record/ }).click();
  await run.control.getByRole('button', { name: '填入选中的密码字段' }).click();
  await run.control.getByRole('button', { name: '确认填充' }).click();
  await expect(field).toHaveValue('fixture-Old1!');
  expectNoZoneReads(before, await fixtureCounts(run));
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

for (const [outcome, result, heading] of [
  ['failure-h2', '<h2>Registration failed</h2>', 'Registration failed'],
  ['failure-h2-denied', '<h2>Access denied</h2>', 'Access denied'],
  ['failure-localized-diagnostic', '<h3>访问被拒绝：请联系管理员</h3>', '访问被拒绝：请联系管理员'],
  ['failure-named-diagnostic', '<div role="heading" aria-level="2" aria-label="Registration failed: email already in use">Result</div>',
    'Registration failed: email already in use'],
  ['failure-aria-label', '<div role="heading" aria-level="3" aria-label="Registration failed">Account registration</div>',
    'Registration failed'],
  ['failure-aria-labelledby', '<span id="failure" hidden>Registration failed</span>' +
    '<div role="heading" aria-level="3" aria-labelledby="failure">Account registration</div>', 'Registration failed'],
  ['failure-heading', '<h1>Login failed</h1>', 'Login failed'],
  ['failure-title', '<title>Registration failed</title><h1>Account registration</h1>', 'Account registration'],
  ['success', authenticated + '<h2 hidden>Registration failed</h2><h3>What to do if registration failed</h3>' +
    '<div role="heading" aria-level="3" aria-label="Help with Access denied errors">访问被拒绝怎么办</div>', 'Account home'],
]) {
  browserTest('G01 generated registration result: ' + outcome, async ({ run }) => {
    await run.unlock();
    const succeeds = outcome === 'success';
    const account = 'generated-registration-' + outcome;
    await run.page.route('**/registration-result', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: result }));
    await run.load({ origin: otherOrigin, style: 'generated' });
    await run.page.locator('form').evaluate((form) => { form.action = '/registration-result'; });
    await run.page.locator('#user').fill(account);
    const fresh = run.page.locator('#fresh');
    await expect.poll(async () => {
      const popup = await run.frame(accountsTitle);
      if (popup && await popup.getByRole('button', { name: '生成密码，成功后保存' }).isVisible()) return true;
      await fresh.press('ArrowDown');
      return false;
    }, { message: outcome + ' opens password generation', timeout: 12_000, intervals: [250, 500, 1000] }).toBe(true);
    const offer = await run.waitForHint(accountsTitle, '生成密码，成功后保存');
    await offer.getByRole('button', { name: '生成密码，成功后保存' }).click();
    await expect(run.page.locator('#fresh')).toHaveValue(/^.{12}$/u);
    const password = await run.page.locator('#fresh').inputValue();
    await expect(run.page.locator('#confirm')).toHaveValue(password);
    const response = run.page.waitForResponse((reply) => reply.url().endsWith('/registration-result') &&
      reply.request().method() === 'POST');
    await run.page.locator('#login').click();
    expect((await response).status()).toBe(200);
    await expect(run.page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(run.page.locator('form')).toHaveCount(0);
    await expect.poll(() => run.tracked()).toBeUndefined();
    await noSave(run);
    expect(run.saveFrames.size).toBe(0);
    const saved = (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(saved).toHaveLength(succeeds ? 1 : 0);
    if (succeeds) expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.password).toBe(password);
  });
}

browserTest('G02 an unmarked password keeps its identity when revealed before typing', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  for (const mode of ['hidden', 'shown', 'text']) {
    await run.load({ origin: otherOrigin, style: 'native' });
    const account = 'visibility-account';
    const password = 'fixture-visibility-' + mode;
    const field = run.page.locator('#password');
    await field.evaluate((input, mode) => {
      input.removeAttribute('autocomplete');
      if (mode === 'text') {
        const ordinary = document.createElement('input');
        ordinary.id = input.id;
        ordinary.name = input.name;
        input.replaceWith(ordinary);
      } else if (mode === 'shown') {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.textContent = 'Show password';
        toggle.onclick = () => { input.type = 'text'; };
        input.after(toggle);
      }
    }, mode);
    if (mode === 'shown') {
      await expect(field).toHaveValue('');
      await run.page.getByRole('button', { name: 'Show password' }).click();
      await expect(field).toHaveAttribute('type', 'text');
    }
    await run.fill(account, password);
    await run.page.locator('#login').click();
    await expect(run.page).toHaveURL(otherOrigin + '/done');
    if (mode === 'text') {
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
    } else {
      const button = mode === 'hidden' ? '保存登录信息' : '更新密码';
      const offer = await run.waitForHint(saveTitle, button);
      await expectHintCount(run, saveTitle, 1);
      await offer.getByRole('button', { name: button }).click();
      await expect(offer.getByText(mode === 'hidden' ? '已加密保存' : '密码已更新')).toBeVisible();
    }
    const saved = (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(saved).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.password)
      .toBe(mode === 'text' ? 'fixture-visibility-shown' : password);
  }
});

for (const outcome of ['script-clear', 'script-reset', 'clear-before', 'reset-before', 'failure', 'cancel']) {
  browserTest('G03 site cleanup keeps only the successfully submitted password: ' + outcome, async ({ run }) => {
    await run.unlock();
    await run.load({ origin: otherOrigin, style: 'dynamic' });
    const response = Promise.withResolvers();
    const started = Promise.withResolvers();
    await run.page.route('**/api-login', async (route) => {
      started.resolve();
      await response.promise;
      await route.fulfill({ status: outcome === 'failure' ? 401 : 200, body: '' });
    });
    await run.page.locator('form').evaluate((form, outcome) => {
      form.querySelector('#login').type = 'submit';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = 'Cancel login';
      cancel.onclick = () => form.remove();
      form.append(cancel);
      const reset = document.createElement('button');
      reset.type = 'reset';
      reset.textContent = 'Reset';
      form.append(reset);
      form.noValidate = true;
      form.onsubmit = async (event) => {
        event.preventDefault();
        const pending = fetch(form.action, { method: 'POST' });
        if (outcome === 'script-reset') form.reset();
        else form.querySelector('#password').value = '';
        const reply = await pending;
        if (outcome === 'cancel') return;
        form.remove();
        document.querySelector('#result').innerHTML = reply.ok ? '<h1>Login successful</h1>' : '<h1>Login failed</h1>';
      };
    }, outcome);
    const account = 'cleanup-' + outcome;
    const password = 'fixture-before-cleanup';
    await run.fill(account, password);
    if (outcome === 'clear-before') await run.page.locator('#password').fill('');
    if (outcome === 'reset-before') await run.page.getByRole('button', { name: 'Reset', exact: true }).click();
    try {
      await run.page.locator('#login').click();
      await started.promise;
      await expect(run.page.locator('#password')).toHaveValue('');
      await noSave(run);
      if (outcome === 'cancel') await run.page.getByRole('button', { name: 'Cancel login' }).click();
    } finally {
      response.resolve();
    }
    await expect(run.page.locator('form')).toHaveCount(0);
    const succeeds = outcome === 'script-clear' || outcome === 'script-reset';
    if (succeeds) {
      const offer = await run.waitForHint(saveTitle, account);
      await expectHintCount(run, saveTitle, 1);
      await offer.getByRole('button', { name: '保存登录信息' }).click();
      await expect(offer.getByText('已加密保存')).toBeVisible();
    } else {
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
    }
    const saved = (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(saved).toHaveLength(succeeds ? 1 : 0);
    if (succeeds) expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.password).toBe(password);
  });
}

browserTest('PARITY-044 empty username prefers an exact empty-username record from metadata', async ({ run }) => {
  await run.unlock();
  const origin = 'https://empty.realm-rank.test';
  await run.load({ origin, style: 'password-only' });
  await run.page.locator('#password').fill('fixture-Lower1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  const exactEmpty = (await run.ask({ type: 'items' })).items.find(({ name }) => name === 'Empty username fixture');
  await expect(save.locator('select')).toHaveValue(exactEmpty.id);
  await save.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();
  const { items } = await run.ask({ type: 'items' });
  expect(items.filter(({ account }) => account === 'ranked-user')).toHaveLength(2);
  expect(items.filter(({ name }) => name === new URL(origin).host)).toHaveLength(0);
  expect((await run.ask({ type: 'detail', itemId: exactEmpty.id })).secret.password).toBe('fixture-ExactEmpty1!');
});

const appleOrigin = 'https://idmsa.apple.com';
const appleEntry = appleOrigin + '/IDMSWebAuth/signin';
const appleAccount = 'https://developer.apple.com/account/';
const appleUser = 'apple-fixture@example.test';
const applePassword = 'apple-fixture-password';

const widgetSite = { appleOrigin, appleEntry, appleAccount };
async function appleFixture(run, explicitSubmit = false, site = widgetSite) {
  const { appleOrigin, appleEntry, appleAccount } = site;
  const parentUrl = site.parent ?? appleEntry;
  const widgetPath = site.widget ?? '/appleauth/auth/signin';
  const submitId = site.submit ?? 'sign-in';
  const callbackId = site.callback ?? 'callBackForm';
  const resultOrigin = new URL(appleAccount).origin;
  // The network routes serve local documents only. Chrome skips Playwright routing
  // on a redirected request, so intercept the destination independently via CDP.
  const cdp = await run.context.newCDPSession(run.page);
  cdp.on('Fetch.requestPaused', ({ requestId, request }) => {
    const body = site.resultHtml ?? (request.url.endsWith('?failed') ? '<p role="alert">Login failed</p>' :
      outcome === 'neutral' ? '<p>Loading account</p>' : authenticated);
    void cdp.send('Fetch.fulfillRequest', { requestId, responseCode: site.resultStatus ?? 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: Buffer.from(body).toString('base64') });
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: resultOrigin + '/*' }] });
  let outcome;
  const unrelated = () => outcome === 'unrelated' || outcome === 'replaced-callback-news';
  const callback = () => outcome.startsWith('replaced-callback') ? appleOrigin + '/other-callback' : appleEntry;
  await run.page.route(appleOrigin + '/**', (route) => {
    const request = route.request();
    if (request.method() === 'POST' && request.url() === callback()) {
      const location = unrelated() ? 'https://developer.apple.com/news/' :
        ['failed', 'old-session'].includes(outcome) ? appleAccount + '?failed' : appleAccount;
      return route.fulfill({ status: 302, headers: { location } });
    }
    if (request.url() === parentUrl) return route.fulfill({ contentType: 'text/html', body: `
      <iframe title="Account" width="520" height="350" src="${widgetPath}"></iframe>
      <form id="${callbackId}" method="post" action="${appleEntry}"><input type="hidden" name="ticket" value="fixture"></form>` });
    if (site.childHtml && request.url() === appleOrigin + '/return-frame') {
      return route.fulfill({ contentType: 'text/html', body: site.childHtml });
    }
    if (!request.url().endsWith(widgetPath)) return route.abort();
    return route.fulfill({ contentType: 'text/html', body: `
      <meta charset="utf-8"><main role="group">
        <button id="help">Help</button>
        <button id="${submitId}" ${explicitSubmit ? 'type="submit"' : ''}>${explicitSubmit ? 'Continue with Password' : '继续'}</button>
        ${explicitSubmit ? '' : '<div><div>'}
        <input id="user" name="username" autocomplete="username${outcome === 'native' ? '' : ' webauthn'}" required>
        ${explicitSubmit ? '' : '</div></div><button id="swp">通过 iPhone 登录</button>'}
        <div id="second" aria-hidden="true" style="height:0;overflow:hidden;pointer-events:none">
          <input id="password" type="password" name="password" autocomplete="current-password">
        </div>
        <div hidden id="challenge"><label>Verification code<input autocomplete="one-time-code"></label>
          <button id="verify">Verify</button><button id="cancel">Cancel</button></div>
        <p id="error" role="alert" hidden>Wrong password</p>
        <button hidden id="passkey">Sign in with a passkey</button>
      </main>
      <script>
        const get = id => document.getElementById(id);
        const finish = () => parent.document.getElementById("${callbackId}").submit();
        const advance = () => {
          if (get("second").hasAttribute("aria-hidden")) {
            get("user").hidden = ${outcome !== 'mixed'};
            get("second").removeAttribute("style");
            get("second").removeAttribute("aria-hidden");
            get("${submitId}").textContent = "${explicitSubmit ? 'Sign in' : '登录'}";
          } else if (${['challenge', 'cancel'].includes(outcome)}) {
            get("second").hidden = get("${submitId}").hidden = true;
            get("challenge").hidden = false;
          } else if (${outcome === 'retry'}) {
            if (get("error").hidden) {
              get("error").hidden = false;
              get("password").value = "";
            } else {
              get("error").hidden = true;
              finish();
            }
          } else if (${outcome === 'widget-error'}) {
            get("error").hidden = false;
          } else if (${outcome === 'passkey'}) {
            get("passkey").hidden = false;
          } else if (${outcome !== 'address' && !unrelated() && !outcome.startsWith('replaced-callback')}) finish();
        };
        get("${submitId}").onclick = advance;
        for (const id of ["user", "password"]) get(id).onkeydown = event => {
          if (event.key === "Enter") {
            event.preventDefault();
            advance();
          }
        };
        get("verify").onclick = get("cancel").onclick = get("passkey").onclick = finish;
      </script>` });
  });
  async function start(mode = 'success', diagnose = false) {
    outcome = mode;
    await run.page.bringToFront();
    await run.page.goto(parentUrl);
    run.saveFrames.clear();
    if (diagnose) await run.worker.evaluate(() => secretBoxLoginTrace.start());
    if (mode === 'old-session') await run.worker.evaluate(() => {
      const send = chrome.tabs.sendMessage;
      globalThis.appleResultReplies = [];
      chrome.tabs.sendMessage = (tab, message, ...args) => {
        const reply = send.call(chrome.tabs, tab, message, ...args);
        if (message.type === 'navigation-result') {
          reply.then((result) => appleResultReplies.push(result.state), () => {});
        }
        return reply;
      };
    });
    const widget = run.page.frameLocator('iframe[title="Account"]');
    await widget.locator('#help').click();
    return widget;
  }
  async function submit(widget, source = 'typed', password = applePassword, account = appleUser, gesture = 'click', shiftFocus = false) {
    for (const [id, value] of [['user', account], ['password', password]]) {
      const field = widget.locator('#' + id);
      await expect(field).toBeInViewport();
      const typed = source === 'typed' || (outcome === 'mixed' && id === 'password');
      if (typed) {
        await field.fill('');
        if (shiftFocus) await field.evaluate((input, length) => {
          // The page transfers focus during capture, before document listeners see the last edit.
          window.addEventListener('input', (event) => {
            if (event.target === input && event.isTrusted && input.value.length === length) {
              document.getElementById('sign-in').focus();
            }
          }, true);
        }, value.length);
        await field.pressSequentially(value);
        if (shiftFocus) await expect(widget.locator('#sign-in')).toBeFocused();
      }
      if (!typed && ['script', 'third-party', 'conflict', 'replaced-account'].includes(source)) {
        await field.evaluate((input, text) => {
          input.value = text;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }, value);
      }
      await expect.poll(() => field.evaluate((input, text) => input.value === text, value),
        { message: 'Expected ' + source + ' fill for ' + id }).toBe(true);
      expect(await field.evaluate((input) => input.matches(':autofill'))).toBe(source === 'native');
      if (outcome === 'mixed' && id === 'password') await expect(widget.locator('#user')).toBeVisible();
      const button = widget.locator('#' + submitId);
      if (id === 'password' && source === 'replaced-account') {
        await widget.locator('#user').evaluate((user) => { user.value = 'different@example.test'; });
      }
      if (id === 'password' && source === 'conflict') {
        // Two account controls conflict even though the original advance remains valid.
        await widget.locator('#user').evaluate((user) => {
          user.insertAdjacentHTML('afterend', '<input hidden autocomplete="username" value="different@example.test">');
        });
      }
      if (source === 'script') await button.evaluate((element) => element.click());
      else if (gesture === 'enter') await field.press('Enter');
      else await button.click();
    }
    if (unrelated() || outcome.startsWith('replaced-callback')) {
      await expect.poll(async () => (await run.tracked())?.input).toBe(false);
      // Replace the declared action after the original interaction, or submit
      // a different form to the same endpoint for an unrelated page action.
      await run.page.evaluate(({ callbackId, action, other }) => {
        const form = document.getElementById(callbackId);
        if (other) {
          const another = form.cloneNode(true);
          another.removeAttribute('id');
          document.body.append(another);
          another.submit();
        } else {
          form.action = action;
          form.submit();
        }
      }, { callbackId, action: callback(), other: outcome === 'unrelated' });
    }
  }
  async function result() {
    const failed = ['failed', 'old-session'].includes(outcome);
    await expect(run.page).toHaveURL(unrelated() ? 'https://developer.apple.com/news/' :
      failed ? appleAccount + '?failed' : appleAccount);
    if (site.resultHtml) await run.page.waitForLoadState();
    else await expect(run.page.getByText(failed ? 'Login failed' : outcome === 'neutral' ? 'Loading account' : 'Sign out')).toBeVisible();
  }
  const accessibility = async () => (await cdp.send('Accessibility.getFullAXTree')).nodes.filter((node) => !node.ignored);
  const reminders = async () => (await accessibility()).filter((node) => node.role.value === 'complementary' && node.name.value === '密匣').length;
  async function quiet() {
    await noSave(run);
    expect(run.saveFrames.size).toBe(0);
    expect(await reminders()).toBe(0);
  }
  async function offer(update = false) {
    const hint = await run.waitForHint(saveTitle, appleUser);
    await expect(hint.getByText(appleOrigin, { exact: true })).toBeVisible();
    await expect(hint.getByRole('button', { name: update ? '更新密码' : '保存登录信息' })).toBeVisible();
    await expectHintCount(run, saveTitle, 1);
    expect(await reminders()).toBe(0);
    return hint;
  }
  const items = async () => (await run.ask({ type: 'items' })).items;
  const initial = await items();
  async function save() {
    const hint = await offer();
    expect(await items()).toEqual(initial);
    await hint.getByRole('button', { name: '保存登录信息' }).click();
    await expect(hint.getByText('已加密保存')).toBeVisible();
    const saved = (await items()).filter((item) => item.account === appleUser);
    expect(saved).toHaveLength(1);
    const itemId = saved[0].id;
    const detail = async () => (await run.ask({ type: 'detail', itemId })).secret;
    const secret = await detail();
    expect(secret.url).toBe(appleOrigin);
    expect(secret.password === applePassword).toBe(true);
    await closeSave(hint);
    return detail;
  }
  return { start, submit, result, quiet, offer, save, accessibility, reminders, items, initial };
}

const alternateWidget = { appleOrigin: 'https://auth.example.org', appleEntry: 'https://auth.example.org/finish',
  parent: 'https://auth.example.org/portal/start', widget: '/access', submit: 'advance-now',
  callback: 'return-token', appleAccount: 'https://service.example.org/profile' };

const renderedAccount = '<main><h1>Projects</h1><button>Preferences</button></main>';
const verificationStep = '<label>Verification code<input autocomplete="one-time-code"></label>';
const returnedLogin = '<form><input autocomplete="username"><input type="password" autocomplete="current-password"></form>';
const returnFrame = '<iframe src="' + appleOrigin + '/return-frame"></iframe>';

async function widgetResult(run, resultHtml, options = {}, source = 'typed') {
  await run.unlock();
  const fixture = await appleFixture(run, false, { ...widgetSite, resultHtml, ...options });
  await fixture.submit(await fixture.start('success', true), source);
  await fixture.result();
  return fixture;
}

async function resultTrace(run, expected, timeout = 9000) {
  const read = () => run.worker.evaluate(() => secretBoxLoginTrace.read().events);
  await expect.poll(async () => (await read()).map(({ code }) => code), {
    timeout, intervals: timeout > 100_000 ? [5000] : [100, 250, 500],
  }).toEqual(expect.arrayContaining(expected));
  checkAppleTrace(await read());
}

async function unchangedResult(run, fixture) {
  // Wait beyond the initial document settling window even for negative cases.
  await run.page.waitForTimeout(1200);
  await fixture.quiet();
  expect(await fixture.items()).toEqual(fixture.initial);
}

browserTest('RE01 RE03 an expired result observer cannot resume a completed callback', async ({ run }) => {
  test.setTimeout(180_000);
  const fixture = await widgetResult(run, '<main aria-busy="true">Projects</main>');
  await resultTrace(run, ['parent-post', 'result-waiting-document', 'result-observation-expired'], 145_000);
  await run.page.locator('main').evaluate((main) => main.removeAttribute('aria-busy'));
  await unchangedResult(run, fixture);
});

for (const [name, site, html] of [
  ['closed menu', { ...widgetSite, parent: appleEntry + '.html' },
    renderedAccount + '<button aria-expanded="false" onclick="this.setAttribute(\'aria-expanded\', \'true\'); this.nextElementSibling.hidden = false">Menu</button>' +
      '<nav hidden><a href="/leave">Sign out</a></nav>'],
  ['no auth controls', alternateWidget, renderedAccount],
]) {
  browserTest('RE02 inferred result saves and updates at the original origin / ' + name, async ({ run }) => {
    const fixture = await widgetResult(run, html, site);
    await expect(run.page.getByText('Sign out')).not.toBeVisible();
    const detail = await fixture.save();
    await resultTrace(run, ['login-attempt-consumed', 'parent-post', 'result-confirmed', 'save-panel-opened']);
    if (name === 'closed menu') {
      await expect(run.page.getByRole('button', { name: 'Menu' })).toHaveAttribute('aria-expanded', 'false');
      await expect(run.page.locator('nav[hidden] a')).toHaveText('Sign out');
    }
    const before = await fixture.items();
    const replacement = 'fixture-widget-replacement';
    await fixture.submit(await fixture.start(), 'typed', replacement);
    await fixture.result();
    const hint = await fixture.offer(true);
    expect(await fixture.items()).toEqual(before);
    expect((await detail()).password === applePassword).toBe(true);
    await hint.getByRole('button', { name: '更新密码' }).click();
    await expect(hint.getByText('密码已更新')).toBeVisible();
    const updated = await detail();
    expect(updated.url).toBe(site.appleOrigin);
    expect(updated.password === replacement).toBe(true);
    const ids = (items) => items.filter((item) => item.account === appleUser).map((item) => item.id);
    expect(ids(await fixture.items())).toEqual(ids(before));
    await closeSave(hint);
    await run.page.reload();
    await noSave(run);
    expect(run.saveFrames.size).toBe(1);
  });
}

browserTest('RE01 RE02 RE03 rendering and verification delay a marked result until both finish', async ({ run }) => {
  const fixture = await widgetResult(run, '<main>Loading account</main>');
  await resultTrace(run, ['result-waiting-document']);
  await unchangedResult(run, fixture);
  await run.page.evaluate((html) => { document.body.innerHTML = html; }, verificationStep + authenticated);
  await resultTrace(run, ['result-waiting-verification']);
  await unchangedResult(run, fixture);
  await run.worker.evaluate(() => secretBoxLoginTrace.stop());
  await run.page.locator('label').evaluate((label) => label.remove());
  await fixture.save();
  expect(await run.worker.evaluate(() => secretBoxLoginTrace.read())).toEqual({ active: false, events: [] });
});

browserTest('RE01 RE02 retry an unavailable child without a parent mutation', async ({ run }) => {
  await run.worker.evaluate(() => {
    const send = chrome.tabs.sendMessage;
    globalThis.deferWidgetReply = true;
    chrome.tabs.sendMessage = (tab, message, ...args) => message.type === 'reloaded-login-form' && deferWidgetReply
      ? Promise.reject(new Error('fixture-child-not-ready')) : send.call(chrome.tabs, tab, message, ...args);
  });
  const fixture = await widgetResult(run, renderedAccount + returnFrame, { childHtml: '<p>Help</p>' });
  await resultTrace(run, ['result-waiting-child']);
  await unchangedResult(run, fixture);
  await run.worker.evaluate(() => { globalThis.deferWidgetReply = false; });
  await fixture.save();
});

for (const [name, html, options, expected] of [
  ['hidden template', '<main hidden>Projects<a href="/leave">Sign out</a></main>', {}, 'result-waiting-document'],
  ['unfinished callback', renderedAccount, { appleAccount: appleAccount + '?state=fixture&code=test' }, 'result-awaiting-auth-evidence'],
  ['HTTP failure', authenticated, { resultStatus: 503 }],
  ['page failure', authenticated + '<p role="alert">Login failed</p>', {}, 'result-failed'],
  ['signed out', renderedAccount + '<p role="status">Signed out</p>', {}, 'result-failed'],
  ['login on result', renderedAccount + returnedLogin, {}, 'result-waiting-login-form'],
  ['login in child', renderedAccount + returnFrame, { childHtml: returnedLogin }, 'result-waiting-login-form'],
  ['challenge in child', authenticated + returnFrame, { childHtml: verificationStep }, 'result-waiting-child'],
  ['verification heading in child', renderedAccount + returnFrame,
    { childHtml: '<h1>Verify your identity</h1>' }, 'result-waiting-child'],
  ['failure message in child', renderedAccount + returnFrame,
    { childHtml: '<p role="alert">Login failed</p>' }, 'result-failed'],
]) {
  browserTest('RE03 rejects ' + name, async ({ run }) => {
    const fixture = await widgetResult(run, html, options);
    if (expected) await resultTrace(run, ['parent-post', expected]);
    await unchangedResult(run, fixture);
  });
}

browserTest('RE03 a new document cannot reuse a pending result', async ({ run }) => {
  const fixture = await widgetResult(run, '<main>Loading account</main>');
  await resultTrace(run, ['result-waiting-document']);
  await run.page.reload();
  await run.page.evaluate((html) => { document.body.innerHTML = html; }, authenticated);
  await unchangedResult(run, fixture);
});

browserTest('RE03 DV01 an unmarked fill with an associated parent POST can use a rendered return', async ({ run }) => {
  const fixture = await widgetResult(run, renderedAccount, {}, 'third-party');
  await resultTrace(run, ['login-attempt-consumed', 'parent-post', 'result-confirmed', 'save-panel-opened']);
  await fixture.save();
  await run.page.reload();
  await noSave(run);
  expect(run.saveFrames.size).toBe(1);
});

browserTest('RE03 DV04 an unresolved callback cannot use the rendered result alone', async ({ run }) => {
  const fixture = await widgetResult(run, renderedAccount,
    { appleAccount: appleAccount + '?state=fixture&code=pending' }, 'third-party');
  await resultTrace(run, ['parent-post', 'result-awaiting-auth-evidence']);
  await unchangedResult(run, fixture);
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
});

browserTest('RE03 confirmation rechecks the inferred result before writing', async ({ run }) => {
  const fixture = await widgetResult(run, renderedAccount);
  const hint = await fixture.offer();
  await run.page.evaluate((html) => { document.body.innerHTML = html; }, verificationStep);
  await hint.getByRole('button', { name: '保存登录信息' }).click();
  await expect.poll(async () => saveClosed(hint) || await hint.getByText(/已变化|已失效/).isVisible().catch(() => false)).toBe(true);
  expect(await fixture.items()).toEqual(fixture.initial);
});

for (const [name, site] of [
  ['original', widgetSite],
  ['html', { ...widgetSite, parent: appleEntry + '.html' }],
  ['alternate', alternateWidget],
]) {
  browserTest('PM01 split login is independent of the site and controls / ' + name, async ({ run }) => {
    await run.unlock();
    const fixture = await appleFixture(run, false, site);
    await fixture.submit(await fixture.start('success', true));
    await fixture.result();
    await fixture.save();
    const { events } = await run.worker.evaluate(() => secretBoxLoginTrace.read());
    checkAppleTrace(events);
    expect(events.map(({ code }) => code)).toEqual(expect.arrayContaining([
      'login-username-edit-verified', 'login-password-edit-verified', 'login-attempt-created', 'login-attempt-consumed',
    ]));
  });
}

test('PM01 runtime uses no Apple login routing constants', async () => {
  for (const name of ['content', 'background', 'protocol', 'login-navigation']) {
    const source = await readFile(resolve(root, 'extension', name + '.ts'), 'utf8');
    expect(source).not.toMatch(/apple\.com|appleauth|idmswebauth|callBackForm|appleWidget|appleAttempt/i);
  }
});

browserTest('PM03 PM06 a cancelled split login releases its group for an ordinary login', async ({ run }) => {
  await run.unlock();
  const fixture = await appleFixture(run);
  const widget = await fixture.start('address', true);
  const codes = () => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code));
  await widget.locator('#user').pressSequentially(appleUser);
  await widget.locator('#sign-in').click();
  await expect.poll(codes).toContain('login-username-advanced');
  await widget.locator('#cancel').evaluate((button) => {
    button.parentElement.hidden = false;
    button.onclick = () => {
      const region = button.closest('[role=group]');
      region.innerHTML = '<input autocomplete="username" id="new-user">' +
        '<input autocomplete="current-password" type="password" id="new-password">' +
        '<button id="new-submit">Sign in</button>';
      region.querySelector('button').onclick = () => parent.document.getElementById('callBackForm').submit();
    };
  });
  await widget.locator('#cancel').click();
  await fixture.quiet();
  const account = 'ordinary@example.test';
  const password = 'ordinary-fixture-password';
  await widget.locator('#new-user').pressSequentially(account);
  await widget.locator('#new-password').pressSequentially(password);
  await widget.locator('#new-submit').click();
  await fixture.result();
  const hint = await run.waitForHint(saveTitle, account);
  await expectHintCount(run, saveTitle, 1);
  await expect(hint.locator('main')).not.toContainText(appleUser);
  expect(await codes()).not.toContain('login-reminder-pending');
  expect(await fixture.reminders()).toBe(0);
  expect(await fixture.items()).toEqual(fixture.initial);
  await hint.getByRole('button', { name: '保存登录信息' }).click();
  await expect(hint.getByText('已加密保存')).toBeVisible();
  const saved = (await fixture.items()).filter((item) => item.account === account);
  expect(saved).toHaveLength(1);
  const secret = (await run.ask({ type: 'detail', itemId: saved[0].id })).secret;
  expect(secret.url).toBe(appleOrigin);
  expect(secret.password === password).toBe(true);
});

browserTest('PM03 a replacement frame cannot complete the original submission', async ({ run }) => {
  await run.unlock();
  const fixture = await appleFixture(run);
  const widget = await fixture.start('address');
  await fixture.submit(widget);
  await expect.poll(async () => (await run.tracked())?.input).toBe(false);
  await run.page.locator('iframe[title="Account"]').evaluate((frame) => frame.replaceWith(frame.cloneNode(true)));
  await widget.locator('#help').click();
  await run.page.evaluate(() => document.getElementById('callBackForm').submit());
  await fixture.result();
  await fixture.quiet();
  expect(await fixture.items()).toEqual(fixture.initial);
});

browserTest('PM03 expired callback never creates a prompt', async ({ run }) => {
  test.setTimeout(180_000);
  await run.unlock();
  const fixture = await appleFixture(run);
  const widget = await fixture.start('address', true);
  await fixture.submit(widget, 'third-party');
  await expect.poll(() => run.tracked()).toMatchObject({ input: false, unmarkedLogin: true });
  // Page clock emulation does not advance the isolated content script or worker.
  await expect.poll(() => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code)),
    { timeout: 140_000, intervals: [5000] }).toContain('login-attempt-expired');
  await run.page.evaluate(() => document.getElementById('callBackForm').submit());
  await fixture.result();
  await fixture.quiet();
  expect(await fixture.items()).toEqual(fixture.initial);
});

browserTest('APPLE-01 an authenticated developer return offers only the submitted Apple ID', async ({ run }) => {
  await run.unlock();
  const apple = await appleFixture(run, true);
  await apple.submit(await apple.start());
  await apple.result();
  await apple.save();
});

for (const source of ['typed', 'third-party']) {
  browserTest('DV03 retries just the password after a failed split login / ' + source, async ({ run }) => {
    await run.unlock();
    const apple = await appleFixture(run);
    const widget = await apple.start('retry', true);
    await apple.submit(widget, source, 'fixture-wrong-password');
    await expect(widget.getByRole('alert')).toHaveText('Wrong password');
    await resultTrace(run, ['login-attempt-invalidated', 'submission-discarded']);
    await apple.quiet();
    expect(await apple.items()).toEqual(apple.initial);
    expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
    await expect(widget.locator('#user')).toBeHidden();
    await widget.locator('#password').pressSequentially(applePassword);
    await widget.locator('#password').press('Enter');
    await apple.result();
    await apple.save();
    await resultTrace(run, ['login-attempt-consumed', 'parent-post', 'result-confirmed']);
  });
}

browserTest('DV04 a third-party split login waits for verification and rejects a cancelled code', async ({ run }) => {
  await run.unlock();
  const apple = await appleFixture(run);
  const widget = await apple.start('cancel');
  await apple.submit(widget, 'third-party');
  await widget.locator('[autocomplete="one-time-code"]').fill('973021');
  await apple.quiet();
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await widget.locator('#cancel').click();
  await apple.result();
  await unchangedResult(run, apple);
});

browserTest('DV05 revoked access prevents confirmation of a third-party login', async ({ run }) => {
  const apple = await widgetResult(run, authenticated, {}, 'third-party');
  const hint = await apple.offer();
  await run.worker.evaluate((origin) => {
    const contains = chrome.permissions.contains;
    chrome.permissions.contains = (request, ...args) => request.origins?.includes(origin + '/*')
      ? Promise.resolve(false) : contains.call(chrome.permissions, request, ...args);
  }, appleOrigin);
  await hint.getByRole('button', { name: '保存登录信息' }).click();
  await expect.poll(async () => saveClosed(hint) || await hint.getByText(/已变化|已失效|权限|授权/).isVisible().catch(() => false)).toBe(true);
  expect(await apple.items()).toEqual(apple.initial);
});

browserTest('APPLE-02 waits for verification and preserves the submitted credentials', async ({ run }) => {
  await run.unlock();
  const apple = await appleFixture(run, true);
  const widget = await apple.start('challenge');
  await apple.submit(widget);
  await expect(widget.locator('#challenge')).toBeVisible();
  await apple.quiet();
  expect(await apple.items()).toEqual(apple.initial);
  await widget.locator('#verify').click();
  await apple.result();
  await apple.save();
});

for (const mode of ['failed', 'cancel', 'address', 'unrelated', 'replaced-callback', 'replaced-callback-news', 'revoked']) {
  browserTest('APPLE-03 no save after ' + mode, async ({ run }) => {
    await run.unlock();
    const apple = await appleFixture(run);
    const widget = await apple.start(mode);
    if (mode === 'revoked') {
      await run.worker.evaluate((origin) => {
        const contains = chrome.permissions.contains;
        chrome.permissions.contains = (request, ...args) => request.origins?.includes(origin + '/*')
          ? Promise.resolve(false) : contains.call(chrome.permissions, request, ...args);
      }, appleOrigin);
    }
    await apple.submit(widget);
    if (mode === 'cancel') await widget.locator('#cancel').click();
    if (mode === 'address') await run.page.goto(appleAccount);
    await apple.result();
    await apple.quiet();
    expect(await apple.items()).toEqual(apple.initial);
  });
}

async function blockAppleSaves(run) {
  const { binding } = await run.ask({ type: 'state' });
  const key = 'save-prompt:' + binding.bindingId + ':' + createHash('sha256').update(appleOrigin).digest('base64');
  await run.worker.evaluate((key) => chrome.storage.local.set({ [key]: { blocked: true } }), key);
}

browserTest('APPLE-04 repeated submission, dismissed update and blocked site leave the original item intact', async ({ run }) => {
  test.setTimeout(75_000);
  await run.unlock();
  const apple = await appleFixture(run);
  await apple.submit(await apple.start());
  await apple.result();
  const detail = await apple.save();
  const before = await apple.items();
  await apple.submit(await apple.start('success', true));
  await apple.result();
  const repeat = await apple.offer(true);
  await repeat.getByRole('button', { name: '关闭' }).click();
  await expect.poll(() => saveClosed(repeat)).toBe(true);
  await noSave(run);
  await apple.submit(await apple.start(), 'typed', 'fixture-replacement');
  await apple.result();
  const hint = await apple.offer(true);
  await hint.getByRole('button', { name: '关闭' }).click();
  await expect.poll(() => saveClosed(hint)).toBe(true);
  await blockAppleSaves(run);
  // "Never save" applies to new logins, independently of the existing-account update above.
  await apple.submit(await apple.start(), 'typed', 'fixture-replacement', 'another-fixture@example.test');
  await apple.result();
  await apple.quiet();
  await apple.submit(await apple.start(), 'third-party');
  await apple.result();
  await run.page.waitForTimeout(5600);
  await apple.quiet();
  expect(await apple.items()).toEqual(before);
  expect((await detail()).password === applePassword).toBe(true);
});

for (const [id, gesture] of [['AD06', 'click'], ['AD06', 'enter'], ['MA02', 'click'], ['MA02', 'enter']]) {
  const shiftFocus = id === 'MA02';
  browserTest(id + ' manual ' + gesture + (shiftFocus ? ' after focus transfer' : '') +
    ' saves once and updates the same item after verification', async ({ run }) => {
    test.setTimeout(60_000);
    await run.unlock();
    const apple = await appleFixture(run);
    const first = await apple.start();
    expect(await first.locator('#sign-in').evaluate((button) =>
      !button.hasAttribute('type') && button.type === 'submit' && !button.form)).toBe(true);
    expect(await first.locator('#user').evaluate((user) => !user.parentElement.querySelector('#password'))).toBe(true);
    await apple.submit(first, 'typed', applePassword, appleUser, gesture, shiftFocus);
    await apple.result();
    const detail = await apple.save();
    expect(run.saveFrames.size).toBe(1);
    const original = await apple.items();
    const replacement = 'different-fixture-password';
    const challenge = await apple.start('challenge');
    await apple.submit(challenge, 'typed', replacement, appleUser, gesture, shiftFocus);
    await expect(challenge.locator('#verify')).toBeVisible();
    const unchanged = async () => {
      expect(await apple.items()).toEqual(original);
      expect((await detail()).password === applePassword).toBe(true);
    };
    await apple.quiet();
    await unchanged();
    await challenge.locator('#verify').click();
    await apple.result();
    const hint = await apple.offer(true);
    await unchanged();
    await hint.getByRole('button', { name: '更新密码' }).click();
    await expect(hint.getByText('密码已更新')).toBeVisible();
    const ids = (items) => items.filter((item) => item.account === appleUser).map((item) => item.id);
    expect(ids(await apple.items())).toEqual(ids(original));
    const updated = await detail();
    expect(updated.url).toBe(appleOrigin);
    expect(updated.password === replacement).toBe(true);
    await closeSave(hint);
    expect(run.saveFrames.size).toBe(1);
  });
}

browserTest.describe('Apple Chrome password autofill', () => {
  browserTest.use({ nativePasswords: true });
  browserTest('APPLE-06 Chrome fills both steps of the Apple widget', async ({ run }) => {
    test.setTimeout(60_000);
    await run.unlock();
    await seedNativeAccount(run.context, appleOrigin, appleUser, applePassword);
    const apple = await appleFixture(run);
    // Exercise Chrome's password manager without the conditional passkey chooser.
    await apple.submit(await apple.start('native'), 'native');
    await apple.result();
    await apple.save();
  });
});

for (const mode of ['success', 'mixed', 'conflict', 'replaced-account', 'script', 'failed', 'address', 'cancel', 'widget-error', 'passkey', 'old-session', 'unrelated']) {
  browserTest('APPLE-07 unmarked fill and ' + mode, async ({ run }) => {
    await run.unlock();
    const apple = await appleFixture(run);
    const widget = await apple.start(mode, mode === 'mixed' || mode === 'success');
    if (mode === 'conflict') await run.worker.evaluate((values) => {
      globalThis.appleMessages = { sawCallback: false, sawCredentials: false };
      chrome.runtime.onMessage.addListener((message, sender) => {
        if (!sender.tab) return;
        if (message.type === 'site-script-navigation' && message.parentPost?.widget) appleMessages.sawCallback = true;
        if (message.type === 'site-submit' || values.some((value) => JSON.stringify(message).includes(value))) {
          appleMessages.sawCredentials = true;
        }
      });
    }, [appleUser, applePassword, 'different@example.test']);
    await apple.submit(widget, ['script', 'conflict', 'replaced-account'].includes(mode) ? mode : 'third-party');
    if (mode === 'cancel') await widget.locator('#cancel').click();
    if (mode === 'address') await run.page.goto(appleAccount);
    if (mode === 'widget-error') {
      await expect(widget.getByRole('alert')).toBeVisible();
      await expect(widget.getByRole('alert')).toHaveText('Wrong password');
      // Remove the error before a later callback to distinguish invalidation from a point-in-time check.
      await widget.locator('#error').evaluate((error) => { error.hidden = true; });
      await run.page.evaluate(() => document.querySelector('#callBackForm').submit());
    }
    if (mode === 'passkey') await widget.locator('#passkey').click();
    await apple.result();
    if (mode === 'old-session') {
      const replies = () => run.worker.evaluate(() => appleResultReplies);
      await expect.poll(replies).toContain('failure');
      const observed = await replies();
      await run.page.evaluate((html) => { document.body.innerHTML = html; }, authenticated);
      await expect(run.page.getByText('Sign out')).toBeVisible();
      await run.page.waitForTimeout(5600);
      expect(await replies()).toEqual(observed);
    } else if (mode === 'success' || mode === 'mixed') {
      await resultTrace(run, ['login-username-edit-missing', 'login-username-advanced',
        mode === 'mixed' ? 'login-password-edit-verified' : 'login-password-edit-missing',
        'login-submitted', 'parent-post', 'result-confirmed']);
      const hint = await apple.offer();
      await expect(hint.locator('main')).not.toContainText(applePassword);
      await hint.getByRole('button', { name: '忽略' }).click();
      await expect.poll(() => saveClosed(hint)).toBe(true);
      await noSave(run);
      expect(run.saveFrames.size).toBe(1);
      expect(await apple.items()).toEqual(apple.initial);
      return;
    } else if (mode === 'conflict') {
      await expect.poll(apple.reminders, { timeout: 7000 }).toBe(1);
      expect(await run.worker.evaluate(() => appleMessages))
        .toEqual({ sawCallback: true, sawCredentials: false });
      await noSave(run);
      expect(await apple.reminders()).toBe(1);
      const tree = await apple.accessibility();
      const text = tree.map((node) => node.name.value).join(' ');
      expect(text.includes('手动添加 idmsa.apple.com')).toBe(true);
      expect(tree.filter((node) => node.role.value === 'button').map((node) => node.name.value)).toEqual(['关闭']);
      for (const value of [appleUser, applePassword, 'different@example.test']) expect(JSON.stringify(tree).includes(value)).toBe(false);
      await run.page.keyboard.press('Tab');
      await run.page.keyboard.press('Tab');
      await run.page.keyboard.press('Enter');
      await expect.poll(apple.reminders).toBe(0);
    } else {
      await run.page.waitForTimeout(5600);
    }
    await apple.quiet();
    expect(await apple.items()).toEqual(apple.initial);
  });
}

function checkAppleTrace(events) {
  const codes = new Set([
    'trace-started', 'page-monitor-binding-required', 'page-monitor-ready', 'page-monitor-unavailable',
    'page-monitor-document-unavailable', 'page-monitor-ancestor-unavailable', 'page-monitor-inactive-document',
    'login-control-unmatched', 'login-username-advanced', 'login-username-source-unverified',
    'login-widget-recognized', 'login-widget-parent-mismatch', 'login-widget-context-changed',
    'login-username-edit-verified', 'login-password-edit-verified', 'login-username-step-missing',
    'login-username-edit-missing', 'login-password-edit-missing', 'login-password-edit-changed',
    'login-attempt-existing', 'login-attempt-hidden', 'login-attempt-created',
    'login-attempt-invalidated', 'login-attempt-expired', 'login-attempt-consumed',
    'login-callback-frame-missing',
    'login-username-fill-unobserved', 'login-password-fill-unobserved',
    'login-username-fill-ineligible', 'login-password-fill-ineligible', 'parent-post',
    'login-password-source-unverified', 'login-widget-submitting', 'login-submitted', 'submission-staged',
    'login-reminder-pending', 'login-reminder-shown', 'login-fields-rejected',
    'login-callback-mismatch', 'login-callback-attempt-missing',
    'navigation-source-cleanup-deferred', 'navigation-observed', 'navigation-form-associated',
    'navigation-script-associated', 'navigation-association-rejected', 'navigation-without-candidate',
    'navigation-source-unmatched', 'navigation-top-origin-changed', 'navigation-association-lost',
    'result-awaiting-auth-evidence', 'result-document-unreachable', 'login-reminder-not-shown',
    'result-confirmed', 'result-waiting', 'frame-exit-confirmation-started', 'save-hint-created',
    'result-waiting-document', 'result-waiting-verification', 'result-waiting-login-form',
    'result-waiting-child', 'result-observation-expired', 'result-failed', 'result-interrupted', 'candidate-expired',
    'popup-window-requested', 'popup-window-opened', 'popup-view-started', 'popup-rendered',
    'save-panel-requested', 'save-panel-opened', 'save-panel-inactive',
    'save-prompt-suppressed', 'submission-discarded',
    'confirmation-failed', 'credentials-duplicate', 'destination-dom-ready', 'login-action-ambiguous',
    'login-autofill-unmatched', 'login-callback-rejected', 'login-form-unmatched', 'login-group-unmatched',
    'login-password-empty', 'login-password-fill-confirmed', 'login-password-fill-invalidated', 'login-password-fill-mismatch',
    'login-password-target-mismatch', 'login-password-unavailable', 'login-reminder-expired', 'login-reminder-superseded',
    'login-username-ambiguous', 'login-username-empty', 'login-username-fill-confirmed', 'login-username-fill-invalidated',
    'login-username-fill-mismatch', 'login-username-invalid', 'login-username-unavailable', 'navigation-continuation-browser-initiated',
    'navigation-continuation-origin-unmatched', 'navigation-continuation-start-unmatched', 'navigation-continuation-transition-unmatched', 'navigation-failed',
    'navigation-observation-aborted', 'navigation-observation-unsupported', 'parent-reload-result-transferred', 'popup-open-failed',
    'popup-view-failed', 'renderer-reload-aborted', 'renderer-reload-observed', 'result-signed-in-signal',
    'result-site-unavailable', 'result-waiting-document-ready', 'save-offer-cancelled', 'save-offer-candidate-changed',
    'save-offer-dom-ready', 'save-offer-failed', 'save-offer-interruption-rechecked', 'save-offer-link-unproven',
    'save-offer-location-unavailable', 'save-offer-ready', 'save-offer-retry-pending', 'save-offer-site-unavailable',
    'save-offer-submitter-unavailable', 'save-offer-target-unavailable', 'submission-document-rejected', 'submission-frame-rejected',
    'submission-site-rejected', 'submission-storage-failed', 'submission-storage-rejected', 'unmarked-login-staged',
  ]);
  expect(events[0].code).toBe('trace-started');
  for (const event of events) {
    expect(event).toEqual({ ms: expect.any(Number), code: expect.any(String) });
    expect(codes).toContain(event.code);
    expect(event.ms).toBeGreaterThanOrEqual(0);
    expect(event.ms).toBeLessThan(180_000);
  }
}

for (const mode of ['mismatch', 'missing', 'existing', 'hidden', 'switch']) {
  browserTest('MA01 trace for ' + mode + (mode === 'switch' ? ' rejects MA03 stale callback' : ''), async ({ run }) => {
    await run.unlock();
    const apple = await appleFixture(run);
    const widget = await apple.start('address');
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read());
    const codes = async () => (await trace()).events.map(({ code }) => code);
    await expect.poll(codes).toContain('page-monitor-ready');
    const user = widget.locator('#user');
    const password = widget.locator('#password');
    const expected = ['login-widget-recognized'];
    if (mode === 'mismatch') {
      await user.pressSequentially(appleUser);
      expect(await user.evaluate((input) => input.matches(':autofill'))).toBe(false);
      await user.press('Enter');
      await password.pressSequentially(applePassword);
      expect(await password.evaluate((input) => input.matches(':autofill'))).toBe(false);
      await password.evaluate(() => history.pushState(null, '', '/other-widget'));
      await password.press('Enter');
      await run.page.evaluate(() => document.getElementById('callBackForm').submit());
      await apple.result();
      expected.push('login-widget-context-changed', 'login-callback-attempt-missing', 'navigation-without-candidate');
    } else if (mode === 'missing') {
      await apple.submit(widget, 'third-party');
      expected.push('login-username-edit-missing', 'login-username-advanced', 'login-password-edit-missing',
        'login-attempt-created', 'login-submitted', 'submission-staged');
    } else if (mode === 'hidden') {
      await user.pressSequentially(appleUser);
      await user.press('Enter');
      await password.pressSequentially(applePassword);
      // Chromium tracks focus overrides per CDP session. Release Playwright's own
      // override before switching tabs so the widget sees the browser's real visibility.
      const cdp = run.page._connection.toImpl(run.page).delegate._mainFrameSession._client;
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
      await run.page.bringToFront();
      await expect.poll(() => password.evaluate(() => document.visibilityState)).toBe('visible');
      await run.worker.evaluate(async () => {
        const [login] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        await chrome.tabs.create({ windowId: login.windowId, url: 'about:blank', active: true });
      });
      await expect.poll(() => password.evaluate(() => document.visibilityState)).toBe('hidden');
      await run.page.keyboard.press('Enter');
      expected.push('login-username-advanced', 'login-password-edit-verified', 'login-attempt-hidden');
      await expect.poll(codes).toContain('login-attempt-hidden');
      await run.page.bringToFront();
    } else {
      await apple.submit(widget);
      expected.push('login-username-edit-verified', 'login-username-advanced', 'login-password-edit-verified',
        'login-attempt-created', 'login-submitted');
      if (mode === 'existing') {
        await password.press('Enter');
        expected.push('login-attempt-existing', 'login-attempt-invalidated', 'submission-discarded',
          'login-username-step-missing', 'login-reminder-pending');
        await expect.poll(codes).toContain('login-reminder-pending');
        await run.page.evaluate(() => document.getElementById('callBackForm').submit());
        await apple.result();
        await expect.poll(apple.reminders, { timeout: 7000 }).toBe(1);
        expected.push('login-attempt-consumed', 'login-reminder-shown');
      } else {
        await expect.poll(codes).toContain('submission-staged');
        await user.evaluate((input) => { input.hidden = false; });
        await user.selectText();
        await user.pressSequentially('other@example.test');
        await expect(user).toHaveValue('other@example.test');
        await expect.poll(codes).toContain('submission-discarded');
        await run.page.evaluate(() => document.getElementById('callBackForm').submit());
        await apple.result();
        expected.push('login-attempt-invalidated', 'login-callback-attempt-missing', 'navigation-without-candidate');
      }
    }
    await expect.poll(async () => {
      const actual = await codes();
      return expected.filter((code) => !actual.includes(code));
    }).toEqual([]);
    if (mode === 'existing') {
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
      expect(await apple.reminders()).toBe(1);
      const tree = JSON.stringify(await apple.accessibility());
      for (const value of [appleUser, applePassword]) expect(tree.includes(value)).toBe(false);
    } else await apple.quiet();
    const { active, events } = await trace();
    expect(active).toBe(true);
    checkAppleTrace(events);
    const seen = events.map(({ code }) => code);
    if (mode === 'missing') expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
    if (mode === 'mismatch') expect(seen).toContain('login-username-advanced');
    if (mode === 'mismatch' || mode === 'hidden') expect(seen).not.toContain('login-attempt-created');
    if (mode !== 'existing') expect(seen).not.toContain('login-reminder-pending');
    if (mode === 'existing') {
      expect(seen.filter((code) => code === 'login-submitted')).toHaveLength(1);
      // The widget reports each code once per document, including attempt creation.
      const order = ['login-attempt-created', 'login-attempt-existing', 'login-attempt-invalidated',
        'login-reminder-pending', 'login-attempt-consumed', 'login-reminder-shown'];
      expect(seen.filter((code) => order.includes(code))).toEqual(order);
    } else expect(seen).not.toContain('login-attempt-consumed');
    await run.worker.evaluate(() => secretBoxLoginTrace.stop());
    await apple.start();
    expect(await trace()).toEqual({ active: false, events: [] });
    expect(await apple.items()).toEqual(apple.initial);
  });
}

for (const [mode, expected] of [
  ['control', ['login-control-unmatched']],
  ['replaced-callback', ['login-submitted', 'login-callback-mismatch']],
  ['neutral', ['login-submitted', 'parent-post', 'result-waiting-document']],
  ['blocked', ['login-submitted', 'result-confirmed', 'save-prompt-suppressed']],
  ['unreachable', ['login-reminder-pending', 'result-document-unreachable', 'login-reminder-not-shown']],
]) {
  browserTest('AD01 trace distinguishes ' + mode + ' and stops on demand', async ({ run }) => {
    await run.unlock();
    const apple = await appleFixture(run);
    if (mode === 'blocked') await blockAppleSaves(run);
    const widget = await apple.start(mode);
    const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read());
    expect(await trace()).toEqual({ active: false, events: [] });
    expect(await run.worker.evaluate(() => secretBoxLoginTrace.start())).toEqual({ durationSeconds: 180 });
    const codes = async () => (await trace()).events.map((event) => event.code);
    await expect.poll(codes).toContain('page-monitor-ready');
    if (mode === 'control') {
      await widget.locator('#sign-in').evaluate((button) => {
        button.type = 'button';
        button.setAttribute('aria-label', 'Help');
      });
      await widget.locator('#user').pressSequentially(appleUser);
      await widget.locator('#sign-in').click();
    } else {
      if (mode === 'unreachable') await run.worker.evaluate(() => {
        const send = chrome.tabs.sendMessage;
        chrome.tabs.sendMessage = (tab, message, ...args) => message.type === 'widget-manual-reminder'
          ? Promise.reject(new Error('fixture-delivery-error')) : send.call(chrome.tabs, tab, message, ...args);
      });
      await apple.submit(widget, mode === 'unreachable' ? 'conflict' : mode === 'neutral' ? 'third-party' : 'typed');
      await apple.result();
    }
    await expect.poll(codes, { timeout: 9000 }).toEqual(expect.arrayContaining(expected));
    await apple.quiet();
    const { active, events } = await trace();
    expect(active).toBe(true);
    checkAppleTrace(events);
    await run.worker.evaluate(() => secretBoxLoginTrace.stop());
    await apple.start();
    expect(await trace()).toEqual({ active: false, events: [] });
    expect(await apple.items()).toEqual(apple.initial);
  });
}

browserTest('APPLE-08 only a new connected login is observed and diagnostics stay redacted', async ({ run }) => {
  test.setTimeout(75_000);
  await run.unlock();
  const apple = await appleFixture(run);
  const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read().events);
  const codes = async () => (await trace()).map((event) => event.code);
  await run.ask({ type: 'unbind' });
  const unbound = await apple.start('success', true);
  await expect.poll(codes).toContain('page-monitor-binding-required');
  await apple.submit(unbound);
  await apple.result();
  expect(await codes()).not.toContain('login-submitted');
  const disconnected = await trace();
  expect(await run.tracked()).toBeUndefined();
  await run.ask({ type: 'bind', appOrigin });
  await run.unlock();
  await apple.quiet();
  await apple.submit(await apple.start('address', true), 'third-party');
  await expect.poll(codes).toEqual(expect.arrayContaining(['login-password-edit-missing', 'login-submitted']));
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  const unverified = await trace();
  await apple.submit(await apple.start('address', true));
  await expect.poll(codes).toContain('login-submitted');
  await run.page.goto(appleAccount);
  await apple.result();
  await expect.poll(async () => (await codes()).join(' ')).toContain('navigation-association-rejected');
  await apple.quiet();
  for (const events of [disconnected, unverified, await trace()]) checkAppleTrace(events);
  expect(await apple.items()).toEqual(apple.initial);
  await apple.submit(await apple.start());
  await apple.result();
  await apple.save();
});

async function installParentCallback(run) {
  await run.page.route(relatedSource + '/fixture-login?*', (route) => {
    const mode = new URL(route.request().url()).searchParams.get('outcome');
    const body = '<main id="user"><iframe title="Login" width="480" height="320" src="/widget"></iframe>' +
      '<iframe title="Sibling" src="/sibling"></iframe></main>' +
      '<form id="callBackForm" method="post" action="/callback/' + mode + '"><input type="hidden" name="ticket" value="fixture"></form>';
    return route.fulfill({ contentType: 'text/html', body });
  });
  await run.page.route(relatedSource + '/widget', (route) => route.fulfill({ contentType: 'text/html',
    body: '<main role="group">' + fields + '<button type="submit">Sign in</button><button type="button">Cancel</button></main>' }));
  await run.page.route(relatedSource + '/sibling', (route) => route.fulfill({ contentType: 'text/html',
    body: '<button onclick="parent.document.querySelector(\'#callBackForm\').submit()">Continue</button>' }));
  await run.page.route(relatedSource + '/callback/*', (route) => {
    const mode = new URL(route.request().url()).pathname.split('/').pop();
    if (route.request().method() !== 'POST') return route.fulfill({ status: 405 });
    if (mode === 'redirect' || mode === 'foreign') {
      const location = (mode === 'redirect' ? relatedTarget : otherOrigin) + '/callback-result';
      return route.fulfill({ status: 302, headers: { location } });
    }
    const body = mode === 'failed' ? '<p role="alert">Login failed</p>' :
      mode === 'neutral' ? '<h1>Other page</h1>' : mode === 'retry' ? authenticated + '<iframe src="/widget"></iframe>' : authenticated;
    return route.fulfill({ status: mode === 'http-error' ? 403 : 200, contentType: 'text/html', body });
  });
  // Playwright does not invoke route handlers again for redirected requests.
  const cdp = await run.context.newCDPSession(run.page);
  cdp.on('Fetch.requestPaused', ({ requestId }) => {
    void cdp.send('Fetch.fulfillRequest', { requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }], body: Buffer.from(authenticated).toString('base64') });
  });
  await cdp.send('Fetch.enable', { patterns: [relatedTarget, otherOrigin].map((origin) => ({ urlPattern: origin + '/callback-result' })) });
}

async function fillParentCallback(run, mode, account, password) {
  await run.load({ origin: relatedSource, style: 'parent-callback', outcome: mode });
  const widget = run.page.frameLocator('iframe[title="Login"]');
  await widget.locator('#user').fill(account);
  await widget.locator('#password').fill(password);
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true, source: { origin: relatedSource } });
  return widget;
}

browserTest('C01 saves and updates the widget origin across a hidden parent POST and related server return', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  await installParentCallback(run);
  const account = 'parent-callback-user';
  let itemId;
  for (const mode of ['same', 'redirect']) {
    const password = 'fixture-parent-' + mode;
    const widget = await fillParentCallback(run, mode, account, password);
    await widget.locator('main').evaluate((main) => {
      main.querySelector('button').onclick = () => main.ownerDocument.defaultView.parent.document.querySelector('#callBackForm').submit();
    });
    await widget.getByRole('button', { name: 'Sign in' }).click();
    await expect(run.page).toHaveURL(mode === 'same' ? relatedSource + '/callback/same' : relatedTarget + '/callback-result');
    await expect(run.page.getByText('Sign out')).toBeVisible();
    const hint = await run.waitForHint(saveTitle, account);
    await expect(hint.getByText(relatedSource, { exact: true })).toBeVisible();
    await expectHintCount(run, saveTitle, 1);
    const matching = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(await matching()).toHaveLength(itemId ? 1 : 0);
    if (itemId) expect((await run.ask({ type: 'detail', itemId })).secret.password).toBe('fixture-parent-same');
    await hint.getByRole('button', { name: itemId ? '更新密码' : '保存登录信息' }).click();
    await expect(hint.getByText(itemId ? '密码已更新' : '已加密保存')).toBeVisible();
    const items = await matching();
    expect(items).toHaveLength(1);
    itemId ??= items[0].id;
    expect(items[0].id).toBe(itemId);
    expect((await run.ask({ type: 'detail', itemId })).secret).toMatchObject({ url: relatedSource, password });
  }
});

browserTest('C02 rejects unrelated, interrupted, failed and unpermitted parent callbacks', async ({ run }) => {
  test.setTimeout(90_000);
  await run.unlock();
  await installParentCallback(run);
  const initial = (await run.ask({ type: 'items' })).items;
  for (const mode of ['refresh', 'history', 'unrelated', 'draft', 'sibling', 'cancel', 'http-error', 'failed', 'neutral', 'retry', 'foreign', 'revoked']) {
    await test.step(mode, async () => {
      if (mode === 'history') await run.page.goto(relatedSource + '/done');
      const widget = await fillParentCallback(run, mode, 'reject-parent-' + mode, 'fixture-rejected-password');
      if (mode !== 'draft') {
        await widget.getByRole('button', { name: 'Sign in' }).click();
        await expect.poll(() => run.tracked()).toMatchObject({ input: false, childEntry: expect.any(String) });
      }
      if (mode === 'refresh') await run.page.reload();
      else if (mode === 'history') {
        // BFCache restores a committed document without firing another load.
        await run.page.goBack({ waitUntil: 'commit' });
        await expect(run.page).toHaveURL(relatedSource + '/done');
        await noSave(run);
        await run.page.goForward({ waitUntil: 'commit' });
        await expect(run.page).toHaveURL(/outcome=history$/);
      } else if (mode === 'unrelated') {
        await run.page.evaluate(() => { location.href = '/done'; });
        await expect(run.page).toHaveURL(relatedSource + '/done');
      } else {
        if (mode === 'revoked') {
          await run.worker.evaluate((origin) => {
            const contains = chrome.permissions.contains;
            chrome.permissions.contains = (permissions, ...args) => permissions.origins?.includes(origin + '/*')
              ? Promise.resolve(false) : contains.call(chrome.permissions, permissions, ...args);
          }, relatedSource);
        }
        if (mode === 'cancel') await widget.getByRole('button', { name: 'Cancel' }).click();
        if (mode === 'sibling') await run.page.frameLocator('iframe[title="Sibling"]').getByRole('button').click();
        else await run.page.evaluate(() => document.querySelector('#callBackForm').submit());
        await expect(run.page).toHaveURL(mode === 'foreign' ? otherOrigin + '/callback-result' : relatedSource + '/callback/' + mode);
      }
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
      expect((await run.ask({ type: 'items' })).items).toEqual(initial);
    });
  }
});

browserTest('C02 reuses the existing child confirmation when the parent callback follows same-document success', async ({ run }) => {
  await run.unlock();
  await installParentCallback(run);
  const account = 'parent-double-result';
  const widget = await fillParentCallback(run, 'double', account, 'fixture-double-result');
  await widget.locator('main').evaluate((main, result) => {
    main.querySelector('button').onclick = async () => {
      await fetch('/login', { method: 'POST' });
      main.outerHTML = result;
    };
  }, authenticated);
  await widget.getByRole('button', { name: 'Sign in' }).click();
  const hint = await run.waitForHint(saveTitle, account);
  const before = await run.tracked();
  await run.page.evaluate(() => document.querySelector('#callBackForm').submit());
  await expect(run.page).toHaveURL(relatedSource + '/callback/double');
  await expect.poll(() => run.tracked()).toMatchObject({ id: before.id, hintId: before.hintId, result: { frameId: 0 } });
  await expectHintCount(run, saveTitle, 1);
  await hint.getByRole('button', { name: '忽略' }).click();
  expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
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

for (const [mode, label] of [
  ['login', '登录'], ['continue', 'Continue'], ['weiter', 'Weiter'], ['unrelated-link', 'Help'],
  ['click-only', 'Continue'], ['manual', 'Weiter'],
]) {
  browserTest('G04 child login action and parent reload / ' + mode, async ({ run }) => {
    await run.unlock();
    const username = 'multilingual-' + mode;
    await run.load({ origin: otherOrigin, style: 'script-login-parent',
      outcome: ['click-only', 'manual'].includes(mode) ? 'manual' : 'click' });
    const child = run.page.frameLocator('iframe');
    const link = child.locator('#dologin');
    await link.evaluate((element, text) => { element.textContent = text; }, label);
    await child.locator('#email').fill(username);
    await child.locator('#pwd').fill('fixture-child-action!');
    await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
    await link.click();
    if (mode === 'manual') await run.page.reload();
    if (!['click-only', 'manual'].includes(mode)) {
      await expect(run.page.getByRole('heading', { name: 'Account settings' })).toBeVisible();
    }
    if (['login', 'continue', 'weiter'].includes(mode)) {
      const hint = await run.waitForHint(saveTitle, username);
      await expectHintCount(run, saveTitle, 1);
      await hint.getByRole('button', { name: '保存登录信息' }).click();
      await expect(hint.getByText('已加密保存')).toBeVisible();
      const item = (await run.ask({ type: 'items' })).items.find((entry) => entry.account === username);
      expect((await run.ask({ type: 'detail', itemId: item.id })).secret).toMatchObject({
        url: loginOrigin, password: 'fixture-child-action!',
      });
    } else {
      await noSave(run);
      expect((await run.ask({ type: 'items' })).items.some((entry) => entry.account === username)).toBe(false);
    }
  });
}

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

for (const mode of ['submitted', 'manual', 'unrelated', 'http-error']) {
  browserTest('G06 top-level reload through a server redirect / ' + mode, async ({ run }) => {
    await run.unlock();
    await run.load({ style: 'native' });
    const username = 'top-reload-' + mode;
    const source = run.page.url();
    const landing = loginOrigin + '/session-established';
    await run.page.evaluate(() => {
      const refresh = document.createElement('button');
      refresh.textContent = 'Refresh settings';
      refresh.onclick = () => setTimeout(() => location.reload(), 100);
      document.body.append(refresh);
      document.querySelector('form').addEventListener('submit', (event) => {
        event.preventDefault();
        window.loginResponse = new Promise((done) => { window.completeLogin = done; });
        void window.loginResponse.then(() => location.reload());
      });
    });
    await run.fill(username, 'fixture-top-redirect!');
    await run.page.locator('#login').click();
    await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: false });
    const cdp = await run.context.newCDPSession(run.page);
    const status = mode === 'http-error' ? 403 : 200;
    cdp.on('Fetch.requestPaused', (event) => {
      void cdp.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: status,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: Buffer.from('<main><p role="status">Login successful</p></main>').toString('base64'),
      }).catch(() => {});
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: landing }] });
    const redirect = (route) => route.fulfill({ status: 302, headers: { location: landing } });
    await run.context.route(source, redirect);
    try {
      if (mode === 'manual') await run.page.reload();
      else if (mode === 'unrelated') await run.page.getByRole('button', { name: 'Refresh settings' }).click();
      else await run.page.evaluate(() => { window.completeLogin(); });
      await expect(run.page).toHaveURL(landing);
      await expect(run.page.getByRole('status')).toHaveText('Login successful');
      if (mode === 'submitted') {
        const hint = await run.waitForHint(saveTitle, username);
        await expectHintCount(run, saveTitle, 1);
        await hint.getByRole('button', { name: '保存登录信息' }).click();
        await expect(hint.getByText('已加密保存')).toBeVisible();
        const item = (await run.ask({ type: 'items' })).items.find((entry) => entry.account === username);
        expect((await run.ask({ type: 'detail', itemId: item.id })).secret).toMatchObject({
          url: loginOrigin, password: 'fixture-top-redirect!',
        });
      } else {
        await noSave(run);
        expect((await run.ask({ type: 'items' })).items.some((entry) => entry.account === username)).toBe(false);
      }
    } finally {
      await cdp.detach();
    }
  });
}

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
        await run.page.goto(loginUrl);
        await run.worker.evaluate(() => secretBoxLoginTrace.start());
        const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code));
        await expect.poll(trace).toContain(reason);
        await run.fill('unavailable-monitor', 'fixture-unauthorized-password');
        await run.page.locator('#login').click();
        await expect(run.page).toHaveURL(loginOrigin + '/done');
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

browserTest('PARITY-049a authorized child frames stay monitored when an ancestor loses host permission', async ({ run }) => {
  await run.unlock();
  await run.worker.evaluate((origin) => {
    const contains = chrome.permissions.contains;
    globalThis.fixtureRestorePermissions = () => { chrome.permissions.contains = contains; };
    chrome.permissions.contains = (permissions, ...args) => permissions.origins?.includes(origin + '/*')
      ? Promise.resolve(false) : contains.call(chrome.permissions, permissions, ...args);
  }, otherOrigin);
  try {
    await run.page.goto(otherOrigin + '/fixture-login?style=script-login-parent&outcome=permission-denied');
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code));
    await expect.poll(trace).toContain('page-monitor-site-permission-missing');
    const child = run.page.frameLocator('iframe');
    await child.locator('#email').fill('ancestor-permission-monitored');
    await child.locator('#pwd').fill('fixture-ancestor-password');
    await child.locator('#dologin').click();
    await expect(run.page.getByRole('heading', { name: 'Account settings' })).toBeVisible();
    await expect.poll(trace).toContain('login-submitted');
    await noSave(run);
  } finally {
    await run.worker.evaluate(() => fixtureRestorePermissions());
  }
});

browserTest('PARITY-050 moves an unfinished frame result to the verified parent reload', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  for (const outcome of ['pending-check', 'pending-vault', 'pending-window', 'prior-view', 'manual-open', 'restore', 'manual-refresh']) {
    await test.step(outcome, async () => {
      await run.load({ origin: otherOrigin, style: 'script-login-parent', outcome });
      await run.worker.evaluate((mode) => {
        const tabsSend = chrome.tabs.sendMessage;
        const runtimeSend = chrome.runtime.sendMessage;
        const createWindow = chrome.windows.create;
        const gate = Promise.withResolvers();
        const holdOldValidation = !['pending-vault', 'pending-window', 'prior-view', 'manual-open'].includes(mode);
        globalThis.fixtureReleaseOldResult = gate.resolve;
        globalThis.fixtureOldResultHeld = false;
        globalThis.fixtureConfirmationRequests = 0;
        globalThis.fixtureManualRequestSeen = false;
        chrome.tabs.sendMessage = (tabId, message, ...args) => {
          if (mode === 'pending-window' && message.type === 'save-panel-show') return Promise.resolve(false);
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
          if (mode === 'manual-open' && fixtureOldResultHeld && request.command.type === 'state') globalThis.fixtureManualRequestSeen = true;
          if (request.command.type === 'submission-confirm') globalThis.fixtureConfirmationRequests++;
          const holdConfirmation = mode === 'pending-vault' && request.command.type === 'submission-confirm';
          const holdView = ['prior-view', 'manual-open'].includes(mode) && request.command.type === 'hint-view';
          if ((!holdConfirmation && !holdView) || fixtureOldResultHeld) return response;
          globalThis.fixtureOldResultHeld = true;
          return response.then(async (reply) => {
            await gate.promise;
            return mode === 'prior-view' ? { value: { kind: 'save', action: 'none' } } : reply;
          });
        };
        chrome.windows.create = (details) => {
          if (mode === 'pending-window' && details.url?.startsWith(chrome.runtime.getURL('hint.html?surface=save#')) && !fixtureOldResultHeld) {
            globalThis.fixtureOldResultHeld = true;
            return gate.promise.then(() => createWindow.call(chrome.windows, details));
          }
          return createWindow.call(chrome.windows, details);
        };
        globalThis.fixtureRestoreOldResult = () => {
          gate.resolve();
          chrome.tabs.sendMessage = tabsSend;
          chrome.runtime.sendMessage = runtimeSend;
          chrome.windows.create = createWindow;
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
          await Promise.all([
            run.ask({ type: 'open-pending' }),
            (async () => {
              await expect.poll(() => run.worker.evaluate(() => fixtureManualRequestSeen)).toBe(true);
              await run.worker.evaluate(() => fixtureReleaseOldResult());
            })(),
          ]);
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

async function unmarkedFill(run, account, password) {
  const marked = await run.page.evaluate(([account, password]) => {
    for (const [id, value] of [['user', account], ['password', password]]) {
      const field = document.getElementById(id);
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return !!document.querySelector('input:autofill');
  }, [account, password]);
  expect(marked).toBe(false);
}

browserTest('DV02 labelled Flutter login with a successful POST offers a new account once', async ({ run }) => {
  await run.unlock();
  const items = async () => (await run.ask({ type: 'items' })).items;
  const before = await items();
  await run.load({ style: 'flutter-labels', origin: flutterOrigin });
  await unmarkedFill(run, 'fixture-flutter', 'fixture-flutter-password');
  await noSave(run);
  expect(await run.tracked()).toBeUndefined();
  await run.page.getByRole('button', { name: 'Login' }).click();
  await expect(run.page.getByText('Sign out')).toBeVisible();
  const hint = await run.waitForHint(saveTitle, 'fixture-flutter');
  await expectHintCount(run, saveTitle, 1);
  await expect(hint.getByText(flutterOrigin, { exact: true })).toBeVisible();
  expect(await items()).toEqual(before);
  await hint.getByRole('button', { name: '保存登录信息' }).click();
  await expect(hint.getByText('已加密保存')).toBeVisible();
  const matches = (await items()).filter(({ account }) => account === 'fixture-flutter');
  expect(matches).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: matches[0].id })).secret)
    .toMatchObject({ url: flutterOrigin, password: 'fixture-flutter-password' });
});

browserTest('DV02 a locked ordinary form requires unlock and explicit confirmation to update', async ({ run }) => {
  await run.load({ style: 'native' });
  await run.worker.evaluate(() => secretBoxLoginTrace.start());
  await unmarkedFill(run, 'alice', 'fixture-replacement');
  await run.page.locator('#login').click();
  await expect(run.page.getByText('Sign out')).toBeVisible();
  await expect.poll(() => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code)),
    { timeout: 12000 }).toContain('save-offer-ready');
  const hint = await run.waitForHint(saveTitle, 'alice');
  await expectHintCount(run, saveTitle, 1);
  await expect(hint.getByText(loginOrigin, { exact: true })).toBeVisible();
  await expect(hint.getByRole('button', { name: '更新密码', exact: true })).toHaveCount(0);
  const opened = run.context.waitForEvent('page');
  await hint.getByRole('button', { name: '解锁以更新密码' }).click();
  const popup = await opened;
  await popup.locator('input[type=password]').fill(master);
  await popup.getByRole('button', { name: '解锁', exact: true }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  const resumed = await run.waitForHint(saveTitle, '更新密码');
  const items = async () => (await run.ask({ type: 'items' })).items;
  const before = await items();
  const itemId = before.find(({ account }) => account === 'alice').id;
  const password = async () => (await run.ask({ type: 'detail', itemId })).secret.password;
  await resumed.locator('select').selectOption(itemId);
  expect(await password()).toBe(secretFixtures.alice);
  await resumed.getByRole('button', { name: '更新密码' }).click();
  await expect(resumed.getByText('密码已更新')).toBeVisible();
  expect(await password()).toBe('fixture-replacement');
  expect((await items()).length).toBe(before.length);
});

for (const mode of ['synthetic', 'synthetic-after-clear', 'replaced-password', 'replaced-account',
  'ambiguous', 'claim', 'existing-session']) {
  browserTest('DV04 no third-party candidate from ' + mode, async ({ run }) => {
    await run.unlock();
    const items = async () => (await run.ask({ type: 'items' })).items;
    const before = await items();
    await run.load(mode === 'claim' ? { style: 'flutter-labels', origin: flutterOrigin, outcome: mode } : { style: 'native' });
    if (mode === 'synthetic-after-clear' || mode.startsWith('replaced-')) {
      await run.fill(mode === 'replaced-account' ? 'fixture-old' : 'fixture-negative',
        mode === 'replaced-account' ? 'fixture-negative-password' : 'fixture-old-password');
      await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
      if (mode === 'synthetic-after-clear') {
        await run.page.locator('#password').evaluate((input) => { input.value = ''; });
      }
    }
    await unmarkedFill(run, 'fixture-negative', 'fixture-negative-password');
    if (mode === 'synthetic-after-clear' || mode.startsWith('replaced-')) {
      await expect.poll(() => run.tracked()).toBeUndefined();
      expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
    }
    if (mode === 'existing-session') await run.page.locator('main').evaluate((main) => {
      main.insertAdjacentHTML('beforeend', '<a href="/login">Sign out</a>');
    });
    if (mode === 'ambiguous') await run.page.locator('#user').evaluate((input) => {
      input.insertAdjacentHTML('afterend', '<input autocomplete="username" value="other-account">');
    });
    if (mode.startsWith('synthetic')) await run.page.locator('form').evaluate((form) => form.requestSubmit());
    else await run.page.locator('#login').click();
    if (mode !== 'claim') await expect(run.page).toHaveURL(loginOrigin + '/done');
    await expect(run.page.getByText('Sign out')).toBeVisible();
    await run.page.waitForTimeout(1500);
    await noSave(run);
    expect(run.saveFrames.size).toBe(0);
    expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
    expect(await items()).toEqual(before);
  });
}

for (const outcome of ['pending', 'failure']) {
  browserTest('DV04 a Flutter metrics POST cannot authenticate a later login / ' + outcome, async ({ run }) => {
    await run.unlock();
    const items = async () => (await run.ask({ type: 'items' })).items;
    const before = await items();
    await run.load({ style: 'flutter-labels', origin: otherOrigin });
    await unmarkedFill(run, 'fixture-negative', 'fixture-negative-password');
    const post = await holdFixtureRequest(run, '/session');
    try {
      await run.page.locator('#login').evaluate((button) => {
        button.onclick = () => fetch('/metrics', { method: 'POST' });
      });
      await run.page.locator('#login').click();
      // Wait until the first request actually counted as successful before the second starts.
      await expect.poll(() => run.tracked()).toMatchObject({
        unmarkedLogin: true, requestSucceeded: true, ajaxRequests: [{ method: 'POST', outcome: 'success' }],
      });
      await run.page.evaluate(() => { window.sessionRequest = fetch('/session', { method: 'POST' }); });
      await post.received;
      if (outcome === 'failure') {
        post.release(401);
        expect(await run.page.evaluate(async () => (await window.sessionRequest).status)).toBe(401);
      }
      await expect.poll(async () => (await run.tracked())?.ajaxRequests?.map((entry) => entry.outcome))
        .toEqual(['success', outcome]);
      await run.page.locator('main').evaluate((main, html) => { main.outerHTML = html; }, authenticated);
      await expect(run.page.getByText('Sign out')).toBeVisible();
      await run.page.waitForTimeout(1500);
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
      expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
      expect(await items()).toEqual(before);
    } finally {
      post.release(503);
      await run.context.unroute(otherOrigin + '/session');
    }
  });
}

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

browserTest('DV-004 manually typed saved credentials offer an update instead of a silent duplicate', async ({ run }) => {
  await run.unlock();
  await run.load();
  await run.fill('alice', secretFixtures.alice);
  await run.page.locator('#login').click();
  await expect(run.page.getByRole('link', { name: 'Sign out' })).toBeVisible();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expectHintCount(run, saveTitle, 1);
  await waitForHintLayout(save);
  await expect(save.getByRole('button', { name: '更新密码' })).toBeVisible();
  await save.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(async () => (await run.hints(saveTitle)).length).toBe(0);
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
  save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.getByText('解锁以比较已有账号')).toHaveCount(0);
  await expect(save.getByRole('button', { name: '解锁以更新密码' })).toBeVisible();
  await expect(save.getByRole('button', { name: '更新密码', exact: true })).toHaveCount(0);
  const opened = run.context.waitForEvent('page');
  await save.getByRole('button', { name: '解锁以更新密码' }).click();
  const popup = await opened;
  await popup.locator('input[type=password]').fill(master);
  await popup.getByRole('button', { name: '解锁', exact: true }).click();
  await expect.poll(async () => popup.isClosed()).toBe(true);
  const resumed = await run.waitForHint(saveTitle, '更新密码');
  await expect(resumed.getByRole('button', { name: '更新密码' })).toBeEnabled();
  await resumed.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(async () => (await run.hints(saveTitle)).length).toBe(0);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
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
  save = await run.waitForHint(saveTitle, '保存登录信息');
  await save.getByRole('button', { name: '忽略' }).click();
  await expect.poll(async () => (await run.hints(saveTitle)).length).toBe(0);
  await noSave(run);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
});

const vaultSite = 'https://secret-box.vault.example.test';
const vaultAppId = 'secret-box.wugren100.bns.did';
const launchInstance = vaultAppId + '@installer';

function launchSession(appid) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const identity = { kind: 'account', user_id: 'fixture-account', did: 'did:bns:fixture-account',
    user_type: 'admin', show_name: 'Fixture', zone_host: 'vault.example.test', restricted: false, auth_method: 'password' };
  const claims = { sub: identity.user_id, appid, iss: 'verify-hub', exp: Math.floor(Date.now() / 1000) + 600 };
  return { identity, session_token: encode({ alg: 'EdDSA' }) + '.' + encode(claims) + '.fixture' };
}

async function launchGateway(run, mode = 'ready') {
  const webRoot = resolve(root, 'web/dist');
  const node = launchSession('control-panel');
  const app = launchSession(vaultAppId);
  const calls = [];
  const callback = vaultSite + '/sso_callback?nonce=4321&redirect_url=' + encodeURIComponent(vaultSite + '/');
  let callbacks = 0;
  let resume;
  const pending = new Promise(resolvePending => { resume = resolvePending; });
  await run.control.evaluate(() => {
    const channel = new BroadcastChannel('fixture-launch');
    channel.onmessage = async ({ data: { url, options } }) => {
      try {
        const response = await fetch(url, options);
        channel.postMessage({ body: await response.text(), status: response.status });
      } catch {
        channel.postMessage({ error: true });
      }
    };
  });
  await run.context.route(appOrigin + '/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/sso_refresh') return mode === 'expired' ? route.fulfill({ status: 401 }) : route.fulfill({ json: node });
    if (path !== '/kapi/control-panel') return route.fulfill({ status: 404 });
    const { method, params, sys } = request.postDataJSON();
    expect(sys[1]).toBe(node.session_token);
    calls.push({ method, params });
    if (mode === 'offline') return route.abort();
    if (mode === 'hold' && method === 'auth.prepare_app_launch') await pending;
    const result = method === 'apps.list'
      ? { apps: [{ app_id: vaultAppId, app_instance_id: launchInstance, web_hosts: ['secret-box'] }] }
      : mode === 'access_denied' ? { status: mode }
      : { status: 'ready', callback_url: mode === 'invalid' ? callback.replace(vaultSite, appOrigin) : callback };
    return route.fulfill({ json: { result, sys: [sys[0]] } });
  });
  const setAppSession = () => run.context.addCookies([{
    name: 'app-session', value: 'ok', url: vaultSite, httpOnly: true, secure: true, sameSite: 'None',
  }]);
  if (mode === 'direct') await setAppSession();
  await run.context.route(vaultSite + '/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    expect(url.href).not.toContain(node.session_token);
    expect(url.href).not.toContain(master);
    if (url.pathname === '/sso_callback') {
      expect(url.href).toBe(callback);
      expect(++callbacks).toBe(1);
      // Playwright only routes the first hop of a server redirect. Start a fresh navigation
      // after simulating the gateway's one-time callback and host-only cookie.
      await setAppSession();
      return route.fulfill({ contentType: 'text/html', body: '<script>location.replace("/")</script>' });
    }
    if (url.pathname === '/') return route.fulfill({ path: resolve(webRoot, 'index.html') });
    if (/^\/assets\/[\w.-]+\.(js|css)$/.test(url.pathname)) {
      return route.fulfill({ path: resolve(webRoot, url.pathname.slice(1)) });
    }
    if (url.pathname === '/1.0/identifiers/self') return route.fulfill({ json: { hostname: 'vault.example.test' } });
    if (url.pathname === '/sso_refresh') {
      const cookies = await run.context.cookies(vaultSite);
      if (!cookies.some(cookie => cookie.name === 'app-session' && cookie.value === 'ok')) return route.fulfill({ status: 401 });
      return route.fulfill({ json: app });
    }
    if (url.pathname === '/kapi/nfs-server/') {
      const { sys, params } = request.postDataJSON();
      expect(sys[1]).toBe(app.session_token);
      expect(params.bucket_id).toBe('user/' + vaultAppId + '/fixture-account/secret_box');
      return route.fulfill({ json: { sys: [sys[0]], result: { binding: { version: 1, etag: 'etag', obj_id: 'object' } } } });
    }
    if (url.pathname.startsWith('/bucket/v1/') && url.pathname.endsWith('/current.json')) {
      return route.fulfill({ json: { format: 'secret-vault-pointer', pointer_version: 1,
        generation: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', updated_at: '2026-01-01T00:00:00.000Z' } });
    }
    return route.fulfill({ status: 404 });
  });
  return { calls, resume, callbacks: () => callbacks, nodeToken: node.session_token };
}

async function expectSecretBoxTab(run, button, mode = 'ready') {
  const gateway = await launchGateway(run, mode);
  const opened = run.context.waitForEvent('page', { timeout: 12000 });
  await button.click();
  const page = await Promise.race([
    opened,
    run.control.getByRole('alert').first().waitFor({ state: 'visible', timeout: 12000 }).then(async () => {
      throw new Error(await run.control.getByRole('alert').first().innerText());
    }),
  ]);
  await expect(page).toHaveURL(vaultSite + '/');
  await expect(page).toHaveTitle(/BuckyOS Secret Box/);
  await expect(page.locator('#masterPwd')).toBeVisible();
  await expect(page.locator('#masterPwd')).toHaveValue('');
  await expect(page.getByRole('button', { name: /Unlock vault|解锁保险箱/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Sign in to BuckyOS|登录 BuckyOS/ })).toHaveCount(0);
  expect(gateway.calls).toEqual(mode === 'direct' ? [] : [{ method: 'apps.list', params: {} },
    { method: 'auth.prepare_app_launch', params: { app_instance_id: launchInstance, redirect_url: vaultSite + '/' } }]);
  expect(gateway.callbacks()).toBe(mode === 'direct' ? 0 : 1);
  const stored = await run.worker.evaluate(async () => JSON.stringify([
    await chrome.storage.local.get(null), await chrome.storage.session.get(null),
  ]));
  for (const secret of [gateway.nodeToken, master, 'nonce=4321']) expect(stored).not.toContain(secret);
}

async function popupLaunchButton(run) {
  await run.control.bringToFront();
  await run.control.reload();
  const button = run.control.getByRole('button', { name: /打开网页 App/ });
  await expect(button).toBeEnabled();
  return button;
}

browserTest('A01 manage passwords S01 opens the signed-in vault from the account hint', async ({ run }) => {
  await run.load({ style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  const list = await run.waitForHint(accountsTitle, '管理密码');
  await expectSecretBoxTab(run, list.getByRole('button', { name: '管理密码' }));
  await expect.poll(() => run.hints(accountsTitle)).toHaveLength(0);
});

browserTest('A02 manage passwords S02 requires the master password even with an unlocked extension', async ({ run }) => {
  await run.unlock();
  await expectSecretBoxTab(run, await popupLaunchButton(run));
});

browserTest('S07 direct app binding reuses its own login without delegation', async ({ run }) => {
  await run.ask({ type: 'bind', appOrigin: vaultSite });
  await expectSecretBoxTab(run, await popupLaunchButton(run), 'direct');
});

for (const [mode, error] of [['expired', /重新登录/], ['access_denied', /无权/], ['offline', /无法连接/], ['invalid', /回调无效/]]) {
  browserTest('S05 launch errors stay in the popup / ' + mode, async ({ run }) => {
    const button = await popupLaunchButton(run);
    await launchGateway(run, mode);
    const before = run.context.pages().length;
    await button.click();
    await expect(run.control.getByRole('alert').first()).toContainText(error);
    expect(run.context.pages()).toHaveLength(before);
  });
}

browserTest('S06 changing binding during launch discards the pending callback', async ({ run }) => {
  const gateway = await launchGateway(run, 'hold');
  const before = run.context.pages().length;
  const { binding } = await run.ask({ type: 'state' });
  const request = run.ask({ type: 'open-app', bindingId: binding.bindingId }).catch(error => error.message);
  try {
    await expect.poll(() => gateway.calls.length).toBe(2);
    await run.ask({ type: 'unbind' });
  } finally {
    gateway.resume();
  }
  expect(await request).toMatch(/变化|失效/);
  expect(run.context.pages()).toHaveLength(before);
  expect(gateway.callbacks()).toBe(0);
});

browserTest('A04 manage passwords S06 rejects an expired account hint without opening a tab', async ({ run }) => {
  await run.load({ style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  const first = await run.waitForHint(accountsTitle, '管理密码');
  const oldId = new URL(first.url()).hash.slice(1);
  await run.load({ style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  const current = await run.waitForHint(accountsTitle, '管理密码');
  expect(new URL(current.url()).hash.slice(1)).not.toBe(oldId);
  const tabs = await run.worker.evaluate(async () => (await chrome.tabs.query({})).map(tab => tab.id));
  const reply = await current.evaluate(hintId => chrome.runtime.sendMessage({ type: 'hint-manage', hintId }), oldId);
  expect(reply.error).toContain('提示已失效');
  expect(await run.worker.evaluate(async () => (await chrome.tabs.query({})).map(tab => tab.id))).toEqual(tabs);
});

browserTest('H01 H02 hovering keeps the account list compact and clicking fills the selected account', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  const password = run.page.locator('#password');
  await password.press('ArrowDown');
  const list = await run.waitForHint(accountsTitle, 'Alice personal');
  const alice = list.getByRole('button', { name: /Alice personal/u });
  const bob = list.getByRole('button', { name: /Bob work/u });
  const height = await list.evaluate(() => innerHeight);
  for (const target of [alice, bob, list.locator('header')]) {
    await target.hover();
    await expect(list.locator('.account-preview')).toHaveCount(0);
    expect(await list.evaluate(() => innerHeight)).toBe(height);
  }
  await bob.hover();
  await bob.click();
  await expect(run.page.locator('#user')).toHaveValue('bob');
  await expect(password).toHaveValue(secretFixtures.bob);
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
  // H03: keyboard focus still previews the selected account with a masked password.
  await expect(list.locator('.account-preview dd')).toHaveText(['bob', '••••••••']);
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

for (const outcome of ['complete', 'clear', 'lock']) {
  browserTest('AUDIT-002 pending metadata with one final input: ' + outcome, async ({ run }) => {
    await run.load({ style: 'dynamic' });
    await run.page.locator('#user').fill('lookup-fixture');
    await run.page.locator('#password').focus();
    await run.ask({ type: 'state', captureTarget: true });
    await run.ask({ type: 'lock' }); // Drop the metadata cached when the toolbar and fields were opened.
    await run.control.evaluate(() => new Promise((resolve) => {
      const channel = new BroadcastChannel('fixture-password-metadata');
      globalThis.metadataGate = { channel, waiting: false };
      channel.onmessage = ({ data }) => {
        if (data === 'armed') resolve();
        if (data === 'waiting') globalThis.metadataGate.waiting = true;
      };
      channel.postMessage('hold');
    }));
    await run.worker.evaluate(() => {
      const state = globalThis.lookupStage = { sent: false, settled: false, cleared: false };
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (message, ...args) => {
        if (message?.channel !== 'vault' || message.command.type !== 'submission-stage') return send(message, ...args);
        state.sent = true;
        try { return await send(message, ...args); }
        finally { state.settled = true; }
      };
      chrome.runtime.onMessage.addListener((message) => {
        if (message?.type === 'site-failed') state.cleared = true;
      });
    });
    try {
      await run.page.locator('#password').fill('only-final-fixture');
      await expect.poll(() => run.control.evaluate(() => globalThis.metadataGate.waiting)).toBe(true);
      await expect.poll(() => run.worker.evaluate(() => globalThis.lookupStage.sent)).toBe(true);
      if (outcome === 'clear') {
        await run.page.locator('#password').clear();
        await expect.poll(() => run.worker.evaluate(() => globalThis.lookupStage.cleared)).toBe(true);
      }
      if (outcome === 'lock') await run.ask({ type: 'lock' });
      await run.page.evaluate(async () => {
        await fetch('/api-login');
        document.querySelector('form').remove();
      });
    } finally {
      await run.control.evaluate(() => {
        globalThis.metadataGate.channel.postMessage('release');
        globalThis.metadataGate.channel.close();
      });
    }
    await expect.poll(() => run.worker.evaluate(() => globalThis.lookupStage.settled)).toBe(true);
    if (outcome === 'complete') {
      const hint = await run.waitForHint(saveTitle, 'lookup-fixture');
      await expectHintCount(run, saveTitle, 1);
      await hint.getByRole('button', { name: '保存登录信息' }).click();
      await expect(hint.getByText('已加密保存')).toBeVisible();
    } else {
      await noSave(run);
      await expect.poll(() => run.tracked()).toBeUndefined();
      await expect(run.ask({ type: 'open-pending' })).rejects.toThrow();
    }
    await run.unlock();
    const { items } = await run.ask({ type: 'items' });
    const saved = items.filter((item) => item.account === 'lookup-fixture');
    expect(saved).toHaveLength(outcome === 'complete' ? 1 : 0);
    if (saved.length) expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.password).toBe('only-final-fixture');
  });
}

browserTest('AUDIT-002 only successful staging can replace another form', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.page.locator('form').evaluate((form) => {
    const next = form.cloneNode(true);
    for (const field of next.querySelectorAll('[id]')) field.id += '-next';
    form.after(next);
  });
  await run.fill('first-form-fixture', 'first-form-value');
  await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
  const originalId = (await run.tracked()).id;
  await run.worker.evaluate(() => {
    const state = globalThis.crossFormStage = { reject: true, refused: false };
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (message, ...args) => {
      if (state.reject && message?.channel === 'vault' && message.command.type === 'submission-stage') {
        state.refused = true;
        return { value: false };
      }
      return send(message, ...args);
    };
  });
  await run.page.locator('#user-next').fill('second-form-fixture');
  await run.page.locator('#password-next').fill('rejected-form-value');
  await expect.poll(() => run.worker.evaluate(() => globalThis.crossFormStage.refused)).toBe(true);
  expect((await run.tracked()).id).toBe(originalId);
  await run.worker.evaluate(() => { globalThis.crossFormStage.reject = false; });
  await run.page.locator('#password-next').fill('accepted-form-value');
  await expect.poll(async () => (await run.tracked())?.id).not.toBe(originalId);
  await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
  await run.ask({ type: 'open-pending' });
  const hint = await run.waitForHint(saveTitle, 'second-form-fixture');
  await hint.getByRole('button', { name: '保存登录信息' }).click();
  await expect(hint.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  expect(items.some(({ account }) => account === 'first-form-fixture')).toBe(false);
  const saved = items.filter(({ account }) => account === 'second-form-fixture');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.password).toBe('accepted-form-value');
});

browserTest('AUDIT-009 manually typed saved credentials offer every exact same-name update candidate', async ({ run }) => {
  await run.unlock();
  const before = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'duplicate');
  await run.load({ style: 'native' });
  await run.fill('duplicate', 'fixture-D2!');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/done');
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.locator('select option:not([disabled])')).toHaveCount(2);
  await expect(save.locator('select')).toHaveValue('');
  await expect(save.getByRole('button', { name: '更新密码' })).toBeDisabled();
  await save.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();
  const after = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'duplicate');
  expect(after).toEqual(before);
});

browserTest('AUDIT-009 change-password offers every exact same-name record without an old-password preference', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'change' });
  const { items } = await run.ask({ type: 'items' });
  const first = items.find(({ name }) => name === 'First duplicate');
  const second = items.find(({ name }) => name === 'Second duplicate');
  await run.fill('duplicate', 'fixture-D2!');
  await run.page.locator('#fresh').fill('selected-change-fixture');
  await run.page.locator('#confirm').fill('selected-change-fixture');
  await run.page.locator('#login').click();
  const hint = await run.waitForHint(saveTitle, '更新密码');
  await expect(hint.locator('select option:not([disabled])')).toHaveCount(2);
  await expect(hint.locator('select')).toHaveValue('');
  await hint.locator('select').selectOption(second.id);
  await hint.getByRole('button', { name: '更新密码' }).click();
  await expect(hint.getByText('密码已更新')).toBeVisible();
  expect((await run.ask({ type: 'detail', itemId: first.id })).secret.password).toBe('fixture-D1!');
  expect((await run.ask({ type: 'detail', itemId: second.id })).secret.password).toBe('selected-change-fixture');
});

browserTest('AUDIT-010 a site preference suppresses new offers and preserves update prompts', async ({ run }) => {
  await run.unlock();
  const login = async (account) => {
    await run.load({ style: 'native' });
    await run.fill(account, 'preference-fixture-password');
    await run.page.locator('#login').click();
    await expect(run.page).toHaveURL(loginOrigin + '/done');
  };
  await login('preference-first-fixture');
  const first = await run.waitForHint(saveTitle, 'preference-first-fixture');
  await first.getByRole('button', { name: '此站点不再自动询问' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();
  await login('preference-second-fixture');
  await expect.poll(async () => (await run.tracked())?.hintId).toEqual(expect.any(String));
  await noSave(run);
  await login('alice');
  const update = await run.waitForHint(saveTitle, '更新密码');
  await expectHintCount(run, saveTitle, 1);
  await update.getByRole('button', { name: '保留原密码' }).click();
  const { items } = await run.ask({ type: 'items' });
  expect(items.some(({ account }) => account.startsWith('preference-'))).toBe(false);
  const alice = items.find(({ account }) => account === 'alice');
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe(secretFixtures.alice);
});

browserTest('AUDIT-010 a delayed success preserves the edited manual prompt', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.fill('manual-before-success', 'manual-before-success-value');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.ask({ type: 'open-pending' });
  const hint = await run.waitForHint(saveTitle, 'manual-before-success');
  await hint.getByRole('button', { name: '修改登录信息' }).click();
  await hint.getByRole('textbox', { name: '账号' }).fill('edited-manual-fixture');
  await hint.getByRole('button', { name: '应用修改' }).click();
  await expect(hint.getByText('edited-manual-fixture', { exact: true })).toBeVisible();
  await run.page.evaluate(async () => {
    await fetch('/api-login');
    document.querySelector('form').remove();
  });
  await expect.poll(() => run.tracked()).toMatchObject({ requestSucceeded: true });
  await expectHintCount(run, saveTitle, 1);
  await expect(hint.getByText('edited-manual-fixture', { exact: true })).toBeVisible();
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'edited-manual-fixture')).toBe(false);
  await hint.getByRole('button', { name: '保存登录信息' }).click();
  await expect(hint.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  expect(items.some(({ account }) => account === 'manual-before-success')).toBe(false);
  const saved = items.filter(({ account }) => account === 'edited-manual-fixture');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.password).toBe('manual-before-success-value');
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
  await run.page.locator('#password').evaluate((input) => { input.value = 'fixture-script-refresh'; });
  await expect.poll(() => run.tracked()).toBeUndefined();
  expect((await run.ask({ type: 'state' })).pendingSite).toBeUndefined();
  await run.page.locator('#password').fill(secretFixtures.alice);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  const first = await run.tracked();
  await run.page.locator('#password').fill('fixture-edited-again');
  await expect.poll(async () => (await run.tracked())?.submittedAt).toBeGreaterThan(first.submittedAt);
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

async function seedNativeAccount(context, origin, account, password) {
  const settings = await context.newPage();
  try {
    await settings.goto('chrome://password-manager/passwords');
    await settings.locator('#addPasswordButton').click();
    const dialog = settings.locator('add-password-dialog');
    await dialog.locator('#websiteInput input').fill(origin);
    await dialog.locator('#usernameInput input').fill(account);
    await dialog.locator('#passwordInput input').fill(password);
    await dialog.locator('#addButton').click();
    await expect(dialog).toBeHidden();
  } finally {
    await settings.close();
  }
}

browserTest('G09 saving an account preserves another account’s dismissal count and site block', async ({ run }) => {
  await run.unlock();
  const { binding } = await run.ask({ type: 'state' });
  const fingerprint = (value) => createHash('sha256').update(value).digest('base64');
  const key = 'save-prompt:' + binding.bindingId + ':' + fingerprint(loginOrigin);
  const a = 'ignored-account', b = 'saved-account';
  const preferences = { dismissals: { [fingerprint(a)]: 3, [fingerprint(b)]: 1 } };
  await run.worker.evaluate((entry) => chrome.storage.local.set(entry), { [key]: preferences });
  async function submit(account) {
    await run.load({ style: 'native' });
    await run.fill(account, 'preference-fixture');
    await run.page.locator('#login').click();
    await expect(run.page).toHaveURL(loginOrigin + '/done');
  }
  await submit(b);
  const hint = await run.waitForHint(saveTitle, b);
  await hint.getByRole('button', { name: '保存登录信息' }).click();
  await expect(hint.getByText('已加密保存')).toBeVisible();
  expect((await run.ask({ type: 'items' })).items.filter((item) => item.account === b)).toHaveLength(1);
  const remaining = await run.worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key);
  expect(remaining.dismissals).toEqual({ [fingerprint(a)]: 3 });
  await submit(a);
  await expect.poll(async () => (await run.tracked())?.hintId).toEqual(expect.any(String));
  await noSave(run);
  await run.worker.evaluate((entry) => chrome.storage.local.set(entry), { [key]: { ...remaining, blocked: true } });
  await submit('site-blocked-account');
  await expect.poll(async () => (await run.tracked())?.hintId).toEqual(expect.any(String));
  await noSave(run);
  expect((await run.ask({ type: 'items' })).items.some((item) => [a, 'site-blocked-account'].includes(item.account))).toBe(false);
});

browserTest('G11 change-password lists exact duplicates and a fresh password updates only the chosen record', async ({ run }) => {
  await run.unlock();
  const pair = (await run.ask({ type: 'items' })).items.filter((item) => item.account === 'duplicate');
  expect(pair).toHaveLength(2);
  const first = pair.find((item) => item.name === 'First duplicate');
  const second = pair.find((item) => item.name === 'Second duplicate');
  async function change(value) {
    await run.load({ style: 'change' });
    await run.fill('duplicate', 'fixture-D2!');
    await run.page.locator('#fresh').fill(value);
    await run.page.locator('#confirm').fill(value);
    await run.page.locator('#login').click();
    await expect(run.page.locator('#fresh')).toHaveValue('');
  }
  const detail = (item) => run.ask({ type: 'detail', itemId: item.id });
  const before = await Promise.all(pair.map(detail));
  await change('fixture-D1!');
  const equal = await run.waitForHint(saveTitle, '更新密码');
  await expect(equal.locator('select option:not([disabled])')).toHaveCount(2);
  await expect(equal.locator('select')).toHaveValue('');
  await equal.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();
  expect(await Promise.all(pair.map(detail))).toEqual(before);
  await change('new-for-second-account');
  const prompt = await run.waitForHint(saveTitle, '更新密码');
  await expect(prompt.locator('select option:not([disabled])')).toHaveCount(2);
  await expect(prompt.locator('select')).toHaveValue('');
  await prompt.locator('select').selectOption(second.id);
  await prompt.getByRole('button', { name: '更新密码' }).click();
  await expect(prompt.getByText('密码已更新')).toBeVisible();
  expect(await detail(first)).toEqual(before[pair.indexOf(first)]);
  expect((await detail(second)).secret.password).toBe('new-for-second-account');
  expect((await run.ask({ type: 'items' })).items.filter((item) => item.account === 'duplicate')).toHaveLength(2);
});

browserTest.describe('Chrome password autofill', () => {
  browserTest.use({ nativePasswords: true });

  async function serveSplit(run, origin, child = false) {
    if (child) await installParentCallback(run);
    const firstRow = (url) => url.includes('sections=1') ? 'section' :
      /(?:blocks|hiddenBlocks|retained)=1/.test(url) ? 'div' : '';
    await run.page.route(origin + (child ? '/widget' : '/fixture-login*'), (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<main role="group"><button id="help">Help</button>' +
        (firstRow(route.request().url()) ? '<' + firstRow(route.request().url()) + ' id="first">Separate account' : '') +
        '<input id="user" name="username" autocomplete="username' +
        (route.request().url().includes('suggestion=1') ? ' webauthn' : '') + '" required>' +
        '<button id="advance" aria-label="Next">→</button>' +
        (firstRow(route.request().url()) ? '</' + firstRow(route.request().url()) + '>' : '') +
        (route.request().url().includes('paired=1') ? '<div id="second">' :
          '<div id="second" aria-hidden="true" style="height:0;overflow:hidden;pointer-events:none">') +
        '<input id="password" name="password" type="password" autocomplete="current-password">' +
        '<button id="finish"><span>→</span></button><button id="cancel">Cancel</button></div></main>' +
        '<script>const get=id=>document.getElementById(id);' +
        'get("advance").onclick=()=>{get("user").hidden=true;get("advance").hidden=true;' +
        'get("second").removeAttribute("style");get("second").removeAttribute("aria-hidden")};' +
        'get("cancel").onclick=()=>{document.querySelector("main").textContent="Cancelled"};' +
        'get("finish").onclick=async()=>{if(parent!==window){parent.document.querySelector("#callBackForm").submit();return}' +
        'const r=await fetch("/auth"+location.search,{method:"POST"});' +
        'document.querySelector("main").innerHTML=r.ok?"<h1>Signed in</h1>":"<p role=alert>Login failed</p>"}</script>',
    }));
    await run.page.route(origin + '/auth*', (route) =>
      route.fulfill({ status: route.request().url().includes('fail=1') ? 401 : 200 }));
  }

  async function serveReset(run, origin) {
    await run.page.route(origin + '/fixture-login*', (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<main role="group"><button id="help">Help</button>' +
        '<input id="user" name="username" autocomplete="username" required>' +
        '<input id="password" name="password" type="password" autocomplete="current-password">' +
        '<button id="login">Sign in</button>' +
        '<form id="reset-form"><button type="reset" id="reset">Reset</button></form></main><script>' +
        'document.getElementById("login").onclick=async()=>{const r=await fetch("/auth",{method:"POST"});' +
        'document.querySelector("main").innerHTML=r.ok?"<h1>Signed in</h1>":"<p role=alert>Login failed</p>"}</script>',
    }));
    await run.page.route(origin + '/auth*', (route) => route.fulfill({ status: 200 }));
  }

  async function serveSingle(run, origin) {
    await run.page.route(origin + '/fixture-login*', (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<main role="group"><button id="help">Help</button>' +
        '<input id="user" name="username" autocomplete="username" required>' +
        '<input id="password" name="password" type="password" autocomplete="current-password">' +
        '<button id="login">Sign in</button></main><script>' +
        'document.getElementById("login").onclick=async()=>{const r=await fetch("/auth",{method:"POST"});' +
        'document.querySelector("main").innerHTML=r.ok?"<h1>Signed in</h1>":"<p role=alert>Login failed</p>"}</script>',
    }));
    await run.page.route(origin + '/auth*', (route) => route.fulfill({ status: 200 }));
  }

  async function advanceSplit(run, root, account, password) {
    await expect(root.locator('#password')).not.toBeInViewport();
    await root.locator('#help').click();
    await expect(root.locator('#user')).toHaveValue(account);
    expect(await root.locator('#user').evaluate((input) => input.matches(':autofill'))).toBe(true);
    await root.locator('#advance').click();
    await expect(root.locator('#user')).toBeHidden();
    await expect(root.locator('#password')).toBeVisible();
    await expect(root.locator('#finish')).toHaveText('→');
    await expect(root.locator('#password')).toHaveValue(password);
    expect(await root.locator('#password').evaluate((input) => !input.form && input.matches(':autofill'))).toBe(true);
    await noSave(run);
    expect(await run.tracked()).toBeUndefined();
  }

  browserTest('SP01 a Chrome-filled two-step child submits with an arrow before a parent redirect', async ({ run }) => {
    test.setTimeout(60_000);
    const account = 'split-child-user', password = 'fixture-split-child';
    await run.unlock();
    await seedNativeAccount(run.context, relatedSource, account, password);
    await serveSplit(run, relatedSource, true);
    await run.load({ origin: relatedSource, style: 'parent-callback', outcome: 'redirect' });
    const widget = run.page.frameLocator('iframe[title="Login"]');
    await advanceSplit(run, widget, account, password);
    await widget.locator('#user').evaluate((user) => user.remove());
    await widget.locator('#finish span').click();
    await expect(run.page).toHaveURL(relatedTarget + '/callback-result');
    await expect(run.page.getByText('Sign out')).toBeVisible();
    const hint = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    await expect(hint.getByText(relatedSource, { exact: true })).toBeVisible();
    const matching = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(await matching()).toHaveLength(0);
    await hint.getByRole('button', { name: '保存登录信息' }).click();
    await expect(hint.getByText('已加密保存')).toBeVisible();
    const saved = await matching();
    expect(saved).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret).toMatchObject({ url: relatedSource, password });
  });

  browserTest('SP02 a removed Chrome username updates the right record and an explicit account takes precedence', async ({ run }) => {
    test.setTimeout(90_000);
    const account = 'outsider', password = 'fixture-split-update';
    await run.unlock();
    // An empty vault for this origin prevents password-only update selection from masking a lost username.
    const fresh = 'https://fresh-split.test';
    await seedNativeAccount(run.context, fresh, account, password);
    await serveSplit(run, fresh);
    await run.load({ origin: fresh });
    await advanceSplit(run, run.page, account, password);
    await run.page.locator('#user').evaluate((user) => {
      user.remove();
      document.querySelector('#finish').textContent = 'Sign in';
    });
    await run.page.locator('#finish').click();
    await expect(run.page.getByText('Signed in')).toBeVisible();
    const freshHint = await run.waitForHint(saveTitle, account);
    await expect(freshHint.getByRole('button', { name: '保存登录信息' })).toBeVisible();
    await expectHintCount(run, saveTitle, 1);
    await seedNativeAccount(run.context, otherOrigin, account, password);
    await serveSplit(run, otherOrigin);
    const records = async () => (await run.ask({ type: 'items' })).items;
    const itemId = (await records()).find((item) => item.account === account).id;
    for (const mode of ['removed', 'hidden', 'replaced']) {
      await run.load({ origin: otherOrigin });
      await advanceSplit(run, run.page, account, password);
      await run.page.locator('#user').evaluate((user, mode) => {
        if (mode === 'removed') user.remove();
        if (mode === 'replaced') user.outerHTML = '<input autocomplete="username" name="username" value="current-account">';
        document.querySelector('#finish').textContent = 'Sign in';
      }, mode);
      expect(await run.page.locator('#password').evaluate((field) => field.matches(':autofill'))).toBe(true);
      await run.page.locator('#finish').click();
      await expect(run.page.getByText('Signed in')).toBeVisible();
      if (mode === 'hidden') {
        await noSave(run);
        expect(run.saveFrames.size).toBe(0);
      } else {
        const hint = await run.waitForHint(saveTitle, mode === 'removed' ? account : 'current-account');
        await expectHintCount(run, saveTitle, 1);
        if (mode === 'removed') {
          expect((await run.ask({ type: 'detail', itemId })).secret.password).toBe('fixture-O1!');
          await hint.getByRole('button', { name: '更新密码' }).click();
          await expect(hint.getByText('密码已更新')).toBeVisible();
        } else {
          await expect(hint.getByRole('button', { name: '保存登录信息' })).toBeVisible();
        }
      }
      expect((await records()).filter((item) => item.account === account)).toHaveLength(1);
      expect((await run.ask({ type: 'detail', itemId })).secret.password).toBe(password);
    }
  });

  browserTest('SP03 a username advance, conflicting arrows, unrelated actions, cancellation and failure cannot save', async ({ run }) => {
    test.setTimeout(90_000);
    const origin = 'https://negative-split.test', account = 'split-negative', password = 'fixture-split-negative';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSplit(run, origin);
    const records = async () => (await run.ask({ type: 'items' })).items;
    const before = await records();
    for (const mode of ['ambiguous', 'unrelated', 'blocks', 'sections', 'retained', 'hiddenBlocks',
      'Back', 'Cancel', 'labelled', 'cancel', 'fail']) {
      await run.load({ origin, [mode]: '1' });
      await advanceSplit(run, run.page, account, password);
      if (mode === 'blocks') await run.page.locator('#user').evaluate((user) => user.remove());
      if (['sections', 'retained', 'hiddenBlocks'].includes(mode)) {
        await run.page.locator('#finish').evaluate((button, mode) => {
          if (mode === 'hiddenBlocks') document.querySelector('#first').hidden = true;
          button.textContent = 'Sign in';
        }, mode);
        expect(await run.page.locator('#user').evaluate((input) => input.matches(':autofill'))).toBe(true);
      }
      if (mode === 'Back' || mode === 'Cancel') {
        await run.page.locator('#finish').evaluate((button, title) => { button.title = title; }, mode);
      }
      if (mode === 'labelled') await run.page.locator('#finish').evaluate((button) => button.setAttribute('aria-labelledby', 'help'));
      if (mode === 'ambiguous') await run.page.locator('#second').evaluate((row) =>
        row.insertAdjacentHTML('beforeend', '<button>→</button>'));
      if (mode === 'unrelated') await run.page.locator('#finish').evaluate((button) => {
        button.parentElement.insertAdjacentHTML('beforeend', '<section></section>');
        document.querySelector('section').appendChild(button);
      });
      await run.page.locator(mode === 'cancel' ? '#cancel' : '#finish').click();
      await expect(run.page.getByText(mode === 'cancel' ? 'Cancelled' : mode === 'fail' ? 'Login failed' : 'Signed in')).toBeVisible();
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
      expect(await records()).toEqual(before);
      if (mode !== 'fail') expect(await run.tracked()).toBeUndefined();
    }
  });

  browserTest('SP04 opt-in trace distinguishes missing control, fields, widget and submission using only event codes', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://diagnose-split.test', account = 'diagnostic-account', password = 'fixture-split-trace';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSplit(run, origin);
    await run.load({ origin });
    const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read());
    expect(await trace()).toEqual({ active: false, events: [] });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await run.page.locator('main').evaluate((main) => main.insertAdjacentHTML('beforeend',
      '<div role="group"><button id="empty">Log in</button></div>'));
    await run.page.locator('#empty').click();
    await advanceSplit(run, run.page, account, password);
    await run.page.locator('main').evaluate((main) => main.insertAdjacentHTML('beforeend',
      '<section><button id="outside">Sign in</button></section>'));
    await run.page.locator('#outside').click();
    await run.page.locator('section').evaluate((section) => section.remove());
    await run.page.locator('#finish').click();
    await expect(run.page.getByText('Signed in')).toBeVisible();
    await expect.poll(async () => (await trace()).events.map(({ code }) => code)).toEqual(expect.arrayContaining([
      'login-control-unmatched', 'login-username-advanced', 'login-password-unavailable',
      'login-group-unmatched', 'login-widget-submitting', 'login-submitted',
    ]));
    const snapshot = await trace();
    for (const event of snapshot.events) expect(event).toEqual({ ms: expect.any(Number), code: expect.stringMatching(/^[a-z-]+$/) });
    for (const text of [account, password, origin, 'Sign in']) expect(JSON.stringify(snapshot)).not.toContain(text);
    await run.worker.evaluate(() => secretBoxLoginTrace.stop());
    await run.load({ origin });
    await run.page.locator('#help').click();
    expect(await trace()).toEqual({ active: false, events: [] });
  });

  browserTest('EV01 diagnostics separate empty values from missing username and password evidence', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://evidence-trace.test';
    await run.unlock();
    await serveSplit(run, origin);
    await run.load({ origin });
    const trace = () => run.worker.evaluate(() => secretBoxLoginTrace.read());
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await run.page.evaluate(() => {
      document.querySelector('#advance').onclick = null;
      document.querySelector('#finish').onclick = null;
    });
    const codes = async () => (await trace()).events.map((entry) => entry.code);
    await run.page.locator('#user').evaluate((user) => {
      user.removeAttribute('name');
      user.removeAttribute('id');
    });
    await run.page.locator('#advance').click();
    await expect.poll(codes).toContain('login-username-unavailable');
    await run.page.locator('input[autocomplete="username"]').evaluate((user) => {
      user.id = 'user';
      user.name = 'username';
      user.insertAdjacentHTML('afterend', '<input id="alternate" autocomplete="username">');
    });
    await run.page.locator('#advance').click();
    await expect.poll(codes).toContain('login-username-ambiguous');
    expect(await codes()).not.toContain('login-password-unavailable');
    await run.page.locator('#alternate').evaluate((input) => input.remove());
    for (const [field, button, step] of [['#user', '#advance', 'username'], ['#password', '#finish', 'password']]) {
      if (step === 'password') await run.page.evaluate(() => {
        document.querySelector('#user').hidden = true;
        document.querySelector('#advance').hidden = true;
        document.querySelector('#second').removeAttribute('style');
        document.querySelector('#second').removeAttribute('aria-hidden');
      });
      await run.page.locator(button).click();
      await expect.poll(codes).toContain('login-' + step + '-empty');
      await run.page.locator(field).evaluate((input) => { input.value = 'synthetic-fixture'; });
      await run.page.locator(button).click();
      await expect.poll(codes).toContain('login-' + step + '-source-unverified');
      expect(await codes()).toContain('login-' + step + '-fill-unobserved');
    }
    expect(await codes()).not.toContain('login-submitted');
    expect(await run.tracked()).toBeUndefined();
    const snapshot = await trace();
    for (const event of snapshot.events) expect(event).toEqual({ ms: expect.any(Number), code: expect.stringMatching(/^[a-z-]+$/) });
    for (const text of [origin, 'synthetic-fixture', '→']) expect(JSON.stringify(snapshot)).not.toContain(text);
    await run.worker.evaluate(() => secretBoxLoginTrace.stop());
    await run.page.locator('#finish').click();
    expect(await trace()).toEqual({ active: false, events: [] });
  });

  // Observe only marker transitions in this fixture. Never substitute a scripted value for native autofill.
  async function updateBeforeClick(root, button, field, mode) {
    await root.locator(button).evaluate((control, { field, mode }) => {
      const input = document.querySelector(field);
      control.addEventListener('pointerdown', () => {
        const before = input.value;
        control.dataset.nativeBefore = String(input.matches(':autofill'));
        input.value = before;
        control.dataset.afterAssign = String(input.matches(':autofill'));
        input.setRangeText(before, 0, before.length, 'preserve');
        control.dataset.afterRange = String(input.matches(':autofill'));
        if (mode === 'changed') input.value = 'other-fixture';
        if (mode === 'restored') {
          input.value = 'intermediate-fixture';
          input.value = before;
        }
        if (mode === 'rangeRestored' || mode === 'rangeCleared') {
          input.setRangeText(mode === 'rangeCleared' ? '' : 'intermediate-fixture', 0, before.length);
          input.setRangeText(before, 0, input.value.length);
        }
        if (mode === 'cleared') input.value = '';
        if (mode === 'moved') input.parentElement.setAttribute('role', 'group');
        if (mode === 'replaced') {
          const replacement = input.cloneNode();
          replacement.value = before;
          input.replaceWith(replacement);
        }
        control.dataset.sameValue = String(input.value === before);
      }, { once: true });
      control.addEventListener('click', () => {
        document.body.dataset.probe = JSON.stringify({ ...control.dataset, atClick: String(input.matches(':autofill')) });
      }, { capture: true, once: true });
    }, { field, mode });
  }

  browserTest('EV02 a trusted submission survives a same-value page update after native Chrome fill', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://native-evidence.test', account = 'evidence-user', password = 'fixture-evidence-password';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSplit(run, origin);
    await run.load({ origin });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await run.page.locator('#help').click();
    const probes = [];
    for (const [field, button, expected] of [['#user', '#advance', account], ['#password', '#finish', password]]) {
      const input = run.page.locator(field);
      await expect(input).toHaveValue(expected);
      expect(await input.evaluate((element) => element.matches(':autofill'))).toBe(true);
      await updateBeforeClick(run.page, button, field, 'same');
      await run.page.locator(button).click();
      const probe = await run.page.evaluate(() => JSON.parse(document.body.dataset.probe));
      probes.push(probe);
      expect(probe).toMatchObject({ nativeBefore: 'true', sameValue: 'true' });
      if (field === '#user') {
        await expect(run.page.locator('#password')).toBeVisible();
        await run.page.locator('#user').evaluate((user) => user.remove());
        await noSave(run);
        expect(await run.tracked()).toBeUndefined();
      }
    }
    await expect(run.page.getByText('Signed in')).toBeVisible();
    expect(probes.map((probe) => probe.atClick)).toEqual(['false', 'false']);
    await expect.poll(() => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map((e) => e.code)))
      .toEqual(expect.arrayContaining(['login-username-fill-confirmed', 'login-username-advanced',
        'login-password-fill-confirmed', 'login-widget-submitting', 'login-submitted']));
    const hint = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    const matching = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(await matching()).toHaveLength(0);
    await hint.getByRole('button', { name: '保存登录信息' }).click();
    await expect(hint.getByText('已加密保存')).toBeVisible();
    const saved = await matching();
    expect(saved).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret).toMatchObject({ url: origin, password });
  });

  browserTest('EV03 script-only, changed, moved, cancelled and invalidated fills cannot reuse old evidence', async ({ run }) => {
    test.setTimeout(90_000);
    const origin = 'https://rejected-evidence.test', account = 'evidence-negative', password = 'fixture-negative';
    await run.unlock();
    await serveSplit(run, origin);
    const records = async () => (await run.ask({ type: 'items' })).items;
    const before = await records();
    for (const mode of ['script', 'changed', 'restored', 'rangeRestored', 'rangeCleared', 'cleared', 'moved',
      'replaced', 'cancelled', 'invalidated', 'failure']) {
      if (mode === 'changed') await seedNativeAccount(run.context, origin, account, password);
      await run.load(mode === 'failure' ? { origin, fail: '1' } : { origin });
      await run.worker.evaluate(() => secretBoxLoginTrace.start());
      if (mode === 'script') {
        await run.page.locator('#user').evaluate((input) => { input.value = 'synthetic-user'; });
        await run.page.locator('#advance').click();
        await run.page.locator('#password').evaluate((input) => { input.value = 'synthetic-password'; });
      } else await advanceSplit(run, run.page, account, password);
      await run.page.locator('#finish').evaluate((button) => { button.textContent = 'Sign in'; });
      if (mode !== 'script' && mode !== 'failure') await updateBeforeClick(run.page, '#finish', '#password', mode);
      if (mode === 'cancelled' || mode === 'invalidated') {
        const box = await run.page.locator('#finish').boundingBox();
        await run.page.mouse.move(box.x + 3, box.y + 3);
        await run.page.mouse.down();
        await run.page.mouse.move(1, 1);
        await run.page.mouse.up();
        if (mode === 'cancelled') {
          await run.page.locator('#cancel').evaluate((button) => { button.onclick = null; });
          await run.page.locator('#cancel').click();
        } else {
          await run.ask({ type: 'lock' });
          await run.unlock();
        }
      }
      await run.page.locator('#finish').click();
      await expect(run.page.getByText(mode === 'failure' ? 'Login failed' : 'Signed in')).toBeVisible();
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
      expect(await records()).toEqual(before);
      const codes = await run.worker.evaluate(() => secretBoxLoginTrace.read().events.map((e) => e.code));
      if (mode === 'rangeRestored' || mode === 'rangeCleared') {
        expect(await run.page.evaluate(() => JSON.parse(document.body.dataset.probe))).toMatchObject({
          nativeBefore: 'true', sameValue: 'true', atClick: 'false',
        });
        expect(codes).toContain('login-password-source-unverified');
      }
      if (mode === 'failure') {
        expect(codes).toContain('login-submitted');
      } else {
        expect(codes).not.toContain('login-submitted');
        expect(await run.tracked()).toBeUndefined();
      }
    }
  });

  browserTest('EV04 native fill evidence survives beyond the former 2s button window', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://native-evidence.test', account = 'delayed-native-evidence', password = 'fixture-delayed-evidence';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSingle(run, origin);
    await run.load({ origin });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await run.page.locator('#help').click();
    await expect(run.page.locator('#user')).toHaveValue(account);
    await expect(run.page.locator('#password')).toHaveValue(password);
    expect(await run.page.locator('#password').evaluate((input) => input.matches(':autofill'))).toBe(true);
    await updateBeforeClick(run.page, '#login', '#password', 'same');
    await run.page.locator('#login').click({ delay: 2200 });
    await expect(run.page.getByText('Signed in')).toBeVisible();
    expect(await run.page.evaluate(() => JSON.parse(document.body.dataset.probe)))
      .toMatchObject({ nativeBefore: 'true', sameValue: 'true', atClick: 'false' });
    const hint = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    await confirmSavedHint(run, account);
    const saved = (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(saved).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret).toMatchObject({ url: origin, password });
    expect(await run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code)))
      .toEqual(expect.arrayContaining(['login-password-fill-confirmed', 'login-submitted']));
  });

  browserTest('EV06 form reset invalidates recorded native fill evidence', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://native-reset.test', account = 'reset-native-evidence', password = 'fixture-reset-evidence';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveReset(run, origin);
    await run.load({ origin });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await run.page.locator('#help').click();
    await expect(run.page.locator('#user')).toHaveValue(account);
    await expect(run.page.locator('#password')).toHaveValue(password);
    expect(await run.page.locator('#password').evaluate((input) => input.matches(':autofill'))).toBe(true);
    await run.page.evaluate(([account, password]) => {
      const user = document.getElementById('user');
      const pass = document.getElementById('password');
      user.setAttribute('value', account);
      pass.setAttribute('value', password);
      user.setAttribute('form', 'reset-form');
      pass.setAttribute('form', 'reset-form');
      const before = pass.value;
      pass.value = before;
      pass.setRangeText(before, 0, before.length, 'preserve');
    }, [account, password]);
    await expect.poll(() => run.page.locator('#password').evaluate((input) => input.matches(':autofill'))).toBe(false);
    await run.page.locator('#reset').click();
    await expect(run.page.locator('#user')).toHaveValue(account);
    await expect(run.page.locator('#password')).toHaveValue(password);
    await run.page.waitForTimeout(150);
    await run.page.evaluate(() => {
      const user = document.getElementById('user');
      const pass = document.getElementById('password');
      user.removeAttribute('form');
      pass.removeAttribute('form');
      if (pass.matches(':autofill')) {
        const before = pass.value;
        pass.value = before;
        pass.setRangeText(before, 0, before.length, 'preserve');
      }
    });
    await run.page.waitForTimeout(100);
    await expect.poll(() => run.page.locator('#password').evaluate((input) => input.matches(':autofill'))).toBe(false);
    await run.page.locator('#password').press('Enter');
    await run.page.waitForTimeout(700);
    await noSave(run);
    const codes = await run.worker.evaluate(() => secretBoxLoginTrace.read().events.map(({ code }) => code));
    expect(codes).toContain('login-password-fill-invalidated');
    expect(codes).not.toContain('login-password-fill-confirmed');
    expect(codes).not.toContain('login-submitted');
    expect((await run.ask({ type: 'items' })).items.filter((item) => item.account === account)).toHaveLength(0);
  });

  browserTest('EV05 a same-document route change invalidates native fill evidence', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://native-evidence.test', account = 'route-native-evidence', password = 'fixture-route-evidence';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSingle(run, origin);
    await run.load({ origin });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await run.page.locator('#help').click();
    await expect(run.page.locator('#user')).toHaveValue(account);
    expect(await run.page.locator('#password').evaluate((input) => input.matches(':autofill'))).toBe(true);
    await run.page.locator('#password').evaluate((input) => {
      const before = input.value;
      input.value = before;
      input.setRangeText(before, 0, before.length, 'preserve');
    });
    await expect.poll(() => run.page.locator('#password').evaluate((input) => input.matches(':autofill'))).toBe(false);
    await run.page.evaluate(() => history.pushState({}, '', '/relocated-route'));
    await run.page.waitForTimeout(100);
    await run.page.locator('#login').click();
    await expect(run.page.getByText('Signed in')).toBeVisible();
    await noSave(run);
    expect((await run.ask({ type: 'items' })).items.filter((item) => item.account === account)).toHaveLength(0);
  });

  async function pairedLogin(run, origin, account, password, keepMarker) {
    await run.load({ origin, paired: '1' });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await expect.poll(() => fillCodes(run)).toContain('page-monitor-ready');
    await run.page.evaluate(() => {
      const observed = new Set();
      const record = ({ isTrusted, target }) => {
        if (isTrusted && target.matches('input:autofill')) observed.add(target);
      };
      for (const type of ['input', 'change']) document.addEventListener(type, record, true);
      window.pairedFillObserved = () => ['user', 'password'].every((id) => observed.has(document.getElementById(id)));
    });
    await run.page.locator('#help').click();
    await expect.poll(() => run.page.evaluate(() => window.pairedFillObserved())).toBe(true);
    await expect(run.page.locator('#user')).toHaveValue(account);
    await expect(run.page.locator('#password')).toHaveValue(password);
    const markers = await run.page.evaluate((keep) => {
      const fields = [document.querySelector('#user'), document.querySelector('#password')];
      const states = fields.map((field) => {
        const native = field.matches(':autofill');
        const value = field.value;
        if (field.id !== keep) field.setRangeText(value, 0, value.length, 'preserve');
        return { native, stillMarked: field.matches(':autofill'), same: value === field.value };
      });
      // The widget switches to two steps without replacing either input.
      document.querySelector('#second').setAttribute('aria-hidden', 'true');
      document.querySelector('#second').style.display = 'none';
      return states;
    }, keepMarker);
    expect(markers).toEqual(['user', 'password'].map((id) => ({ native: true, stillMarked: id === keepMarker, same: true })));
    await expect(run.page.locator('#password')).toBeHidden();
    await run.page.locator('#advance').click();
    await expect(run.page.locator('#password')).toBeVisible();
    await expect(run.page.locator('#user')).toBeHidden();
    await noSave(run);
    expect(await run.tracked()).toBeUndefined();
  }

  const fillCodes = (run) => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map((event) => event.code));

  async function verifySplitSave(run, origin, account, password) {
    const hint = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    await expect(hint.getByText(origin, { exact: true })).toBeVisible();
    const matching = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(await matching()).toHaveLength(0);
    await hint.getByRole('button', { name: '保存登录信息' }).click();
    await expect(hint.getByText('已加密保存')).toBeVisible();
    const saved = await matching();
    expect(saved).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret).toMatchObject({ url: origin, password });
  }

  async function checkPair(page, account, password) {
    await expect(page.locator('input:autofill')).toHaveCount(2);
    await expect(page.locator('#user')).toHaveValue(account);
    await expect(page.locator('#password')).toHaveValue(password);
  }

  async function removePairMarkers(page) {
    const unchanged = await page.evaluate(() => {
      const fields = ['user', 'password'].map((id) => document.getElementById(id));
      const values = fields.map((field) => field.value);
      for (const field of fields) field.setRangeText(field.value, 0, field.value.length, 'preserve');
      document.querySelector('#second').style.display = 'none';
      return fields.every((field, index) => field.value === values[index] && !field.matches(':autofill'));
    });
    expect(unchanged).toBe(true);
    await expect(page.locator('#password')).toBeHidden();
  }

  async function submitObservedPair(run, origin, account, password) {
    await removePairMarkers(run.page);
    await run.page.locator('#advance').click();
    await expect(run.page.locator('#password')).toBeVisible();
    await expect(run.page.locator('#user')).toBeHidden();
    await noSave(run);
    await run.page.locator('#finish').click();
    await expect(run.page.getByText('Signed in')).toBeVisible();
    await expect.poll(() => fillCodes(run)).toEqual(expect.arrayContaining([
      'login-username-fill-confirmed', 'login-username-advanced', 'login-password-fill-confirmed', 'login-submitted',
    ]));
    await verifySplitSave(run, origin, account, password);
  }

  // Delay the extension's site authorization until after Chrome has filled the page.
  async function lateMonitor(run, origin, account, password, readOnly) {
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSplit(run, origin);
    await run.worker.evaluate((origin) => {
      const contains = chrome.permissions.contains;
      globalThis.restorePermissions = () => { chrome.permissions.contains = contains; };
      chrome.permissions.contains = (permissions, ...args) => permissions.origins?.includes(origin + '/*')
        ? Promise.resolve(false) : contains.call(chrome.permissions, permissions, ...args);
    }, appOrigin);
    try {
      await run.page.bringToFront();
      await run.page.goto(origin + '/fixture-login?paired=1');
      await run.worker.evaluate(() => secretBoxLoginTrace.start());
      await expect.poll(() => fillCodes(run)).toContain('page-monitor-node-permission-missing');
      await run.page.locator('#help').click();
      await checkPair(run.page, account, password);
      if (readOnly) await run.page.locator('input').evaluateAll((fields) => fields.forEach((field) => { field.readOnly = true; }));
      expect(await fillCodes(run)).not.toContain('page-monitor-ready');
    } finally {
      await run.worker.evaluate(() => globalThis.restorePermissions());
    }
    await run.worker.evaluate(async (url) => {
      const tab = (await chrome.tabs.query({})).find((tab) => tab.url === url);
      await chrome.tabs.sendMessage(tab.id, { type: 'site-monitor' });
    }, run.page.url());
    await expect.poll(() => fillCodes(run)).toContain('page-monitor-ready');
    await checkPair(run.page, account, password);
  }

  browserTest('UF01 native fill predates authorized monitoring', async ({ run }) => {
    const origin = 'https://late-fill.test', account = 'late-user', password = 'fixture-late-password';
    await lateMonitor(run, origin, account, password, false);
    await submitObservedPair(run, origin, account, password);
  });

  async function interceptFill(run, origin) {
    await serveSplit(run, origin);
    await run.page.addInitScript(() => {
      const observed = new Set();
      for (const type of ['input', 'change']) document.addEventListener(type, (event) => {
        if (!event.isTrusted || !event.target.matches('input:autofill')) return;
        observed.add(event.target);
        event.stopImmediatePropagation();
      }, true);
      window.bothIntercepted = () => ['user', 'password'].every((id) => observed.has(document.getElementById(id)));
      window.resetIntercepted = () => observed.clear();
    });
    await run.load({ origin, paired: '1' });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await expect.poll(() => fillCodes(run)).toContain('page-monitor-ready');
    await run.page.locator('#help').click();
    await expect.poll(() => run.page.evaluate(() => window.bothIntercepted())).toBe(true);
  }

  browserTest('UF01 page intercepts both native events at document capture', async ({ run }) => {
    const origin = 'https://intercepted-fill.test', account = 'captured-user', password = 'fixture-captured-password';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await interceptFill(run, origin);
    await checkPair(run.page, account, password);
    await submitObservedPair(run, origin, account, password);
  });

  browserTest.describe('native suggestions', () => {
    browserTest.use({ nativeChooser: true });
    browserTest('UF01 choose another Chrome suggestion before advancing', async ({ run }) => {
      test.setTimeout(60_000);
      const origin = 'https://selected-fill.test';
      const pairs = [['alpha-user', 'fixture-alpha-password'], ['bravo-user', 'fixture-bravo-password']];
      await run.unlock();
      for (const pair of pairs) await seedNativeAccount(run.context, origin, ...pair);
      await interceptFill(run, origin);
      const user = run.page.locator('#user');
      const initial = await user.inputValue();
      await checkPair(run.page, ...pairs.find(([account]) => account === initial));
      const [account, password] = pairs.find(([account]) => account !== initial);
      await run.page.evaluate(() => window.resetIntercepted());
      await user.click();
      // The chooser belongs to the disposable Chrome window, outside the document.
      if (process.platform === 'win32') {
        const choose = await nativePromptReader(run.context);
        expect(await choose(false, account), 'Chrome must expose the other account in its suggestion menu').toBe(true);
      } else {
        await user.press('ArrowDown');
        await user.press('ArrowDown');
        await user.press('Enter');
      }
      await checkPair(run.page, account, password);
      expect(await run.page.evaluate(() => window.bothIntercepted())).toBe(true);
      await submitObservedPair(run, origin, account, password);
    });
  });

  browserTest('UF02 typed credentials survive a parent redirect and are not offered twice', async ({ run }) => {
    test.setTimeout(75_000);
    const account = 'typed-user', password = 'fixture-typed-password';
    await run.unlock();
    await serveSplit(run, relatedSource, true);
    for (const repeat of [false, true]) {
      await run.load({ origin: relatedSource, style: 'parent-callback', outcome: 'redirect' });
      const widget = run.page.frameLocator('iframe[title="Login"]');
      await widget.locator('#user').fill('');
      await widget.locator('#user').pressSequentially(account);
      await expect(widget.locator('#user')).toHaveValue(account);
      await widget.locator('#advance').click();
      await expect(widget.locator('#password')).toBeVisible();
      await widget.locator('#password').fill('');
      await widget.locator('#password').pressSequentially(password);
      await expect(widget.locator('#password')).toHaveValue(password);
      await noSave(run);
      await widget.locator('#finish').press('Enter');
      await expect(run.page).toHaveURL(relatedTarget + '/callback-result');
      await expect(run.page.getByText('Sign out')).toBeVisible();
      if (!repeat) await verifySplitSave(run, relatedSource, account, password);
      else {
        await noSave(run);
        expect(run.saveFrames.size).toBe(0);
        expect((await run.ask({ type: 'items' })).items.filter((item) => item.account === account)).toHaveLength(1);
      }
    }
  });

  browserTest('UF03 native markers on temporarily read-only fields are ineligible at each step', async ({ run }) => {
    const origin = 'https://readonly-fill.test', account = 'readonly-user', password = 'fixture-readonly-password';
    await lateMonitor(run, origin, account, password, true);
    await run.page.locator('input').evaluateAll((fields) => fields.forEach((field) => { field.readOnly = false; }));
    await removePairMarkers(run.page);
    await run.page.locator('#finish').evaluate((button) => { button.onclick = null; });
    await run.page.locator('#advance').click();
    await run.page.locator('#finish').click();
    await expect.poll(() => fillCodes(run)).toEqual(expect.arrayContaining([
      'login-username-fill-ineligible', 'login-username-source-unverified',
      'login-password-fill-ineligible', 'login-password-source-unverified',
    ]));
    expect(await fillCodes(run)).not.toContain('login-submitted');
    const trace = await run.worker.evaluate(() => secretBoxLoginTrace.read());
    for (const event of trace.events) expect(event).toEqual({ ms: expect.any(Number), code: expect.stringMatching(/^[a-z-]+$/) });
    for (const text of [origin, account, password, '→']) expect(JSON.stringify(trace)).not.toContain(text);
    await run.worker.evaluate(() => secretBoxLoginTrace.stop());
    await run.page.locator('#finish').click();
    await noSave(run);
    expect(await run.worker.evaluate(() => secretBoxLoginTrace.read())).toEqual({ active: false, events: [] });
  });

  browserTest('FP01 paired native fills survive the switch to two steps without live markers', async ({ run }) => {
    const origin = 'https://paired-fill.test', account = 'paired-user', password = 'fixture-paired-password';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSplit(run, origin);
    await pairedLogin(run, origin, account, password);
    await run.page.locator('#finish').click();
    await expect(run.page.getByText('Signed in')).toBeVisible();
    await expect.poll(() => fillCodes(run)).toEqual(expect.arrayContaining([
      'login-username-fill-confirmed', 'login-username-advanced', 'login-password-fill-confirmed', 'login-submitted',
    ]));
    const hint = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    await expect(hint.getByText(origin, { exact: true })).toBeVisible();
    const matching = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(await matching()).toHaveLength(0);
    await hint.getByRole('button', { name: '保存登录信息' }).click();
    await expect(hint.getByText('已加密保存')).toBeVisible();
    const saved = await matching();
    expect(saved).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret).toMatchObject({ url: origin, password });
  });

  for (const keep of ['user', 'password']) {
    browserTest('FP02 a live ' + keep + ' marker does not displace the other field observation', async ({ run }) => {
      const origin = 'https://paired-live.test', account = 'live-user', password = 'fixture-paired-live';
      await run.unlock();
      await seedNativeAccount(run.context, origin, account, password);
      await serveSplit(run, origin);
      await pairedLogin(run, origin, account, password, keep);
      await run.page.locator('#finish').click();
      await expect(run.page.getByText('Signed in')).toBeVisible();
      await expect.poll(() => fillCodes(run)).toEqual(expect.arrayContaining([
        keep === 'user' ? 'login-password-fill-confirmed' : 'login-username-fill-confirmed',
        'login-username-advanced', 'login-submitted',
      ]));
      await run.waitForHint(saveTitle, account);
      await expectHintCount(run, saveTitle, 1);
    });
  }

  browserTest('FP02 conditional sign-in requires native evidence after keyboard selection', async ({ run }) => {
    const origin = 'https://paired-conditional.test', account = 'live-user', password = 'fixture-paired-live';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSplit(run, origin);
    // Conditional sign-in may defer native filling until a suggestion is selected.
    // Headless Chrome does not always expose the browser's chooser to keyboard input.
    await run.load({ origin, paired: '1', suggestion: '1' });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    const marked = () => run.page.locator('input:autofill').count();
    await run.page.locator('#user').click();
    const onFocus = await marked();
    await run.page.keyboard.press('ArrowDown');
    await run.page.keyboard.press('Enter');
    await noSave(run);
    expect(await run.tracked()).toBeUndefined();
    if (await marked() === 2) {
      console.log(onFocus ? 'FP02 native-fill-on-focus' : 'FP02 native-fill-after-keyboard');
      await expect(run.page.locator('#user')).toHaveValue(account);
      await expect(run.page.locator('#password')).toHaveValue(password);
      await run.page.locator('#advance').click();
      await run.page.locator('#finish').click();
      await run.waitForHint(saveTitle, account);
    } else {
      console.log('FP02 native-suggestion-unavailable');
      expect(await fillCodes(run)).not.toContain('login-submitted');
    }
  });

  browserTest('FP03 trace identifies invalidated observations and mismatched contexts independently for each step', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://paired-diagnostics.test', account = 'paired-trace', password = 'fixture-paired-trace';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveSplit(run, origin);
    for (const reason of ['invalidated', 'mismatch']) {
      await run.load({ origin });
      await run.worker.evaluate(() => secretBoxLoginTrace.start());
      await run.page.locator('#help').click();
      await run.page.locator('#finish').evaluate((button) => { button.onclick = null; });
      for (const [id, button, step] of [['user', 'advance', 'username'], ['password', 'finish', 'password']]) {
        await expect(run.page.locator('#' + id)).toHaveValue(id === 'user' ? account : password);
        await run.page.locator('#' + button).evaluate((control, { id, reason }) => {
          const field = document.getElementById(id);
          control.addEventListener('pointerdown', () => {
            const value = field.value;
            field.setRangeText(value, 0, value.length);
            if (reason === 'invalidated') {
              field.value = '';
              field.value = value;
            } else {
              const wrapper = document.createElement('span');
              wrapper.style.display = 'contents';
              field.before(wrapper);
              wrapper.appendChild(field);
            }
          }, { once: true });
        }, { id, reason });
        await run.page.locator('#' + button).click();
        await expect.poll(() => fillCodes(run)).toContain('login-' + step + '-fill-' + reason);
      }
      expect(await fillCodes(run)).not.toContain('login-submitted');
      const snapshot = await run.worker.evaluate(() => secretBoxLoginTrace.read());
      for (const event of snapshot.events) expect(event).toEqual({ ms: expect.any(Number), code: expect.stringMatching(/^[a-z-]+$/) });
      for (const text of [origin, account, password, '→']) expect(JSON.stringify(snapshot)).not.toContain(text);
      await run.worker.evaluate(() => secretBoxLoginTrace.stop());
      expect(await fillCodes(run)).toEqual([]);
    }
  });

  // A second navigation in an already activated tab may fill before the test starts observing.
  for (const action of ['switch', 'restore', 'replace', 'move', 'move-user', 'repurpose-user', 'cancel', 'lock']) {
    browserTest('FP04 previous paired password is rejected after ' + action, async ({ run }) => {
      const origin = 'https://paired-rejected.test', account = 'paired-original', password = 'fixture-paired-negative';
      await run.unlock();
      await seedNativeAccount(run.context, origin, account, password);
      await serveSplit(run, origin);
      const records = async () => (await run.ask({ type: 'items' })).items;
      const before = await records();
      await pairedLogin(run, origin, account, password);
      await expect.poll(() => fillCodes(run)).toContain('login-username-advanced');
      await run.page.evaluate((action) => {
        const user = document.querySelector('#user');
        const row = document.querySelector('#second');
        document.querySelector('#finish').textContent = 'Sign in';
        if (action === 'switch') user.value = 'different-user';
        if (action === 'restore') {
          const value = user.value;
          user.setRangeText('', 0, value.length);
          user.setRangeText(value, 0, 0);
        }
        if (action === 'replace') user.replaceWith(user.cloneNode());
        if (action === 'move') row.setAttribute('role', 'group');
        if (action === 'move-user') {
          const section = document.createElement('section');
          row.before(section);
          section.appendChild(user);
        }
        if (action === 'repurpose-user') user.autocomplete = 'one-time-code';
        if (action === 'cancel') document.querySelector('#cancel').onclick = null;
      }, action);
      if (action === 'cancel') await run.page.locator('#cancel').click();
      if (action === 'lock') {
        await run.ask({ type: 'lock' });
        await run.unlock();
      }
      await run.page.locator('#finish').click();
      await expect(run.page.getByText('Signed in')).toBeVisible();
      await noSave(run);
      expect(await fillCodes(run), action).not.toContain('login-submitted');
      expect(await run.tracked()).toBeUndefined();
      expect(run.saveFrames.size).toBe(0);
      expect(await records()).toEqual(before);
    });
  }

  async function expectNativeWidget(run, root, account, password) {
    // Activate Chrome's fill without starting Secret Box's background-click fill.
    await root.getByRole('button', { name: 'Help' }).click();
    await expect(root.locator('#password')).toHaveValue(password);
    await expect(root.locator('#user')).toHaveValue(account);
    expect(await root.locator('#password').evaluate((field) => !field.form && field.matches(':autofill'))).toBe(true);
    await noSave(run);
    expect(await run.tracked()).toBeUndefined();
  }

  browserTest('EV02 a native field event can validate a same-value update before the login press', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://native-event.test', account = 'native-event-user', password = 'fixture-event-password';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveWidget(run, origin);
    await run.load({ origin });
    await run.worker.evaluate(() => secretBoxLoginTrace.start());
    await expectNativeWidget(run, run.page, account, password);
    const field = run.page.locator('#password');
    await field.evaluate((input) => input.setRangeText(input.value, 0, input.value.length, 'preserve'));
    await expect(field).toHaveValue(password);
    expect(await field.evaluate((input) => input.matches(':autofill'))).toBe(false);
    await run.page.locator('#login').click();
    await expect(run.page.getByText('Signed in')).toBeVisible();
    await expect.poll(() => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map((e) => e.code)))
      .toEqual(expect.arrayContaining(['login-password-fill-confirmed', 'login-submitted']));
    const hint = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    await expect(hint.getByText(origin, { exact: true })).toBeVisible();
    expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
  });

  browserTest('EV03 a cancelled widget or a new session cannot consume an earlier native field event', async ({ run }) => {
    test.setTimeout(60_000);
    const origin = 'https://cancel-event.test', account = 'cancel-event-user', password = 'fixture-cancel-event';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveWidget(run, origin);
    const records = async () => (await run.ask({ type: 'items' })).items;
    const before = await records();
    for (const mode of ['cancel', 'lock']) {
      await run.load({ origin });
      await expectNativeWidget(run, run.page, account, password);
      await run.page.locator('#password').evaluate((field) => field.setRangeText(field.value, 0, field.value.length));
      if (mode === 'cancel') {
        // Keep the fields mounted so only the cancellation can invalidate the earlier evidence.
        await run.page.locator('#cancel').evaluate((button) => { button.onclick = null; });
        await run.page.locator('#cancel').click();
      } else {
        await run.ask({ type: 'lock' });
        await run.unlock();
      }
      await run.worker.evaluate(() => secretBoxLoginTrace.start());
      await expect(run.page.locator('#password')).toHaveValue(password);
      expect(await run.page.locator('#password').evaluate((field) => field.matches(':autofill'))).toBe(false);
      await run.page.locator('#login').click();
      await expect(run.page.getByText('Signed in')).toBeVisible();
      await expect.poll(() => run.worker.evaluate(() => secretBoxLoginTrace.read().events.map((e) => e.code)), { message: mode })
        .toContain('login-password-source-unverified');
      await noSave(run);
      expect(await run.tracked()).toBeUndefined();
      expect(await records()).toEqual(before);
    }
  });

  async function serveWidget(run, origin) {
    await run.context.route(origin + '/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/auth') return route.fulfill({ status: url.searchParams.has('fail') ? 401 : 200 });
      const blocks = url.searchParams.has('blocks');
      const open = blocks ? '<div>' : '<section role="group">';
      const close = blocks ? '</div>' : '</section>';
      return route.fulfill({ contentType: 'text/html', body: (blocks ? '<main role="group">' : '<main>') +
        '<button>Help</button>' + open + fields +
        '<button id="login" type="button"><span>Log in</span></button><button id="cancel">Cancel</button>' +
        '<button id="switch" aria-pressed="false">Continue</button>' + close +
        open + '<button id="other">Sign in</button>' + close + '</main>' +
        '<script>const main=document.querySelector("main"); async function login(){' +
        'const r=await fetch("/auth"+location.search,{method:"POST"});' +
        'main.innerHTML=r.ok?"<h1>Signed in</h1>":"<p role=alert>Login failed</p>"}' +
        'document.querySelector("#login").onclick=login;' +
        'document.querySelector("#password").onkeydown=e=>{if(e.key==="Enter")login()};' +
        'document.querySelector("#cancel").onclick=()=>{main.innerHTML="<h1>Cancelled</h1>"}</script>' });
    });
  }

  browserTest('AF01 Chrome fills a child widget before the parent POST and redirect', async ({ run }) => {
    test.setTimeout(60_000);
    const account = 'native-widget-user', password = 'fixture-widget-01';
    await run.unlock();
    await seedNativeAccount(run.context, relatedSource, account, password);
    await installParentCallback(run);
    await run.load({ origin: relatedSource, style: 'parent-callback', outcome: 'redirect' });
    const widget = run.page.frameLocator('iframe[title="Login"]');
    await widget.locator('main').evaluate((main) => {
      const button = main.querySelector('button');
      button.removeAttribute('type');
      button.onclick = () => main.ownerDocument.defaultView.parent.document.querySelector('#callBackForm').submit();
      main.appendChild(main.ownerDocument.createElement('div')).appendChild(button);
      main.insertAdjacentHTML('afterbegin', '<button>Help</button>');
    });
    await expectNativeWidget(run, widget, account, password);
    await widget.getByRole('button', { name: 'Sign in' }).click();
    await expect(run.page).toHaveURL(relatedTarget + '/callback-result');
    await expect(run.page.getByText('Sign out')).toBeVisible();
    const hint = await run.waitForHint(saveTitle, account);
    await expect(hint.getByText(relatedSource, { exact: true })).toBeVisible();
    await expectHintCount(run, saveTitle, 1);
    const matching = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    expect(await matching()).toHaveLength(0);
    await hint.getByRole('button', { name: '保存登录信息' }).click();
    await expect(hint.getByText('已加密保存')).toBeVisible();
    const saved = await matching();
    expect(saved).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret).toMatchObject({ url: relatedSource, password });
  });

  browserTest('AF02 Enter and click submit Chrome-filled widgets once for save and update', async ({ run }) => {
    test.setTimeout(90_000);
    await run.unlock();
    for (const update of [false, true]) {
      const origin = update ? otherOrigin : 'https://native-widget.test';
      const account = update ? 'outsider' : 'widget-account';
      const password = 'fixture-widget-02';
      await seedNativeAccount(run.context, origin, account, password);
      await serveWidget(run, origin);
      const matching = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
      for (let pass = 0; pass < 2; pass += 1) {
        const before = await matching();
        await run.load({ origin });
        await expectNativeWidget(run, run.page, account, password);
        if (update) {
          await run.page.locator('section').evaluateAll((widgets) => widgets.forEach((item) => item.removeAttribute('role')));
          await run.page.locator('#login span').click();
        } else await run.page.locator('#password').press('Enter');
        await expect(run.page.getByText('Signed in')).toBeVisible();
        const label = before.length ? '更新密码' : '保存登录信息';
        const hint = await run.waitForHint(saveTitle, account);
        await expectHintCount(run, saveTitle, 1);
        expect(await matching()).toEqual(before);
        await hint.getByRole('button', { name: label }).click();
        await expect(hint.getByText(before.length ? '密码已更新' : '已加密保存')).toBeVisible();
        const saved = await matching();
        expect(saved).toHaveLength(1);
        if (before.length) expect(saved[0].id).toBe(before[0].id);
        expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret).toMatchObject({ url: origin, password });
      }
    }
  });

  browserTest('AF03 unrelated, synthetic, cancelled and failed actions never save Chrome-filled credentials', async ({ run }) => {
    test.setTimeout(90_000);
    const origin = 'https://native-negative.test', account = 'negative-user', password = 'fixture-widget-03';
    await run.unlock();
    await seedNativeAccount(run.context, origin, account, password);
    await serveWidget(run, origin);
    const records = async () => (await run.ask({ type: 'items' })).items;
    const before = await records();
    for (const action of ['other', 'unmarked', 'shared', 'blocks', 'switch', 'cancel', 'synthetic', 'failure']) {
      const options = { origin };
      if (action === 'failure') options.fail = '1';
      if (action === 'blocks') options.blocks = '1';
      await run.load(options);
      await expectNativeWidget(run, run.page, account, password);
      if (action === 'unmarked' || action === 'shared' || action === 'blocks') {
        await run.page.locator('section').evaluateAll((widgets) => widgets.forEach((item) => item.removeAttribute('role')));
        if (action === 'shared') await run.page.locator('main').evaluate((main) => main.setAttribute('role', 'group'));
        await run.page.locator('#other').click();
      } else if (action === 'synthetic') await run.page.locator('#login').evaluate((button) => button.click());
      else await run.page.locator(action === 'failure' ? '#login' : '#' + action).click();
      const result = { cancel: 'Cancelled', synthetic: 'Signed in', failure: 'Login failed' }[action];
      if (result) await expect(run.page.getByText(result)).toBeVisible();
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
      expect(await records()).toEqual(before);
      if (action !== 'failure') expect(await run.tracked()).toBeUndefined();
    }

    let pending;
    await run.page.route(origin + '/auth?delay=1', (route) => { pending = route; });
    await run.load({ origin, delay: '1' });
    await expectNativeWidget(run, run.page, account, password);
    await run.page.locator('#login').click();
    await expect.poll(() => !!pending).toBe(true);
    await expect.poll(() => run.tracked()).toMatchObject({ input: false, staged: true });
    await run.page.locator('#cancel').click();
    await expect(run.page.getByText('Cancelled')).toBeVisible();
    await pending.fulfill({ status: 200 });
    await expect(run.page.getByText('Signed in')).toBeVisible();
    await expect.poll(() => run.tracked()).toBeUndefined();
    await noSave(run);
    expect(run.saveFrames.size).toBe(0);
    expect(await records()).toEqual(before);
  });

  browserTest('G10 user submits a single-page login after Chrome or Secret Box fills it', async ({ run }) => {
    test.setTimeout(90_000);
    const nativeAccount = 'native-fill-account';
    const nativeOrigin = 'https://native-fill-032.test';
    const nativePassword = 'native-fill-fixture';
    const records = async () => (await run.ask({ type: 'items' })).items;
    await run.unlock();
    const before = await records();
    await seedNativeAccount(run.context, nativeOrigin, nativeAccount, nativePassword);
    let failed = false;
    const serveLogin = async (route) => {
      if (new URL(route.request().url()).pathname === '/auth') return route.fulfill({ status: failed ? 401 : 200 });
      await route.fulfill({ contentType: 'text/html', body: '<main><h1>Fixture sign in</h1><form action="/auth">' + fields +
        '<button type="button" id="login">Log in</button><button type="button" id="cancel">Cancel</button></form></main>' +
        '<script>document.querySelector("#login").onclick=async()=>{const r=await fetch("/auth",{method:"POST"});' +
        'document.querySelector("main").innerHTML=r.ok?"<h1>Signed in</h1>":"<p role=alert>Login failed</p>"};' +
        'document.querySelector("#cancel").onclick=()=>{document.querySelector("main").innerHTML="<h1>Cancelled</h1>"}</script>' });
    };
    await run.context.route(nativeOrigin + '/**', serveLogin);
    await run.context.route(loginOrigin + '/**', serveLogin);
    for (const outcome of ['cancel', 'failure', 'success']) {
      failed = outcome === 'failure';
      await run.load({ origin: nativeOrigin });
      await run.page.getByRole('heading').click();
      await expect(run.page.locator('#password')).toHaveValue(nativePassword);
      expect(await run.page.locator('#password').evaluate((field) => field.matches(':autofill'))).toBe(true);
      await noSave(run);
      expect(await records()).toEqual(before);
      await run.page.locator(outcome === 'cancel' ? '#cancel' : '#login').click();
      await expect(run.page.getByText({ cancel: 'Cancelled', failure: 'Login failed', success: 'Signed in' }[outcome])).toBeVisible();
      if (outcome !== 'success') {
        await noSave(run);
        expect(await records()).toEqual(before);
      }
    }
    const prompt = await run.waitForHint(saveTitle, nativeAccount);
    await expectHintCount(run, saveTitle, 1);
    await prompt.getByRole('button', { name: '保存登录信息' }).click();
    await expect(prompt.getByText('已加密保存')).toBeVisible();
    const saved = (await records()).filter((item) => item.account === nativeAccount);
    expect(saved).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.password).toBe(nativePassword);
    const after = await records();
    await run.load({ origin: loginOrigin });
    await choose(run, 'Alice personal');
    await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
    await run.page.locator('#login').click();
    await expect(run.page.getByText('Signed in')).toBeVisible();
    await noSave(run);
    expect(await records()).toEqual(after);
  });
});

for (const flow of ['parent', 'split', 'concurrent-verification', 'unnamed']) {
  browserTest('C08 desktop Chrome comparison: ' + flow, async ({ run }) => {
    test.setTimeout(70_000);
    const origin = flow === 'parent' ? relatedSource : otherOrigin;
    const account = 'compare-' + flow;
    const update = flow === 'unnamed';
    const native = await chromium.launchPersistentContext('', {
      channel: 'chromium', headless: !inspectNativePrompts, executablePath: process.env.SECRET_BOX_CHROMIUM_EXECUTABLE,
      locale: 'en-US', args: ['--lang=en-US', '--force-renderer-accessibility'],
    });
    try {
      const internals = native.pages()[0];
      await internals.goto('chrome://password-manager-internals/');
      const site = await native.newPage();
      await run.unlock();
      if (update) await seedNativeAccount(native, origin, 'outsider', 'fixture-O1!');
      const fixture = async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/session') return route.fulfill({ status: 200, body: '{}' });
        if (url.pathname === '/activity') return route.fulfill({ status: 403, body: '' });
        const passwordStep = '<main id="user"><form method="post" action="/done">' +
          '<input id="password" type="password" autocomplete="current-password"><button>Continue</button></form></main>';
        const body = url.pathname === '/done' ? authenticated :
          url.pathname === '/password-step' || update ? passwordStep :
          flow === 'split' ? loginHtml('user-step') :
          '<main><form>' + fields + '<button>Continue</button></form></main>';
        return route.fulfill({ contentType: 'text/html', body });
      };
      if (flow === 'parent') {
        await installParentCallback(run);
        await installParentCallback({ page: site, context: native });
      } else {
        await site.route('https://**/*', fixture);
        await run.page.route(origin + '/**', fixture);
      }
      await run.load({ origin, outcome: 'same' });
      await site.bringToFront();
      await site.goto(run.page.url());
      const promptCount = async () => (await internals.locator('body').innerText()).split('Show password prompt').length - 1;
      const before = await promptCount();
      const readPrompt = inspectNativePrompts && await nativePromptReader(native);
      for (const page of [site, run.page]) {
        await page.bringToFront();
        const group = flow === 'parent' ? page.frameLocator('iframe[title="Login"]') : page;
        if (!update) await group.locator('#user').fill(account);
        if (flow === 'split') await page.locator('#login').click();
        await group.locator('#password').fill('fixture-comparison-secret');
        if (flow === 'parent') {
          await group.locator('main').evaluate((main) => {
            main.querySelector('button').onclick = () => main.ownerDocument.defaultView.parent.document.querySelector('#callBackForm').submit();
          });
          await group.getByRole('button', { name: 'Sign in' }).click();
        } else {
          if (flow === 'concurrent-verification') {
            await page.locator('form').evaluate((form) => {
              form.onsubmit = async (event) => {
                event.preventDefault();
                await Promise.all([fetch('/session', { method: 'POST' }), fetch('/activity')]);
                form.outerHTML = '<input autocomplete="one-time-code">';
              };
            });
          }
          await page.getByRole('button', { name: 'Continue' }).click();
        }
        if (flow === 'concurrent-verification') await expect(page.locator('[autocomplete=one-time-code]')).toBeVisible();
        else await expect(page.getByText('Sign out')).toBeVisible();
        if (page === site) {
          await expect.poll(promptCount, { timeout: 10_000 }).toBe(before + 1);
          if (readPrompt) await expect.poll(readPrompt).toEqual([update ? 'update' : 'save']);
        }
      }
      const hint = await run.waitForHint(saveTitle, update ? '更新密码' : account);
      await expectHintCount(run, saveTitle, 1);
      await expect(hint.getByRole('button', { name: update ? '更新密码' : '保存登录信息' })).toBeVisible();
      if (update) await expect(hint.locator('select option:checked')).toContainText('outsider');
      if (flow === 'concurrent-verification') {
        await expect(hint.getByText(/尚未确认登录成功/)).toBeVisible();
        for (const page of [site, run.page]) {
          await page.locator('main').evaluate((main, html) => { main.outerHTML = html; }, authenticated);
        }
        await expectHintCount(run, saveTitle, 1);
      }
      expect(await promptCount()).toBe(before + 1);
      expect(run.saveFrames.size).toBe(1);
    } finally {
      await native.close();
    }
  });
}

browserTest('AUDIT-011 G12 compares same-page save and navigated update with native Chrome', async ({ run }) => {
  test.setTimeout(90_000);
  const origin = 'https://login-save-parity.test';
  const account = 'parity-user';
  const original = 'first-fixture-secret';
  const changed = 'second-fixture-secret';
  async function fixture(route) {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/session') return route.fulfill({ status: 200, body: '{}' });
    const done = '<main><h1>Workspace</h1></main>';
    const form = '<main><form method="post" action="/done">' + fields +
      '<button type="submit">Continue</button></form></main>';
    const script = '<script>document.querySelector("form").onsubmit=async e=>{e.preventDefault();' +
      'await fetch("/api/session",{method:"POST"});document.body.innerHTML=' + JSON.stringify(done) + '}</script>';
    const html = url.pathname === '/done' ? done : form + (url.searchParams.has('ajax') ? script : '');
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
  }
  const native = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: !inspectNativePrompts, executablePath: process.env.SECRET_BOX_CHROMIUM_EXECUTABLE,
    locale: 'en-US', args: ['--lang=en-US', '--force-renderer-accessibility'],
  });
  try {
    await native.route('https://**/*', fixture);
    await run.context.route(origin + '/**', fixture);
    const internals = native.pages()[0];
    await internals.goto('chrome://password-manager-internals/');
    const site = await native.newPage();
    await run.unlock();
    const readPrompt = inspectNativePrompts && await nativePromptReader(native);
    for (const update of [false, true]) {
      if (update && !readPrompt) await seedNativeAccount(native, origin, account, original);
      await run.load(update ? { origin } : { origin, ajax: '1' });
      await internals.reload();
      await site.bringToFront();
      await site.goto(run.page.url());
      const promptCount = async () => (await internals.locator('body').innerText()).split('Show password prompt').length - 1;
      const previousPrompts = await promptCount();
      const password = update ? changed : original;
      for (const page of [site, run.page]) {
        await page.bringToFront();
        await page.locator('#user').fill(account);
        await page.locator('#password').fill(password);
        await page.getByRole('button', { name: 'Continue' }).click();
        await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible();
        if (page === site && readPrompt) {
          await expect.poll(readPrompt).toEqual([update ? 'update' : 'save']);
          if (!update) expect(await readPrompt(true)).toEqual(['save']);
          else await site.keyboard.press('Escape');
        }
      }
      await expect.poll(promptCount, { timeout: 10_000 }).toBe(previousPrompts + 1);
      const hint = await run.waitForHint(saveTitle, account);
      await expectHintCount(run, saveTitle, 1);
      const records = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
      if (update) {
        const [item] = await records();
        await expect(hint.getByRole('button', { name: '更新密码' })).toBeVisible();
        await hint.getByRole('button', { name: '保留原密码' }).click();
        await expect.poll(async () => (await run.hints(saveTitle)).length).toBe(0);
        expect((await run.ask({ type: 'detail', itemId: item.id })).secret.password).toBe(original);
      } else {
        expect(await records()).toHaveLength(0);
        await hint.getByRole('button', { name: '保存登录信息' }).click();
        await expect(hint.getByText('已加密保存')).toBeVisible();
        const saved = await records();
        expect(saved).toHaveLength(1);
        expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret.password).toBe(original);
      }
    }
    if (readPrompt) {
      await site.bringToFront();
      await site.goto(origin + '/fixture-login');
      await site.locator('main').click({ position: { x: 2, y: 2 } });
      await expect(site.locator('#password')).toHaveValue(original);
      expect(await site.locator('#password').evaluate((field) => field.matches(':autofill'))).toBe(true);
    }
  } finally {
    await native.close();
  }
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

browserTest('PARITY-007 change-password uses the confirmed new field and a metadata-selected match', async ({ run }) => {
  await run.unlock();
  const { binding } = await run.ask({ type: 'state' });
  const { items } = await run.ask({ type: 'items' });
  const alice = items.find((item) => item.account === 'alice');
  await run.worker.evaluate(({ bindingId, id }) => chrome.storage.local.set({ ['account-used:' + bindingId + ':' + id]: Date.now() }),
    { bindingId: binding.bindingId, id: alice.id });
  await run.load({ style: 'change-no-user' });
  await run.page.locator('#password').fill(secretFixtures.alice);
  await run.page.locator('#fresh').fill('new-role-fixture');
  await run.page.locator('#confirm').fill('mismatch-fixture');
  await noSave(run);
  await run.page.locator('#confirm').fill('new-role-fixture');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.locator('select')).toHaveValue(alice.id);
  await expect(save.getByRole('button', { name: '更新密码' })).toBeEnabled();
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByText('密码已更新')).toBeVisible();
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe('new-role-fixture');
});

browserTest('C04 a marked username follows the same login into a new password frame', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  const origin = 'https://unmarked.fixture-user.test';
  const fingerprint = (value) => createHash('sha256').update(value).digest('base64');
  for (const scenario of ['linked', 'in-form', 'unrelated', 'search', 'otp', 'expired']) {
    await test.step(scenario, async () => {
      await run.load({ style: 'user-step', origin });
      const prior = 'prior-' + scenario;
      const destination = (scenario === 'unrelated' ? otherOrigin : origin) +
        (scenario === 'in-form' ? '/password-step-with-user' : '/password-step');
      await run.page.locator('form').evaluate((form, { destination, scenario }) => {
        const input = form.querySelector('input');
        if (scenario === 'search') input.type = 'search';
        if (scenario === 'otp') input.autocomplete = 'one-time-code';
        form.removeAttribute('action');
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          const child = document.createElement('iframe');
          child.src = destination;
          form.replaceWith(child);
        });
      }, { destination, scenario });
      await run.page.locator('#user').fill(scenario === 'otp' ? '681299' : prior);
      await run.page.locator('#login').click();
      const field = run.page.frameLocator('iframe[src^="https://"]').locator('#password');
      await expect(field).toBeVisible();
      await run.worker.evaluate(async ({ url, expire }) => {
        const tab = (await chrome.tabs.query({})).find((candidate) => candidate.url === url);
        await chrome.tabs.sendMessage(tab.id, { type: 'site-monitor' });
        if (!expire) return;
        // Move the candidate past its five-minute lifetime, keeping fresh input
        // timestamps consistent between the isolated renderer and the worker.
        const advance = () => {
          const now = Date.now.bind(Date);
          Date.now = () => now() + 301_000;
        };
        await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: advance });
        advance();
      }, { url: run.page.url(), expire: scenario === 'expired' });
      const priorId = (await run.tracked())?.id;
      await expect.poll(async () => {
        const login = await run.tracked();
        if (login?.staged && login.id !== priorId && login.source.frameId > 0) return true;
        await field.clear();
        await field.fill('frame-password-' + scenario);
        return false;
      }).toBe(true);
      const login = await run.tracked();
      expect(login.source.origin).toBe(new URL(destination).origin);
      const expected = scenario === 'linked' ? prior : scenario === 'in-form' ? 'inside-account' : undefined;
      expect(login.signature.accountHash).toBe(expected && fingerprint(expected));
      await noSave(run);
    });
  }
});

browserTest('C07 review a preferred password-only update and authorize only the chosen record', async ({ run }) => {
  test.setTimeout(60_000);
  const submit = async (password, account) => {
    await run.load({ style: account ? 'native' : 'password-only', origin: loginOrigin });
    if (account) await run.page.locator('#user').fill(account);
    await run.page.locator('#password').fill(password);
    await run.page.locator('#login').click();
    await expect(run.page).toHaveURL(loginOrigin + '/done');
  };
  await submit('locked-password');
  const locked = await run.waitForHint(saveTitle, '更新密码');
  await expect(locked.getByText('解锁以比较已有账号')).toHaveCount(0);
  await expect(locked.locator('select')).toHaveCount(1);
  await expect(locked.locator('select option:not([disabled])')).toHaveCount(1);
  await expect(locked.getByRole('button', { name: '解锁以更新密码' })).toBeVisible();
  await expect(locked.getByRole('button', { name: '更新密码', exact: true })).toHaveCount(0);
  await locked.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(async () => (await run.hints(saveTitle)).length).toBe(0);
  await run.unlock();
  const { binding } = await run.ask({ type: 'state' });
  const { items } = await run.ask({ type: 'items' });
  const alice = items.find((item) => item.account === 'alice');
  const bob = items.find((item) => item.account === 'bob');
  const detail = (item) => run.ask({ type: 'detail', itemId: item.id });
  const original = await Promise.all([detail(alice), detail(bob)]);
  expect(original.map((record) => record.secret.password)).toEqual([secretFixtures.alice, secretFixtures.bob]);
  await run.worker.evaluate((key) => chrome.storage.local.set({ [key]: Date.now() + 60_000 }),
    'account-used:' + binding.bindingId + ':' + alice.id);
  await submit('cancel-password');
  const cancel = await run.waitForHint(saveTitle, '更新密码');
  await expect(cancel.locator('select')).toHaveValue(alice.id);
  await cancel.getByRole('button', { name: '保留原密码' }).click();
  expect(await Promise.all([detail(alice), detail(bob)])).toEqual(original);

  await submit('chosen-password');
  const update = await run.waitForHint(saveTitle, '更新密码');
  await expectHintCount(run, saveTitle, 1);
  await expect(update.locator('select option:not([disabled])')).toHaveCount(1);
  await expect(update.locator('select')).toHaveValue(alice.id);
  await update.getByRole('button', { name: '更新密码' }).click();
  await expect(update.getByText('密码已更新')).toBeVisible();
  expect(await detail(alice)).toMatchObject({ summary: { account: 'alice' }, secret: { password: 'chosen-password' } });
  expect(await detail(bob)).toEqual(original[1]);
  await submit('chosen-password');
  const repeated = await run.waitForHint(saveTitle, '更新密码');
  await expect(repeated.locator('select option:not([disabled])')).toHaveCount(1);
  await expect(repeated.locator('select')).toHaveValue(alice.id);
  await repeated.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();
  await noSave(run);
  const settled = (await run.ask({ type: 'items' })).items;

  const fingerprint = createHash('sha256').update(loginOrigin).digest('base64');
  await run.worker.evaluate((key) => chrome.storage.local.set({ [key]: { blocked: true } }),
    'save-prompt:' + binding.bindingId + ':' + fingerprint);
  await submit('blocked-password', 'blocked-account');
  await expect.poll(async () => (await run.tracked())?.hintId).toEqual(expect.any(String));
  await noSave(run);
  const after = (await run.ask({ type: 'items' })).items;
  expect(after).toEqual(settled);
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

browserTest('PARITY-023 a metadata match keeps an update prompt instead of hiding it', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native' });
  await run.fill('alice', 'changed-before-duplicate');
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await run.page.locator('#password').fill(secretFixtures.alice);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBe(loginOrigin);
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(loginOrigin + '/done');
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.getByRole('button', { name: '更新密码' })).toBeEnabled();
  await save.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();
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

browserTest('PARITY-013 authorized child frames are monitored under excluded parents while fill still requires same-origin ancestors', async ({ run }) => {
  await run.unlock();
  await run.page.goto(appOrigin + '/frame-root?style=parent');
  const child = run.page.frameLocator('iframe[title=first]');
  await child.locator('#user').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'Alice personal');
  await expectHintCount(run, accountsTitle, 1);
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

browserTest('PARITY-017 removing a submitted frame with a successful source request can confirm its own attempt', async ({ run }) => {
  await run.unlock();
  for (const outcome of ['detach', 'replace', 'navigate']) {
    await run.load({ style: 'parent', origin: otherOrigin });
    const first = run.page.frameLocator('iframe[title=first]');
    await first.locator('form').evaluate((form, outcome) => form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (outcome === 'detach') void fetch('/api-login', { method: 'POST' });
    }), outcome);
    await first.locator('#user').fill('removed-frame-' + outcome);
    await first.locator('#password').fill('removed-frame-password');
    await first.locator('#password').press('Escape');
    await first.locator('#login').click();
    await expect.poll(() => run.tracked()).toMatchObject({ input: false, staged: true });
    if (outcome === 'detach') await expect.poll(() => run.tracked()).toMatchObject({ requestSucceeded: true });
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

browserTest('AUDIT-001 custom login uses the interacted light or shadow widget and keeps its sibling separate', async ({ run }) => {
  test.setTimeout(55_000);
  await run.unlock();
  const widgets = [['none', 'link'], ['none', 'div'], ['none', 'button'], ['password', 'button'], ['both', 'button']];
  const variants = widgets.flatMap(([annotations, action]) => [false, true].map((shadow) => ({ shadow, annotations, action })));
  for (const { shadow, annotations, action } of variants) {
    await run.load({ origin: otherOrigin, style: 'dynamic' });
    await run.page.locator('main').evaluate((host, { shadow, annotations, action }) => {
      host.replaceChildren();
      const root = shadow ? host.attachShadow({ mode: 'open' }) : host;
      const actions = {
        link: '<a href="javascript:void(0)">Weiter</a>',
        div: '<div>Weiter</div>',
        button: '<span role="button" tabindex="0">Weiter</span>',
      };
      for (const id of ['left-widget', 'right-widget']) {
        const widget = document.createElement('section');
        widget.id = id;
        widget.innerHTML = (annotations === 'both' ? '<input type="text" autocomplete="username">' : '<input type="text">') +
          (annotations === 'none' ? '<input type="password">' : '<input autocomplete="current-password" type="password">') +
          actions[action];
        root.appendChild(widget);
        widget.lastElementChild.addEventListener('click', async () => {
          await fetch('/session/widget');
          for (const field of widget.querySelectorAll('input')) field.disabled = true;
        });
      }
    }, { shadow, annotations, action });
    const left = run.page.locator('#left-widget');
    const right = run.page.locator('#right-widget');
    const account = 'widget-' + (shadow ? 'shadow' : 'light') + '-' + annotations + '-' + action;
    await left.locator('[type=text]').fill('other-widget-fixture');
    await left.locator('[type=password]').fill('fixture-other-widget');
    await right.locator('[type=text]').fill(account);
    await right.locator('[type=password]').fill('fixture-widget-secret');
    await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
    await right.locator('[type=password]').press('Escape');
    await right.getByText('Weiter', { exact: true }).click();
    const save = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    await expect(left.locator('[type=password]')).toBeEnabled();
    await expect(right.locator('[type=password]')).toBeDisabled();
    await save.getByRole('button', { name: '保存登录信息' }).click();
    await expect(save.getByText('已加密保存')).toBeVisible();
    const { items } = await run.ask({ type: 'items' });
    expect(items.some((item) => item.account === 'other-widget-fixture')).toBe(false);
    const item = items.find((item) => item.account === account);
    expect((await run.ask({ type: 'detail', itemId: item.id })).secret.password).toBe('fixture-widget-secret');
  }
});

browserTest('AUDIT-003 custom verification actions require a source request and only offer manual confirmation', async ({ run }) => {
  test.setTimeout(65_000);
  await run.unlock();
  const actions = {
    link: '<a href="javascript:void(0)">Weiter</a>',
    div: '<div>Weiter</div>',
    toggle: '<button aria-pressed="false">Show</button>',
    reset: '<button type="reset">Reset</button>',
    cancel: '<div>Cancel</div>',
    navigate: '<a href="#public">Learn more</a>',
    click: '<div>Weiter</div>',
    route: '<div>Weiter</div>',
  };
  for (const [kind, action] of Object.entries(actions)) {
    await run.load({ origin: otherOrigin, style: 'dynamic' });
    await run.page.locator('main').evaluate((host, { kind, action }) => {
      host.innerHTML = '<section role="form"><input type="text"><input type="password">' + action + '</section>';
      const group = host.firstElementChild;
      group.lastElementChild.addEventListener('click', async () => {
        if (kind === 'click') return;
        if (kind === 'route') history.pushState({}, '', '/verification');
        else await fetch('/session/step', { method: 'POST' });
        group.innerHTML = '<label>Code<input autocomplete="one-time-code"></label>';
      });
    }, { kind, action });
    const account = 'challenge-' + kind;
    const group = run.page.locator('section[role=form]');
    await group.locator('[type=text]').fill(account);
    await group.locator('[type=password]').fill('widget-verification-fixture');
    await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
    await group.locator('[type=password]').press('Escape');
    await group.locator(':scope > :last-child').click();
    if (kind !== 'click') await expect(group.locator('[autocomplete=one-time-code]')).toBeVisible();
    if (kind === 'link' || kind === 'div') {
      const hint = await run.waitForHint(saveTitle, '尚未确认登录成功');
      await expect(hint.getByText(account, { exact: true })).toBeVisible();
      await hint.getByRole('button', { name: '忽略' }).click();
    } else {
      await noSave(run);
    }
    expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
  }
});

browserTest('AUDIT-001 one change action keeps unmarked old, new and confirmation fields together', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'dynamic' });
  await run.page.locator('main').evaluate((host) => {
    host.innerHTML = '<div><input type="text"><input type="password"><button aria-pressed="false">Show</button></div>' +
      '<div><input type="text"><input type="password"><button aria-pressed="false">Show</button></div>' +
      '<input type="password"><button>Apply</button>';
    host.lastElementChild.addEventListener('click', async () => {
      await fetch('/session/change', { method: 'POST' });
      host.remove();
    });
  });
  await run.page.locator('main input[type=text]').first().fill('alice');
  const passwords = run.page.locator('main input[type=password]');
  await passwords.nth(0).fill(secretFixtures.alice);
  await passwords.nth(1).fill('fixture-new-widget-secret');
  await passwords.nth(2).fill('fixture-new-widget-secret');
  await expect.poll(() => run.tracked()).toMatchObject({ staged: true, signature: { changePassword: true } });
  await run.page.getByRole('button', { name: 'Apply' }).click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByText('密码已更新')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const alice = items.find((item) => item.account === 'alice');
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe('fixture-new-widget-secret');
});

async function prepareHeldLogin(run, account, password, declaredAction, submitterOverrides = false) {
  await run.load({ origin: otherOrigin, style: 'dynamic' });
  await run.page.locator('form').evaluate((form, { action, submitterOverrides }) => {
    const button = form.querySelector('button');
    button.type = 'submit';
    form.action = submitterOverrides ? '/form-entry' : action;
    form.method = submitterOverrides ? 'get' : 'post';
    if (submitterOverrides) {
      button.formAction = action;
      button.formMethod = 'post';
    }
    form.addEventListener('submit', (event) => event.preventDefault());
  }, { action: declaredAction, submitterOverrides });
  await run.fill(account, password);
  await run.page.locator('#login').click();
  await expect.poll(() => run.tracked()).toMatchObject({ input: false, staged: true });
}

async function holdFixtureRequest(run, path) {
  const received = Promise.withResolvers();
  const release = Promise.withResolvers();
  await run.context.route(otherOrigin + path, async (route) => {
    received.resolve();
    const status = await release.promise;
    await route.fulfill({ status, body: '' });
  });
  return { received: received.promise, release: release.resolve };
}

browserTest('C03 an actionless POST is not blocked or confirmed by an unrelated GET', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  for (const success of [true, false]) {
    for (const postFirst of [true, false]) {
      const account = 'actionless-' + success + '-' + postFirst;
      await run.load({ origin: otherOrigin, style: 'dynamic' });
      await run.page.locator('main').evaluate((host, fields) => {
        host.innerHTML = '<form>' + fields + '<button>Continue</button></form>';
        host.firstElementChild.onsubmit = (event) => event.preventDefault();
      }, fields);
      await run.fill(account, 'fixture-actionless');
      await run.page.locator('form button').click();
      await expect.poll(() => run.tracked()).toMatchObject({ input: false, staged: true });
      const post = await holdFixtureRequest(run, '/session');
      const get = await holdFixtureRequest(run, '/activity');
      try {
        await run.page.evaluate(() => {
          window.finished = Promise.all([fetch('/session', { method: 'POST' }), fetch('/activity')]);
        });
        await Promise.all([post.received, get.received]);
        await expect.poll(async () => (await run.tracked())?.ajaxRequests?.length).toBe(2);
        await run.page.locator('main form').evaluate((form) => form.remove());
        (postFirst ? post : get).release(postFirst === success ? 200 : 403);
        if (postFirst && success) await run.waitForHint(saveTitle, account);
        else await noSave(run);
        (postFirst ? get : post).release(postFirst === success ? 403 : 200);
        await run.page.evaluate(async () => { await window.finished; });
        if (success) {
          await run.waitForHint(saveTitle, account);
          await expectHintCount(run, saveTitle, 1);
        } else {
          await noSave(run);
          expect(run.saveFrames.size).toBe(0);
        }
        expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
      } finally {
        post.release(503);
        get.release(503);
        await run.context.unroute(otherOrigin + '/session');
        await run.context.unroute(otherOrigin + '/activity');
      }
    }
  }
});

browserTest('C03 a background POST cannot confirm an unsubmitted draft with a competing GET', async ({ run }) => {
  await run.unlock();
  await run.load({ origin: otherOrigin, style: 'dynamic' });
  await run.page.locator('main').evaluate((host, fields) => {
    host.innerHTML = '<section role="group">' + fields + '</section>';
  }, fields);
  await run.fill('draft-background', 'fixture-unsubmitted');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  const get = await holdFixtureRequest(run, '/activity');
  try {
    await run.page.evaluate(() => { window.activity = fetch('/activity'); });
    await get.received;
    await run.page.locator('section').evaluate(async (group) => {
      await fetch('/metrics', { method: 'POST' });
      group.remove();
    });
    await expect.poll(async () => (await run.tracked())?.ajaxRequests?.map((entry) => entry.outcome))
      .toEqual(['pending', 'success']);
    await noSave(run);
    get.release(403);
    await run.page.evaluate(async () => { await window.activity; });
    await expect.poll(async () => (await run.tracked())?.ajaxRequests?.map((entry) => entry.outcome))
      .toEqual(['failure', 'success']);
    await noSave(run);
    expect(run.saveFrames.size).toBe(0);
    expect((await run.ask({ type: 'items' })).items.some((item) => item.account === 'draft-background')).toBe(false);
  } finally {
    get.release(503);
    await run.context.unroute(otherOrigin + '/activity');
  }
});

for (const outcome of ['completed', 'expired', 'cancelled', 'replaced']) {
  browserTest('C05 password draft after a verification step: ' + outcome, async ({ run }) => {
    test.setTimeout(165_000);
    await run.unlock();
    await run.load({ origin: otherOrigin, style: 'dynamic' });
    const account = 'challenge-' + outcome;
    await run.fill(account, 'fixture-verification-secret');
    await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: true });
    await run.page.locator('main').evaluate(async (host) => {
      await fetch('/session', { method: 'POST' });
      host.innerHTML = '<form><input autocomplete="one-time-code"><button type="button">Cancel verification</button></form>';
    });
    await expect.poll(async () => (await run.tracked())?.progressDeadline).toBeTruthy();
    const attempt = await run.tracked();
    expect(attempt.progressDeadline - attempt.submittedAt).toBeGreaterThan(90_000);
    expect(attempt.progressDeadline - attempt.submittedAt).toBeLessThanOrEqual(300_000);
    await noSave(run);
    if (outcome === 'cancelled') {
      await run.page.getByRole('button', { name: 'Cancel verification' }).click();
      await expect.poll(() => run.tracked()).toBeUndefined();
    } else if (outcome === 'replaced') {
      await run.page.locator('main').evaluate((host, fields) => {
        host.insertAdjacentHTML('afterend', '<form>' + fields + '</form>');
      }, fields);
      await run.fill('replacement', 'different-fixture');
      await expect.poll(async () => (await run.tracked())?.id).not.toBe(attempt.id);
    } else {
      // Let the actual isolated content script timer run, together with
      // the independent service worker and offscreen vault clocks.
      const until = outcome === 'expired' ? attempt.progressDeadline + 1_000 : attempt.submittedAt + 91_000;
      await run.page.waitForTimeout(Math.max(0, until - Date.now()));
      expect(Date.now()).toBeGreaterThan(attempt.submittedAt + 90_000);
      await noSave(run);
      expect((await run.ask({ type: 'state' })).pendingSite).toBe(outcome === 'expired' ? undefined : otherOrigin);
    }
    await run.page.locator('main').evaluate((host, html) => { host.outerHTML = html; }, authenticated);
    if (outcome === 'completed') {
      await run.waitForHint(saveTitle, account);
      await expectHintCount(run, saveTitle, 1);
    } else {
      await noSave(run);
      expect(run.saveFrames.size).toBe(0);
    }
    expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
  });
}

browserTest('G05 concurrent login and unrelated responses are attributed in either order', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  for (const success of [false, true]) {
    for (const loginFirst of [true, false]) {
      const account = 'concurrent-' + success + '-' + loginFirst;
      await prepareHeldLogin(run, account, 'fixture-concurrent-secret', success ? '/session-check' : '/form-entry', success);
      const login = await holdFixtureRequest(run, '/session-check');
      const other = await holdFixtureRequest(run, '/form-entry');
      try {
        await run.page.evaluate(() => {
          window.requestsFinished = Promise.all([fetch('/session-check', { method: 'POST' }), fetch('/form-entry')]);
        });
        await Promise.all([login.received, other.received]);
        await run.page.locator('main form').evaluate((form) => form.remove());
        (loginFirst ? login : other).release(loginFirst === success ? 200 : 403);
        if (!success || !loginFirst) await noSave(run);
        (loginFirst ? other : login).release(loginFirst === success ? 403 : 200);
        await run.page.evaluate(async () => { await window.requestsFinished; });
        if (success) {
          const hint = await run.waitForHint(saveTitle, account);
          await expectHintCount(run, saveTitle, 1);
          await hint.getByRole('button', { name: '保存登录信息' }).click();
          await expect(hint.getByText('已加密保存')).toBeVisible();
        } else {
          await noSave(run);
          expect(run.saveFrames.size).toBe(0);
        }
        const records = (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
        expect(records).toHaveLength(success ? 1 : 0);
        if (success) expect((await run.ask({ type: 'detail', itemId: records[0].id })).secret.password).toBe('fixture-concurrent-secret');
      } finally {
        login.release(503);
        other.release(503);
        await run.context.unroute(otherOrigin + '/session-check');
        await run.context.unroute(otherOrigin + '/form-entry');
      }
    }
  }
});

async function restartRequestWorker(run) {
  const cdp = await run.context.newCDPSession(run.control);
  try {
    await run.worker.evaluate(() => { globalThis.firstWorkerInstance = true; });
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    await run.ask({ type: 'state' });
    await expect.poll(() => run.context.serviceWorkers().find((worker) => worker.url() === run.worker.url())
      ?.evaluate(() => typeof globalThis.firstWorkerInstance).catch(() => 'stopping')).toBe('undefined');
  } finally {
    await cdp.detach();
  }
}

browserTest('G05 restored URL-only evidence cannot override a competing login failure', async ({ run }) => {
  await run.unlock();
  const account = 'legacy-request';
  await prepareHeldLogin(run, account, 'legacy-secret', '/form-entry');
  const login = await holdFixtureRequest(run, '/auth');
  const unrelated = await holdFixtureRequest(run, '/form-entry');
  try {
    await run.page.evaluate(() => { window.finished = Promise.all([fetch('/auth', { method: 'POST' }), fetch('/form-entry')]); });
    await Promise.all([login.received, unrelated.received]);
    await expect.poll(async () => (await run.tracked())?.ajaxRequests?.length).toBe(2);
    const { source } = await run.tracked();
    await run.control.evaluate(async (tabId) => {
      const key = 'login-navigation:' + tabId;
      const entry = (await chrome.storage.session.get(key))[key];
      delete entry.signature.formMethod;
      for (const request of entry.ajaxRequests) {
        delete request.method;
        delete request.startedAt;
      }
      await chrome.storage.session.set({ [key]: entry });
    }, source.tabId);
    await restartRequestWorker(run);
    await run.page.locator('form').evaluate((form) => form.remove());
    unrelated.release(200);
    await noSave(run);
    login.release(403);
    await run.page.evaluate(async () => { await window.finished; });
    await noSave(run);
    expect(run.saveFrames.size).toBe(0);
    expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
  } finally {
    login.release(503);
    unrelated.release(503);
  }
});

for (const timing of ['during-submit', 'restart-before-staging', 'prior-request']) {
  browserTest('G08 input draft hands only the actual submit handler request to its form: ' + timing, async ({ run }) => {
    const account = 'handoff-' + timing;
    await run.unlock();
    await run.load({ origin: otherOrigin, style: 'dynamic' });
    await run.page.locator('form').evaluate((form, timing) => {
      form.method = 'post';
      form.querySelector('button').type = 'submit';
      form.onsubmit = (event) => {
        event.preventDefault();
        if (timing !== 'prior-request') window.finished = fetch(form.action, { method: 'POST' });
      };
    }, timing);
    await run.fill(account, 'fixture-handoff-value');
    await expect.poll(() => run.tracked()).toMatchObject({ input: true });
    const { source } = await run.tracked();
    const injection = { tabId: source.tabId, documentIds: [source.documentId] };
    // Delay delivery to the worker while the real form submit listener starts fetch.
    await run.control.evaluate((target) => chrome.scripting.executeScript({ target, func: () => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      const gate = Promise.withResolvers();
      globalThis.deliverNativeSubmission = gate.resolve;
      chrome.runtime.sendMessage = (...args) => args[0]?.type === 'site-submit'
        ? gate.promise.then(() => send(...args)) : send(...args);
    } }), injection);
    const held = await holdFixtureRequest(run, '/api-login');
    try {
      if (timing === 'prior-request') {
        await run.page.evaluate(() => { window.finished = fetch('/api-login', { method: 'POST' }); });
        await held.received;
      }
      await run.page.locator('#login').click();
      await held.received;
      await expect.poll(() => run.tracked()).toMatchObject({ input: true, ajaxRequests: [{ outcome: 'pending' }] });
      if (timing === 'restart-before-staging') await restartRequestWorker(run);
      await run.control.evaluate((target) => chrome.scripting.executeScript({ target,
        func: () => globalThis.deliverNativeSubmission() }), injection);
      await expect.poll(() => run.control.evaluate(async (id) => (await chrome.storage.session.get('login-navigation:' + id))['login-navigation:' + id]?.input,
        source.tabId)).toBe(false);
      await run.page.locator('form').evaluate((form) => form.remove());
      held.release(200);
      await run.page.evaluate(async () => { await window.finished; });
      if (timing === 'prior-request') {
        await noSave(run);
        expect(run.saveFrames.size).toBe(0);
      } else {
        const prompt = await run.waitForHint(saveTitle, account);
        await expectHintCount(run, saveTitle, 1);
        await prompt.getByRole('button', { name: '保存登录信息' }).click();
        await expect(prompt.getByText('已加密保存')).toBeVisible();
      }
      const records = (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
      expect(records).toHaveLength(timing === 'prior-request' ? 0 : 1);
      if (records.length) expect((await run.ask({ type: 'detail', itemId: records[0].id })).secret.password).toBe('fixture-handoff-value');
    } finally {
      held.release(503);
    }
  });
}

for (const outcome of ['success', 'failure', 'expired', 'replaced', 'revoked']) {
  browserTest('G08 in-flight login survives real worker restart only while eligible: ' + outcome, async ({ run }) => {
    test.setTimeout(45_000);
    await run.unlock();
    const account = 'worker-recovery-' + outcome;
    const password = 'worker-recovery-secret!';
    const path = '/worker-session?ticket=private-request-value';
    let settings;
    const extensionId = new URL(run.worker.url()).hostname;
    if (outcome === 'revoked') {
      settings = await run.context.newPage();
      await settings.goto('chrome://extensions/?id=' + extensionId);
      await settings.evaluate(async ({ extensionId, origins }) => {
        await chrome.developerPrivate.updateExtensionConfiguration({ extensionId, hostAccess: 'ON_SPECIFIC_SITES' });
        for (const origin of origins) await chrome.developerPrivate.addHostPermission(extensionId, origin + '/*');
      }, { extensionId, origins: [appOrigin, otherOrigin] });
    }
    await prepareHeldLogin(run, account, password, '/worker-session');
    const original = await run.tracked();
    await run.worker.evaluate(() => {
      chrome.webRequest.onBeforeRequest.addListener(() => { globalThis.fixtureRequestStarted = true; },
        { urls: ['https://other.example.test/worker-session*'], types: ['xmlhttprequest'] });
    });
    const held = await holdFixtureRequest(run, path);
    try {
      await run.page.evaluate((path) => {
        window.requestFinished = fetch(path, { method: 'POST' });
      }, path);
      await held.received;
      await expect.poll(() => run.worker.evaluate(() => globalThis.fixtureRequestStarted)).toBe(true);
      const metadata = JSON.stringify(await run.tracked());
      for (const privateValue of [account, password, 'private-request-value']) expect(metadata).not.toContain(privateValue);
      if (outcome === 'expired') {
        // Seed the original attempt's elapsed deadline in the session the next worker will restore.
        await run.control.evaluate(async (tabId) => {
          const key = 'login-navigation:' + tabId;
          const { [key]: submission } = await chrome.storage.session.get(key);
          await chrome.storage.session.set({ [key]: { ...submission, progressDeadline: Date.now() - 1 } });
        }, original.source.tabId);
      }
      await restartRequestWorker(run);
      if (outcome === 'replaced') {
        await run.fill(account + '-replacement', 'different-replacement-secret');
        await run.page.locator('#login').click();
        await expect.poll(() => run.control.evaluate(async ({ tabId, id }) => {
          const key = 'login-navigation:' + tabId;
          const submission = (await chrome.storage.session.get(key))[key];
          return submission?.input === false && submission.id !== id;
        }, { tabId: original.source.tabId, id: original.id })).toBe(true);
      }
      if (settings) {
        await settings.evaluate(async ({ extensionId, origin }) => {
          await chrome.developerPrivate.removeHostPermission(extensionId, origin + '/*');
        }, { extensionId, origin: otherOrigin });
        await expect.poll(() => run.control.evaluate((origin) => chrome.permissions.contains({ origins: [origin + '/*'] }), otherOrigin)).toBe(false);
        await run.page.bringToFront();
      }
      await run.page.locator('main form').evaluate((form) => form.remove());
      held.release(outcome === 'failure' ? 403 : 200);
      await run.page.evaluate(async () => { await window.requestFinished; });
      if (outcome === 'success') {
        const hint = await run.waitForHint(saveTitle, account);
        await expectHintCount(run, saveTitle, 1);
        await hint.getByRole('button', { name: '保存登录信息' }).click();
        await expect(hint.getByText('已加密保存')).toBeVisible();
      } else {
        await noSave(run);
        expect(run.saveFrames.size).toBe(0);
      }
      const records = (await run.ask({ type: 'items' })).items.filter((item) => item.account.startsWith(account));
      expect(records).toHaveLength(outcome === 'success' ? 1 : 0);
      if (outcome === 'success') expect((await run.ask({ type: 'detail', itemId: records[0].id })).secret.password).toBe(password);
    } finally {
      held.release(503);
    }
  });
}

browserTest('AUDIT-004 native submit pairs delayed Fetch or XHR with original group exit in either order', async ({ run }) => {
  test.setTimeout(55_000);
  await run.unlock();
  await run.context.route(loginOrigin + '/session/v2', (route) => route.fulfill({
    status: 200, headers: { 'Access-Control-Allow-Origin': otherOrigin }, body: '{}',
  }));
  for (const exitFirst of [false, true]) {
    await run.load({ origin: otherOrigin, style: 'dynamic' });
    await run.page.locator('form').evaluate((form) => {
      form.action = '/declared-form-action';
      form.querySelector('button').type = 'submit';
      form.addEventListener('submit', (event) => event.preventDefault());
      document.querySelector('#result').innerHTML = '<form action="/preferences">' +
        '<input autocomplete="username"><input autocomplete="current-password" type="password"></form>';
    });
    const account = 'native-delayed-' + exitFirst;
    await run.fill(account, 'fixture-delayed-secret');
    await run.page.locator('#login').click();
    await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: false });
    const { submittedAt } = await run.tracked();
    await expect.poll(() => Date.now() - submittedAt).toBeGreaterThan(2600);
    const group = run.page.locator('main form');
    if (exitFirst) await group.evaluate((form) => form.remove());
    await noSave(run);
    await run.page.evaluate(async ({ exitFirst, apiOrigin }) => {
      if (exitFirst) {
        const response = await fetch(apiOrigin + '/session/v2');
        if (!response.ok) throw new Error('Fixture API failed');
      } else {
        await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('PUT', '/session/v2');
          xhr.onload = () => xhr.status === 200 ? resolve() : reject(new Error('Fixture API failed'));
          xhr.onerror = () => reject(new Error('Fixture request failed'));
          xhr.send();
        });
      }
    }, { exitFirst, apiOrigin: loginOrigin });
    if (!exitFirst) {
      await expect.poll(() => run.tracked()).toMatchObject({ requestSucceeded: true });
      await noSave(run);
      await group.evaluate((form) => form.remove());
    }
    await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    expect((await run.ask({ type: 'items' })).items.some((item) => item.account === account)).toBe(false);
  }
});

browserTest('AUDIT-005 asynchronous route waits for group exit and rejects a reappearing login', async ({ run }) => {
  test.setTimeout(55_000);
  await run.unlock();
  for (const result of ['exit-first', 'route-first', 'replacement']) {
    await run.load({ origin: otherOrigin, style: 'dynamic' });
    await run.page.locator('form').evaluate((form) => {
      form.action = '/session/start';
      form.querySelector('button').type = 'submit';
      form.addEventListener('submit', (event) => event.preventDefault());
    });
    const account = 'async-route-' + result;
    await run.fill(account, 'fixture-route-secret');
    await run.page.locator('#login').click();
    await expect.poll(() => run.tracked()).toMatchObject({ staged: true, input: false });
    const group = run.page.locator('main form');
    if (result === 'exit-first') await group.evaluate((form) => form.remove());
    if (result === 'replacement') await group.evaluate((form) => form.replaceWith(form.cloneNode(true)));
    await noSave(run);
    await run.page.evaluate(() => history.pushState({}, '', '/account/overview'));
    if (result === 'replacement') {
      await noSave(run);
      continue;
    }
    await expect.poll(() => run.tracked()).toMatchObject({ sourceRouteChanged: true });
    if (result === 'route-first') {
      await noSave(run);
      await group.evaluate((form) => {
        for (const field of form.querySelectorAll('input')) field.disabled = true;
      });
    }
    await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
  }
});

for (const outcome of ['verification', 'failure']) {
  browserTest('AUDIT-009 a weak match is not copied after ' + outcome, async ({ run }) => {
    const origin = 'https://profile.psl-fixture.test';
    const result = outcome === 'verification'
      ? '<main><h1>Verify your identity</h1><input name="otp" autocomplete="one-time-code"></main>'
      : '<main><h1>Login failed</h1><div role="alert">Login failed</div></main>';
    await run.unlock();
    await run.context.route(origin + '/done', (route) => route.fulfill({ contentType: 'text/html', body: result }));
    await run.load({ style: 'native', origin });
    await run.fill('related-user', 'fixture-R1!');
    await run.page.locator('#login').click();
    await expect(run.page).toHaveURL(origin + '/done');
    if (outcome === 'verification') {
      const hint = await run.waitForHint(saveTitle, '尚未确认登录成功');
      await hint.getByRole('button', { name: '忽略' }).click();
      await expect.poll(async () => (await run.hints(saveTitle)).length).toBe(0);
    } else {
      await expect.poll(() => run.tracked()).toBeUndefined();
      await noSave(run);
    }
    const { items } = await run.ask({ type: 'items' });
    const matches = items.filter((item) => item.account === 'related-user');
    expect(matches).toHaveLength(1);
    expect((await run.ask({ type: 'detail', itemId: matches[0].id })).secret.url).toBe(relatedSource);
  });
}

for (const outcome of ['signed-in', 'otp', 'neutral', 'previous-session', 'failure', 'exact']) {
  browserTest('AUDIT-009 same-document matching credentials after explicit AJAX submission: ' + outcome, async ({ run }) => {
    await run.unlock();
    const exact = outcome === 'exact';
    const origin = exact ? loginOrigin : 'https://profile.psl-fixture.test';
    const account = exact ? 'alice' : 'related-user';
    const { binding } = await run.ask({ type: 'state' });
    const { items } = await run.ask({ type: 'items' });
    const original = items.find((item) => item.account === account);
    const useKey = 'account-used:' + binding.bindingId + ':' + original.id;
    await run.load({ style: 'native', origin });
    await run.page.locator('form').evaluate((form, result) => {
      if (result === 'previous-session') form.insertAdjacentHTML('beforebegin', '<a href="/logout">Sign out</a>');
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        await fetch('/fixture-complete', { method: 'POST' });
        form.outerHTML = result === 'otp' ? '<label>Verify identity<input autocomplete="one-time-code"></label>'
          : result === 'neutral' ? '<h1>Continue</h1>'
          : result === 'failure' ? '<h1 role="alert">Login failed</h1>'
          : '<h1>Account home</h1><a href="/logout">Sign out</a>';
      });
    }, outcome);
    await run.fill(account, exact ? secretFixtures.alice : 'fixture-R1!');
    await run.page.locator('#login').click();
    await expect(run.page.locator('form')).toHaveCount(0);
    const matchingItems = async () => (await run.ask({ type: 'items' })).items.filter((item) => item.account === account);
    if (outcome === 'signed-in') {
      const save = await run.waitForHint(saveTitle, '保存登录信息');
      expect(await matchingItems()).toHaveLength(1);
      await save.getByRole('button', { name: '保存登录信息' }).click();
      await expect(save.getByText('已加密保存')).toBeVisible();
      await expect.poll(matchingItems).toHaveLength(2);
      const copy = (await matchingItems()).find((item) => item.id !== original.id);
      expect((await run.ask({ type: 'detail', itemId: copy.id })).secret).toMatchObject({ url: origin, password: 'fixture-R1!' });
    } else if (exact) {
      const save = await run.waitForHint(saveTitle, '更新密码');
      await expect(save.getByRole('button', { name: '更新密码' })).toBeEnabled();
      await save.getByRole('button', { name: '保留原密码' }).click();
      await expect.poll(() => run.tracked()).toBeUndefined();
      await noSave(run);
    } else if (outcome === 'failure') {
      await expect.poll(() => run.tracked()).toBeUndefined();
      await noSave(run);
    } else {
      const hint = await run.waitForHint(saveTitle, '尚未确认登录成功');
      await expectHintCount(run, saveTitle, 1);
      await hint.getByRole('button', { name: '忽略' }).click();
    }
    expect(await matchingItems()).toHaveLength(outcome === 'signed-in' ? 2 : 1);
    expect((await run.ask({ type: 'detail', itemId: original.id })).secret.password).toBe(exact ? secretFixtures.alice : 'fixture-R1!');
  });
}

browserTest('MD01 unlocked classification reads metadata without decrypting secrets', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  const origin = 'https://opaque.example.test';
  await run.load({ origin, style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  const list = await run.waitForHint(accountsTitle, 'opaque-user');
  await expect(list.getByRole('button', { name: /opaque-user/u })).toHaveCount(1);
  await run.fill('opaque-user', 'fixture-submitted-password');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.locator('main')).toContainText('opaque-user');
  await expect(save.getByRole('button', { name: '更新密码' })).toBeEnabled();
  await save.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();
});

browserTest('MD02 secrets decrypt only for the chosen fill, detail or confirmed update', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  const origin = 'https://opaque.example.test';
  await run.load({ origin, style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  const list = await run.waitForHint(accountsTitle, 'opaque-writable');
  await list.getByRole('button', { name: /opaque-writable/u }).click();
  await expect(run.page.locator('#user')).toHaveValue('opaque-writable');
  await expect(run.page.locator('#password')).toHaveValue('fixture-S2!');
  const { items } = await run.ask({ type: 'items' });
  const writable = items.find(({ account }) => account === 'opaque-writable');
  const detail = await run.ask({ type: 'detail', itemId: writable.id });
  expect(detail.secret.password).toBe('fixture-S2!');
  await run.page.locator('#password').fill('');
  await run.page.locator('#password').press('ArrowDown');
  const again = await run.waitForHint(accountsTitle, 'opaque-user');
  await again.getByRole('button', { name: /opaque-user/u }).click();
  await expect.poll(async () => {
    const active = await run.frame(accountsTitle);
    return active ? await active.locator('[role=alert]').innerText().catch(() => '') : '';
  }).toMatch(/失败|条目/u);
  await expect(run.page.locator('#password')).toHaveValue('');
});

browserTest('MD04 ordinary login classifies update or new from metadata without comparing passwords', async ({ run }) => {
  test.setTimeout(75_000);
  await run.unlock();
  await run.load({ style: 'native' });
  await run.fill('alice', secretFixtures.alice);
  await run.page.locator('#login').click();
  const exact = await run.waitForHint(saveTitle, '更新密码');
  await expect(exact.getByRole('button', { name: '更新密码' })).toBeEnabled();
  await exact.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();

  const target = 'https://different.psl-fixture.test';
  await run.load({ origin: target, style: 'native' });
  await run.fill('related-user', 'fixture-R1!');
  await run.page.locator('#login').click();
  const related = await run.waitForHint(saveTitle, '保存登录信息');
  expect((await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'related-user')).toHaveLength(1);
  await related.getByRole('button', { name: '保存登录信息' }).click();
  await expect(related.getByText('已加密保存')).toBeVisible();
  await expect.poll(async () => (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'related-user')).toHaveLength(2);

  await run.load({ origin: 'https://empty.realm-rank.test', style: 'password-only' });
  const emptyItem = (await run.ask({ type: 'items' })).items.find(({ name }) => name === 'Empty username fixture');
  await run.page.locator('#password').fill('fixture-Lower1!');
  await run.page.locator('#login').click();
  const empty = await run.waitForHint(saveTitle, '更新密码');
  await expect(empty.locator('select')).toHaveValue(emptyItem.id);
  await empty.getByRole('button', { name: '保留原密码' }).click();
  expect((await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'ranked-user')).toHaveLength(2);
});

browserTest('MD05 unchanged extension-filled credentials are treated as already saved', async ({ run }) => {
  test.setTimeout(75_000);
  await run.unlock();
  await run.load({ style: 'native' });
  await choose(run, 'Alice personal');
  await expect(run.page.locator('#user')).toHaveValue('alice');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await run.page.locator('#login').click();
  await expect(run.page.getByRole('link', { name: 'Sign out' })).toBeVisible();
  await noSave(run);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();

  await run.load({ style: 'password-only' });
  await run.page.locator('#password').press('ArrowDown');
  const passwordHint = await run.waitForHint(accountsTitle, 'Alice personal');
  await passwordHint.getByRole('button', { name: /Alice personal/u }).click();
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await run.page.locator('#login').click();
  await expect(run.page.getByRole('link', { name: 'Sign out' })).toBeVisible();
  await noSave(run);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();

  await run.load({ style: 'prefilled' });
  await run.page.locator('#password').click();
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await run.page.locator('#login').click();
  await expect(run.page.getByRole('link', { name: 'Sign out' })).toBeVisible();
  await noSave(run);
  await expect.poll(async () => (await run.ask({ type: 'state' })).pendingSite).toBeUndefined();

  await run.load({ style: 'native' });
  await choose(run, 'Alice personal');
  await expect(run.page.locator('#user')).toHaveValue('alice');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await run.page.locator('#password').fill('edited-after-fill');
  await run.page.locator('#login').click();
  const edited = await run.waitForHint(saveTitle, '更新密码');
  await expect(edited.getByRole('button', { name: '更新密码', exact: true })).toBeEnabled();
  await edited.getByRole('button', { name: '保留原密码' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();

  await run.load({ style: 'native' });
  await choose(run, 'Alice personal');
  await expect(run.page.locator('#user')).toHaveValue('alice');
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await run.page.locator('#password').evaluate((input) => { input.value = 'script-rewritten'; });
  await run.page.locator('#login').click();
  const rewritten = await run.waitForHint(saveTitle, '更新密码');
  await expect(rewritten.getByRole('button', { name: '更新密码', exact: true })).toBeEnabled();
  await rewritten.getByRole('button', { name: '保留原密码' }).click();
  expect((await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'alice')).toHaveLength(1);
});

browserTest('MD06 change-password offers a related-domain same-username record as update candidate', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  const { items } = await run.ask({ type: 'items' });
  const related = items.find(({ account, name }) => account === 'related-user' && name === 'Related site account');
  await run.load({ origin: relatedTarget, style: 'change' });
  await run.page.locator('#user').fill('related-user');
  await run.page.locator('#password').fill('fixture-old-password');
  await run.page.locator('#fresh').fill('fixture-new-password');
  await run.page.locator('#confirm').fill('fixture-new-password');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.locator('select')).toHaveValue(related.id);
  await expect(save.locator('select option:checked')).toContainText('login.psl-fixture.test');
  await save.getByRole('button', { name: '更新密码' }).click();
  await expect(save.getByText('密码已更新')).toBeVisible();
  const updated = await run.ask({ type: 'detail', itemId: related.id });
  expect(updated.secret).toMatchObject({ url: relatedSource, password: 'fixture-new-password', note: 'fixture note' });

  await run.load({ origin: relatedTarget, style: 'native' });
  await run.fill('related-user', 'fixture-new-password');
  await run.page.locator('#login').click();
  const fresh = await run.waitForHint(saveTitle, '保存登录信息');
  await expect(fresh.getByRole('button', { name: '保存登录信息' })).toBeVisible();
  await fresh.getByRole('button', { name: '忽略' }).click();
});

browserTest('MD07 locked classification matches metadata rules and unlocks only to write the update', async ({ run }) => {
  test.setTimeout(75_000);
  await run.load({ style: 'native' });
  await run.fill('locked-new-account', 'locked-new-password');
  await run.page.locator('#login').click();
  let save = await run.waitForHint(saveTitle, 'locked-new-account');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();

  await run.load({ style: 'native' });
  await run.fill('alice', secretFixtures.alice);
  await run.page.locator('#login').click();
  save = await run.waitForHint(saveTitle, '更新密码');
  await expect(save.getByText('解锁以比较已有账号')).toHaveCount(0);
  await expect(save.getByRole('button', { name: '解锁以更新密码' })).toBeVisible();
  await expect(save.getByRole('button', { name: '更新密码', exact: true })).toHaveCount(0);
  const opened = run.context.waitForEvent('page');
  await save.getByRole('button', { name: '解锁以更新密码' }).click();
  const popup = await opened;
  await popup.locator('input[type=password]').fill(master);
  await popup.getByRole('button', { name: '解锁', exact: true }).click();
  await expect.poll(async () => popup.isClosed()).toBe(true);
  const resumed = await run.waitForHint(saveTitle, '更新密码');
  await expect(resumed.getByRole('button', { name: '更新密码' })).toBeEnabled();
  const alice = (await run.ask({ type: 'items' })).items.find(({ account }) => account === 'alice');
  await resumed.locator('select').selectOption(alice.id);
  await resumed.getByRole('button', { name: '更新密码' }).click();
  await expect(resumed.getByText('密码已更新')).toBeVisible();
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe(secretFixtures.alice);
});

browserTest('MD08 saving a new login never decrypts existing secrets', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  const origin = 'https://opaque.example.test';
  await run.load({ origin, style: 'native' });
  await run.fill('opaque-new-account', 'opaque-new-password');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '保存登录信息');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const { items } = await run.ask({ type: 'items' });
  const saved = items.find(({ account }) => account === 'opaque-new-account');
  expect((await run.ask({ type: 'detail', itemId: saved.id })).secret).toMatchObject({ url: origin, password: 'opaque-new-password' });
  expect(items.find(({ account }) => account === 'opaque-user')).toBeDefined();
});

browserTest('LD02 suggestions keep only the longest domain match tier', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  await run.load({ origin: relatedTarget, style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  let hint = await run.waitForHint(accountsTitle, 'exact-user');
  await expect(hint.locator('.hint-accounts strong')).toHaveText(['exact-user']);
  await expect(hint.getByText('related-user')).toHaveCount(0);
  const exactRecord = (await run.ask({ type: 'items' })).items.find(({ account }) => account === 'exact-user');
  const state = await run.ask({ type: 'state', captureTarget: true });
  expect(state.toolbarAccounts).toEqual([exactRecord.id]);

  await run.load({ origin: 'https://profile.psl-fixture.test', style: 'native' });
  await run.page.waitForTimeout(400);
  await expect(run.page.locator('#password')).toHaveValue('');
  await expect(run.page.locator('#user')).toHaveValue('');
  await run.page.locator('#password').press('ArrowDown');
  hint = await run.waitForHint(accountsTitle, 'related-user');
  const relatedButton = hint.getByRole('button', { name: /related-user/u });
  await expect(relatedButton).toHaveCount(1);
  await expect(relatedButton).toContainText('login.psl-fixture.test');
});

browserTest('LD03 save classification keeps Chrome rules instead of the suggestion longest-match filter', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  await run.load({ origin: relatedTarget, style: 'native' });
  await run.fill('related-user', 'ordinary-related-login');
  await run.page.locator('#login').click();
  const fresh = await run.waitForHint(saveTitle, '保存登录信息');
  expect((await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'related-user')).toHaveLength(1);
  await fresh.getByRole('button', { name: '忽略' }).click();
  await expect.poll(() => run.tracked()).toBeUndefined();

  const related = (await run.ask({ type: 'items' })).items.find(({ account, name }) => account === 'related-user' && name === 'Related site account');
  await run.load({ origin: relatedTarget, style: 'change' });
  await run.page.locator('#user').fill('related-user');
  await run.page.locator('#password').fill('fixture-old-password');
  await run.page.locator('#fresh').fill('fixture-change-password');
  await run.page.locator('#confirm').fill('fixture-change-password');
  await run.page.locator('#login').click();
  const change = await run.waitForHint(saveTitle, '更新密码');
  await expect(change.locator('select')).toHaveValue(related.id);
  await change.getByRole('button', { name: '保留原密码' }).click();

  await run.load({ origin: 'https://different.psl-fixture.test', style: 'password-only' });
  await run.page.locator('#password').fill('only-related-password');
  await run.page.locator('#login').click();
  const emptyRelated = await run.waitForHint(saveTitle, '保存登录信息');
  await expect(emptyRelated.getByRole('button', { name: '保存登录信息' })).toBeVisible();
  await emptyRelated.getByRole('button', { name: '忽略' }).click();
});

browserTest('LD04 prepared usernames follow the longest-match filter', async ({ run }) => {
  test.setTimeout(60_000);
  await run.unlock();
  await run.load({ origin: relatedTarget, style: 'native' });
  await run.page.locator('form').evaluate((form) => {
    form.outerHTML = '<form method="post" action="/done">' +
      '<input id="first" name="entry_a" value="related-user">' +
      '<input id="second" name="workspace" value="other-value">' +
      '<input id="password" type="password" autocomplete="current-password" required>' +
      '<button id="login">Log in</button></form>';
  });
  await run.page.locator('#password').fill('prepared-filter-fixture');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'other-value');
  await expect(save.locator('main')).not.toContainText('related-user');
  await save.getByRole('button', { name: '忽略' }).click();
});

async function fixtureSnapshot(run, command) {
  return await run.worker.evaluate(async (request) => {
    const channel = new BroadcastChannel('fixture-snapshot');
    const requestId = `${Date.now()}-${Math.random()}`;
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('fixture snapshot request timed out')), 5000);
        channel.onmessage = ({ data }) => {
          if (data?.requestId !== requestId) return;
          clearTimeout(timer);
          if (data.ok) resolve(data.result);
          else reject(new Error(data.error));
        };
        channel.postMessage({ ...request, requestId });
      });
    } finally {
      channel.close();
    }
  }, command);
}

async function fixtureCounts(run) {
  return await run.worker.evaluate(() => new Promise((resolve, reject) => {
    const channel = new BroadcastChannel('dv-panel');
    const timer = setTimeout(() => { channel.close(); reject(new Error('fixture probe timed out')); }, 3000);
    channel.onmessage = ({ data }) => { clearTimeout(timer); channel.close(); resolve(data); };
    channel.postMessage({ probe: true });
  }));
}

function expectNoZoneReads(before, after) {
  expect(after.account.total).toBe(before.account.total);
  expect(after.account.refresh).toBe(before.account.refresh);
  expect(after.storage).toEqual(before.storage);
}

async function fixtureSignal(run, message) {
  await run.worker.evaluate((payload) => new Promise((resolve) => {
    const channel = new BroadcastChannel('dv-panel');
    channel.onmessage = () => { channel.close(); resolve(); };
    channel.postMessage(payload);
  }), message);
}

async function storedSnapshots(run) {
  return await run.control.evaluate(async () => {
    if (!(await indexedDB.databases()).some(({ name }) => name === 'secret-box-metadata')) return [];
    const opening = indexedDB.open('secret-box-metadata');
    const database = await new Promise((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      if (!database.objectStoreNames.contains('snapshots')) return [];
      const transaction = database.transaction('snapshots', 'readonly');
      const request = transaction.objectStore('snapshots').getAll();
      const values = await new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return values.map((snapshot) => ({
        bindingId: snapshot.bindingId, version: snapshot.version, savedAt: snapshot.savedAt,
        accounts: snapshot.entries.map(({ metadata }) => metadata.account),
        entries: snapshot.entries.map(({ metadata, recordVersion }) => ({ id: metadata.id, account: metadata.account, recordVersion })),
      }));
    } finally {
      database.close();
    }
  });
}

async function openVaultCache(run, mode, action) {
  return await run.control.evaluate(async ({ mode, action }) => {
    if (mode === 'read' && !(await indexedDB.databases()).some(({ name }) => name === 'secret-box-vault-cache')) return null;
    const opening = indexedDB.open('secret-box-vault-cache', 1);
    opening.onupgradeneeded = () => {
      if (!opening.result.objectStoreNames.contains('vaults')) opening.result.createObjectStore('vaults');
    };
    const database = await new Promise((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      if (!database.objectStoreNames.contains('vaults')) return null;
      const transaction = database.transaction('vaults', mode);
      const store = transaction.objectStore('vaults');
      if (action.type === 'getAll') {
        const request = store.getAll();
        return await new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      }
      if (action.type === 'get') {
        const request = store.get(action.key);
        return await new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      }
      if (action.type === 'put') store.put(action.value, action.key);
      else if (action.type === 'delete') store.delete(action.key);
      await new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });
      return true;
    } finally {
      database.close();
    }
  }, { mode, action });
}

async function storedVaultCaches(run) {
  const values = await openVaultCache(run, 'readonly', { type: 'getAll' });
  return (values ?? []).map((value) => ({
    bindingId: value?.bindingId, schema: value?.schema, generation: value?.generation,
    pointer: value?.pointer?.head, savedAt: value?.savedAt,
    itemIds: Array.isArray(value?.items) ? value.items.map((item) => item.id) : [],
  }));
}

async function storedVaultCacheText(run) {
  return JSON.stringify(await openVaultCache(run, 'readonly', { type: 'getAll' }));
}

async function getVaultCacheEntry(run, bindingId) {
  return await openVaultCache(run, 'readonly', { type: 'get', key: bindingId });
}

async function putVaultCacheEntry(run, bindingId, value) {
  await openVaultCache(run, 'readwrite', { type: 'put', key: bindingId, value });
}

async function deleteVaultCacheEntry(run, bindingId) {
  await openVaultCache(run, 'readwrite', { type: 'delete', key: bindingId });
}

async function setStoredOffline(run, value) {
  await run.control.evaluate(async (offline) => {
    const opening = indexedDB.open('dv-fixture-state', 1);
    opening.onupgradeneeded = () => {
      if (!opening.result.objectStoreNames.contains('flags')) opening.result.createObjectStore('flags');
    };
    const database = await new Promise((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      const transaction = database.transaction('flags', 'readwrite');
      transaction.objectStore('flags').put(offline, 'offline');
      await new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      });
    } finally {
      database.close();
    }
  }, value);
}

async function closeOffscreen(run) {
  await run.worker.evaluate(async () => {
    await chrome.offscreen.closeDocument().catch(() => undefined);
  });
}

async function stopPopupPolling(run) {
  await run.control.evaluate(() => {
    for (let id = 1; id < 1000; id += 1) window.clearInterval(id);
  });
}

async function clickUntil(click, check) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (await check().catch(() => false)) return;
    await click().catch(() => undefined);
    try {
      await expect.poll(check, { timeout: 2000 }).toBe(true);
      return;
    } catch {
      // A click inside the extension iframe can occasionally be dropped; retry the action.
    }
  }
  await expect.poll(check, { timeout: 5000 }).toBe(true);
}

async function clickSavePrompt(save, name, expected) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const text = await save.locator('main').innerText().catch(() => '');
    if (text.includes(expected)) return;
    const button = save.getByRole('button', { name, exact: true });
    if (await button.isEnabled().catch(() => false)) await button.click().catch(() => undefined);
    try {
      await expect(save.locator('main')).toContainText(expected, { timeout: 2000 });
      return;
    } catch {
      // A click inside the extension iframe can occasionally be dropped; retry while the button is enabled.
    }
  }
  await expect(save.locator('main')).toContainText(expected, { timeout: 5000 });
}

browserTest('SN01 suggestions and save prompts render from the snapshot while server metadata is held', async ({ run }) => {
  test.setTimeout(75_000);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const before = await fixtureCounts(run);
  await fixtureSnapshot(run, { action: 'hold' });
  try {
    const state = await run.ask({ type: 'state', captureTarget: true });
    expect(state.toolbarAccounts?.length).toBeGreaterThan(0);
    await run.page.locator('#password').press('ArrowDown');
    const hint = await run.waitForHint(accountsTitle, 'alice');
    await expect(hint.locator('main')).toContainText('bob');

    await run.load({ style: 'native' });
    await run.fill('local-new-account', 'local-new-password');
    await run.page.locator('#login').click();
    const save = await run.waitForHint(saveTitle, 'local-new-account');
    await expect(save.getByRole('button', { name: '保存登录信息' })).toBeVisible();
    const after = await fixtureCounts(run);
    expect(after.storage.listPasswordMetadata).toBe(before.storage.listPasswordMetadata);

    await run.ask({ type: 'lock' });
    await run.load({ style: 'native' });
    await run.page.locator('#password').press('ArrowDown');
    const locked = await run.waitForHint(accountsTitle, 'alice');
    await expect(locked.locator('main')).toContainText('bob');
    expect((await fixtureCounts(run)).storage.listPasswordMetadata).toBe(before.storage.listPasswordMetadata);
  } finally {
    await fixtureSnapshot(run, { action: 'release' });
  }
});

browserTest('SN02 first match persists the snapshot, a restarted worker matches locally and rebinding drops old data', async ({ run }) => {
  test.setTimeout(120_000);
  expect(await storedSnapshots(run)).toEqual([]);
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const info = await fixtureSnapshot(run, { action: 'info' });
  await run.page.locator('#password').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'alice');
  const [initial] = await storedSnapshots(run);
  expect(initial.version).toEqual({ generation: info.generation, ...info.pointer });
  expect(initial.accounts).toContain('alice');
  expect((await fixtureCounts(run)).storage.listPasswordMetadata).toBeGreaterThan(0);

  await run.worker.evaluate(() => chrome.offscreen.closeDocument());
  await run.load({ style: 'native' });
  await fixtureSnapshot(run, { action: 'hold' });
  try {
    await run.page.locator('#password').press('ArrowDown');
    await run.waitForHint(accountsTitle, 'alice');
    expect((await fixtureCounts(run)).storage.listPasswordMetadata).toBe(0);
  } finally {
    await fixtureSnapshot(run, { action: 'release' });
  }

  const binding = (await run.ask({ type: 'state' })).binding;
  await run.ask({ type: 'unbind' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
  await run.ask({ type: 'bind', appOrigin });
  const rebound = (await run.ask({ type: 'state' })).binding;
  expect(rebound.bindingId).not.toBe(binding.bindingId);
  await run.load({ style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'alice');
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  expect((await storedSnapshots(run))[0].bindingId).toBe(rebound.bindingId);
});

browserTest('SN03 local snapshot reads stay local without background HEAD checks or metadata refresh', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const baseline = await fixtureCounts(run);
  const stable = await storedSnapshots(run);
  await fixtureSignal(run, { offset: 6_000 });
  await run.ask({ type: 'state', captureTarget: true });
  await run.page.locator('#password').press('ArrowDown');
  const hint = await run.waitForHint(accountsTitle, 'alice');
  await expect(hint.locator('main')).toContainText('bob');
  await run.ask({ type: 'items' });
  const checked = await run.ask({ type: 'check-connection' });
  expect(checked.expiresAt).toBeGreaterThan(Date.now());
  expect(checked.cacheBacked).toBe(true);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  expect(await storedSnapshots(run)).toEqual(stable);
  const counts = await fixtureCounts(run);
  expectNoZoneReads(baseline, counts);
  expect(counts.storage.readPointerHead).toBe(baseline.storage.readPointerHead);
});

browserTest('SN04 cached fill uses the cached record without server reads', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const alice = (await run.ask({ type: 'items' })).items.find(({ account }) => account === 'alice');
  await fixtureSnapshot(run, { action: 'fail', head: true });
  try {
    const updated = await fixtureSnapshot(run, { action: 'update', id: alice.id, input: {
      type: 'password', name: 'Alice personal', account: 'alice', password: 'fixture-A9!', url: loginOrigin, tag: 'fixture', note: 'fixture note',
    } });
    const stale = (await storedSnapshots(run))[0].entries.find(({ id }) => id === alice.id);
    expect(stale.recordVersion).not.toBe(updated.recordVersion);
    const before = await fixtureCounts(run);
    await run.load({ style: 'native' });
    await run.page.locator('#password').press('ArrowDown');
    const hint = await run.waitForHint(accountsTitle, 'alice');
    await clickUntil(() => hint.getByRole('button', { name: /alice/u }).click(),
      async () => (await run.page.locator('#password').inputValue()) === secretFixtures.alice);
    await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
    expectNoZoneReads(before, await fixtureCounts(run));
  } finally {
    await fixtureSnapshot(run, { action: 'fail', head: false });
  }
});

browserTest('SN05 a stale snapshot save is rejected as a duplicate, corrected to an update and refreshes immediately', async ({ run }) => {
  test.setTimeout(150_000);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await fixtureSnapshot(run, { action: 'fail', head: true });
  try {
    const added = await fixtureSnapshot(run, { action: 'add', input: {
      type: 'password', name: 'Late server account', account: 'late-account', password: 'server-pw', url: loginOrigin, tag: 'fixture', note: '',
    } });
    await run.fill('late-account', 'typed-pw');
    await run.page.locator('#login').click();
    const save = await run.waitForHint(saveTitle, 'late-account');
    await expect(save.getByRole('button', { name: '保存登录信息' })).toBeVisible();
    await clickSavePrompt(save, '保存登录信息', '尚未保存');
    expect(await fixtureSnapshot(run, { action: 'account', account: 'late-account' })).toHaveLength(1);

    await fixtureSnapshot(run, { action: 'fail', head: false });
    await clickSavePrompt(save, '保存登录信息', '更新密码');
    await clickSavePrompt(save, '更新密码', '密码已更新');
    const stored = await fixtureSnapshot(run, { action: 'account', account: 'late-account' });
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe(added.id);
    expect(stored[0].recordVersion).not.toBe(added.recordVersion);
    expect((await run.ask({ type: 'detail', itemId: added.id })).secret.password).toBe('typed-pw');
    const info = await fixtureSnapshot(run, { action: 'info' });
    await expect.poll(async () => {
      const [snapshot] = await storedSnapshots(run);
      return snapshot?.version.version === info.pointer.version &&
        snapshot.accounts.filter((account) => account === 'late-account').length === 1;
    }).toBe(true);
  } finally {
    await fixtureSnapshot(run, { action: 'fail', head: false });
  }
});

browserTest('SN06 local cache checks stay local; server logout is handled by the next server operation', async ({ run }) => {
  test.setTimeout(75_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const before = await fixtureCounts(run);
  await run.ask({ type: 'state', captureTarget: true });
  await run.page.locator('#password').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'alice');
  await run.ask({ type: 'items' });
  const checked = await run.ask({ type: 'check-connection' });
  expect(checked.expiresAt).toBeGreaterThan(Date.now());
  expect(checked.cacheBacked).toBe(true);
  expectNoZoneReads(before, await fixtureCounts(run));

  await fixtureSignal(run, { logout: true });
  const stillLocal = await run.ask({ type: 'check-connection' });
  expect(stillLocal.expiresAt).toBeGreaterThan(Date.now());
  await expect(run.ask({ type: 'bind', appOrigin })).rejects.toThrow(/失效|登录/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
});

browserTest('SN07 an account switch is handled by the next server operation and revokes access', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await fixtureSignal(run, { switchAccount: true });
  expect((await run.ask({ type: 'items' })).locked).toBe(false);
  await run.fill('switched-account', 'switched-pass-1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'switched-account');
  await save.getByRole('button', { name: '保存登录信息' }).click().catch(() => undefined);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
});

browserTest('SN08 writes update the snapshot immediately; local reads never issue version HEAD checks', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const baseline = await fixtureCounts(run);
  await run.ask({ type: 'unlock', password: master, duration: 5 });
  await run.ask({ type: 'items' });
  await fixtureSignal(run, { offset: 6_000 });
  await run.ask({ type: 'state', captureTarget: true });
  await run.page.waitForTimeout(500);
  let counts = await fixtureCounts(run);
  expectNoZoneReads(baseline, counts);

  await run.fill('fresh-account', 'fresh-password');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'fresh-account');
  await clickSavePrompt(save, '保存登录信息', '已加密保存');
  const info = await fixtureSnapshot(run, { action: 'info' });
  await expect.poll(async () => {
    const [snapshot] = await storedSnapshots(run);
    return snapshot?.version.version === info.pointer.version &&
      snapshot.accounts.filter((account) => account === 'fresh-account').length === 1;
  }).toBe(true);
  const saved = await fixtureCounts(run);
  await fixtureSignal(run, { offset: 24_000 });
  await run.load({ style: 'native' });
  await run.ask({ type: 'state', captureTarget: true });
  await run.page.waitForTimeout(500);
  counts = await fixtureCounts(run);
  expect(counts.storage.readPointerHead).toBe(saved.storage.readPointerHead);
  expect(counts.storage.listPasswordMetadata).toBe(saved.storage.listPasswordMetadata);
});


browserTest('DV01 offline unlock reads cached list/detail/copy and fills after browser restart', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const onlineItems = (await run.ask({ type: 'items' })).items;
  const alice = onlineItems.find(({ account }) => account === 'alice');
  expect(alice).toBeTruthy();
  const cacheText = await storedVaultCacheText(run);
  for (const forbidden of [master, secretFixtures.alice, secretFixtures.bob, 'fixture note']) {
    expect(cacheText).not.toContain(forbidden);
  }
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await run.ask({ type: 'lock' });
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await run.restart();
  await run.load({ style: 'native' });
  const { toolbarTarget } = await run.ask({ type: 'state', captureTarget: true });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect(run.ask({ type: 'unlock', password: 'wrong-master-password', duration: 5 })).rejects.toThrow(/主密码错误/);
  const before = await fixtureCounts(run);
  const unlocked = await run.ask({ type: 'unlock', password: master, duration: 5 });
  expect(unlocked.expiresAt).toBeGreaterThan(Date.now());
  const state = await run.ask({ type: 'state' });
  expect(state.cacheBacked).toBe(true);
  const checked = await run.ask({ type: 'check-connection' });
  expect(checked).toMatchObject({ expiresAt: unlocked.expiresAt, cacheBacked: true });
  const items = await run.ask({ type: 'items' });
  expect(items.locked).toBe(false);
  expect(items.items.map(({ account }) => account)).toEqual(expect.arrayContaining(['alice', 'bob']));
  const detail = await run.ask({ type: 'detail', itemId: alice.id });
  expect(detail.secret.password).toBe(secretFixtures.alice);
  await run.ask({ type: 'toolbar-fill', itemId: alice.id, target: toolbarTarget });
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);

  await run.control.reload();
  await run.control.evaluate(() => {
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(value) { window.__copied.push(value); } } });
  });
  const aliceRow = run.control.locator('.password-list .row').filter({ hasText: 'Alice personal' });
  await expect(aliceRow).toBeVisible();
  await aliceRow.click();
  await expect(run.control.locator('.detail h2')).toHaveText('Alice personal');
  await run.control.locator('.detail button').filter({ hasText: /^复制$/ }).last().click();
  await expect.poll(async () => run.control.evaluate(() => window.__copied)).toContain(secretFixtures.alice);
  expectNoZoneReads(before, await fixtureCounts(run));
});

browserTest('DV02 server pointer advances do not trigger automatic cache or metadata reads', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const before = await fixtureCounts(run);
  const added = await fixtureSnapshot(run, { action: 'add', input: {
    type: 'password', name: 'Late cache record', account: 'late-cache', password: 'fixture-L1!', url: loginOrigin, tag: 'fixture', note: '',
  } });
  const items = await run.ask({ type: 'items' });
  expect(items.items.find(({ account }) => account === 'late-cache')).toBeUndefined();
  const cached = (await storedVaultCaches(run))[0];
  expect(cached.itemIds).not.toContain(added.id);
  const checked = await run.ask({ type: 'check-connection' });
  expect(checked.expiresAt).toBeGreaterThan(Date.now());
  expect(checked.cacheBacked).toBe(true);
  expectNoZoneReads(before, await fixtureCounts(run));
});

browserTest('DV02 authorization rejection waits for the next server operation and blocks offline fallback when cache is gone', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await fixtureSignal(run, { logout: true });
  expect((await run.ask({ type: 'items' })).locked).toBe(false);
  await expect(run.ask({ type: 'bind', appOrigin })).rejects.toThrow(/失效|登录/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/无法连接|BuckyOS/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
});

browserTest('DV02 account switch clears the encrypted cache on the next server operation', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await fixtureSignal(run, { switchAccount: true });
  expect((await run.ask({ type: 'items' })).locked).toBe(false);
  await run.fill('switch-account', 'switch-pass-1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'switch-account');
  await save.getByRole('button', { name: '保存登录信息' }).click().catch(() => undefined);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
});

browserTest('DV02 direct unlock after master password change replaces old cache', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const old = (await storedVaultCaches(run))[0];
  const changed = await fixtureSnapshot(run, { action: 'newGeneration', legacy: true });
  expect(changed.generation).not.toBe(old.generation);
  const unlocked = await run.ask({ type: 'unlock', password: 'old', duration: 5 });
  expect(unlocked.expiresAt).toBeGreaterThan(Date.now());
  await expect.poll(async () => (await storedVaultCaches(run))[0]?.generation).toBe(changed.generation);
  const items = await run.ask({ type: 'items' });
  expect(items.locked).toBe(false);
  await run.ask({ type: 'lock' });
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/主密码错误/);
});

browserTest('DV02 direct detail uses the cached record without server reads', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const alice = (await run.ask({ type: 'items' })).items.find(({ account }) => account === 'alice');
  const before = await fixtureCounts(run);
  const updated = await fixtureSnapshot(run, { action: 'update', id: alice.id, input: {
    type: 'password', name: 'Alice personal', account: 'alice', password: 'fixture-A7!', url: loginOrigin, tag: 'fixture', note: 'fixture note',
  } });
  const detail = await run.ask({ type: 'detail', itemId: alice.id });
  expect(detail.secret.password).toBe(secretFixtures.alice);
  expect(detail.recordVersion).not.toBe(updated.recordVersion);
  expectNoZoneReads(before, await fixtureCounts(run));
});

browserTest('DV02 bucket 403 authorization failure clears cache on the next server operation and blocks offline fallback', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await fixtureSnapshot(run, { action: 'bucketAuth', status: 403 });
  await expect(run.ask({ type: 'bind', appOrigin })).rejects.toThrow(/无法访问 BuckyOS 存储|登录已失效/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/无法连接|BuckyOS/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await fixtureSnapshot(run, { action: 'offline', value: false });
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/无法访问 BuckyOS 存储|登录已失效/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
});

browserTest('DV02 bucket 401 during save clears cache and session', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await run.load({ style: 'native' });
  await fixtureSnapshot(run, { action: 'bucketAuth', status: 401 });
  await run.fill('bucket-fail-account', 'bucket-fail-pass!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'bucket-fail-account');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await fixtureSnapshot(run, { action: 'account', account: 'bucket-fail-account' })).toHaveLength(0);
});

browserTest('DV02 online uncertain write keeps session and retries after cache recovery', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await run.load({ style: 'native' });
  await fixtureSnapshot(run, { action: 'uncertain', value: true });
  await run.fill('uncertain-account', 'uncertain-pass-1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'uncertain-account');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText(/暂无法确认写入结果/)).toBeVisible();
  expect((await run.ask({ type: 'state' })).expiresAt).toBeGreaterThan(Date.now());
  const items = await run.ask({ type: 'items' });
  expect(items.locked).toBe(false);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect(save.getByRole('button', { name: '重试保存' })).toBeVisible();
  await fixtureSnapshot(run, { action: 'uncertain', value: false });
  await save.getByRole('button', { name: '重试保存' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
  const stored = await fixtureSnapshot(run, { action: 'account', account: 'uncertain-account' });
  expect(stored).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: stored[0].id })).secret.password).toBe('uncertain-pass-1!');
});

browserTest('DV02 online uncertain retry conflict refreshes cache after recovery', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await run.load({ style: 'native' });
  await fixtureSnapshot(run, { action: 'uncertain', value: true });
  await run.fill('retry-conflict', 'retry-pass-1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'retry-conflict');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText(/暂无法确认写入结果/)).toBeVisible();
  const infoBefore = await fixtureSnapshot(run, { action: 'info' });
  const recovered = await run.ask({ type: 'items' });
  expect(recovered.locked).toBe(false);
  await expect.poll(async () => (await storedVaultCaches(run))[0]?.pointer.version).toBe(infoBefore.pointer.version);
  const external = await fixtureSnapshot(run, { action: 'add', input: {
    type: 'password', name: 'External race', account: 'retry-conflict', password: 'external-pw', url: loginOrigin, tag: 'fixture', note: '',
  } });
  expect(external.pointer.version).not.toBe(infoBefore.pointer.version);
  await fixtureSnapshot(run, { action: 'uncertain', value: false });
  await save.getByRole('button', { name: '重试保存' }).click();
  await expect(save.getByText(/代际或条目已变化/)).toBeVisible();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBeGreaterThan(Date.now());
  const detail = await run.ask({ type: 'detail', itemId: external.id });
  expect(detail.secret.password).toBe('external-pw');
  await expect.poll(async () => (await storedVaultCaches(run))[0]?.pointer.version).toBe(external.pointer.version);
});

browserTest('DV02 online uncertain retry conflict on generation change resets stale cache', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await run.load({ style: 'native' });
  await fixtureSnapshot(run, { action: 'uncertain', value: true });
  await run.fill('generation-race', 'generation-pass-1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'generation-race');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText(/暂无法确认写入结果/)).toBeVisible();
  const recovered = await run.ask({ type: 'items' });
  expect(recovered.locked).toBe(false);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await fixtureSnapshot(run, { action: 'newGeneration' });
  await fixtureSnapshot(run, { action: 'uncertain', value: false });
  await save.getByRole('button', { name: '重试保存' }).click();
  await expect.poll(async () => (await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/无法连接|BuckyOS/);
});

browserTest('DV02 offline cache recovery failure keeps session and pending prompt', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await run.load({ style: 'native' });
  await fixtureSnapshot(run, { action: 'uncertain', value: true });
  await run.fill('recover-offline', 'recover-offline-pass!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'recover-offline');
  await save.getByRole('button', { name: '保存登录信息' }).click();
  await expect(save.getByText(/暂无法确认写入结果/)).toBeVisible();
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await expect(run.ask({ type: 'items' })).rejects.toThrow(/本地缓存已清除|联网/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBeGreaterThan(Date.now());
  await expect(save.getByRole('button', { name: '重试保存' })).toBeVisible();
  await fixtureSnapshot(run, { action: 'offline', value: false });
  const recovered = await run.ask({ type: 'items' });
  expect(recovered.locked).toBe(false);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await fixtureSnapshot(run, { action: 'uncertain', value: false });
  await save.getByRole('button', { name: '重试保存' }).click();
  await expect(save.getByText('已加密保存')).toBeVisible();
});

browserTest('DV02 online lock during in-flight save still updates cache', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await run.load({ style: 'native' });
  await fixtureSnapshot(run, { action: 'holdCommit' });
  const before = (await fixtureSnapshot(run, { action: 'info' })).commitAttempts;
  try {
    await run.fill('locked-save', 'locked-save-pass!');
    await run.page.locator('#login').click();
    const save = await run.waitForHint(saveTitle, 'locked-save');
    await save.getByRole('button', { name: '保存登录信息' }).click();
    await expect.poll(async () => (await fixtureSnapshot(run, { action: 'info' })).commitAttempts).toBeGreaterThan(before);
    await run.ask({ type: 'lock' });
    expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  } finally {
    await fixtureSnapshot(run, { action: 'releaseCommit' });
  }
  const stored = await fixtureSnapshot(run, { action: 'account', account: 'locked-save' });
  expect(stored).toHaveLength(1);
  await expect.poll(async () => (await storedVaultCaches(run))[0]?.itemIds.includes(stored[0].id)).toBe(true);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await run.ask({ type: 'unlock', password: master, duration: 5 });
  const detail = await run.ask({ type: 'detail', itemId: stored[0].id });
  expect(detail.secret.password).toBe('locked-save-pass!');
});

browserTest('DV02 in-flight server operation auth rejection clears cache even with a queued lock', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await fixtureSnapshot(run, { action: 'holdAccount' });
  let pending;
  let lock;
  try {
    const before = await fixtureCounts(run);
    pending = run.ask({ type: 'bind', appOrigin }).then(() => null, (error) => error.message);
    await expect.poll(async () => (await fixtureCounts(run)).account.total).toBeGreaterThan(before.account.total);
    lock = run.ask({ type: 'lock' });
    await fixtureSignal(run, { logout: true });
  } finally {
    await fixtureSnapshot(run, { action: 'releaseAccount' });
  }
  expect(await pending).toMatch(/失效|登录/);
  await lock;
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/无法连接|BuckyOS/);
});

browserTest('DV03 offline writes fail clearly and synchronize after reconnect', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const before = (await storedVaultCaches(run))[0];
  await run.load({ style: 'native' });
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await expect(run.ask({ type: 'bind', appOrigin })).rejects.toThrow(/无法连接|BuckyOS|联网/);
  await run.fill('offline-new', 'offline-pass-1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'offline-new');
  await expect(save.getByRole('button', { name: '保存登录信息' })).toBeVisible();
  await clickSavePrompt(save, '保存登录信息', '尚未保存');
  await expect(save.locator('main')).toContainText('需要联网后才能保存或更新');
  expect(await fixtureSnapshot(run, { action: 'account', account: 'offline-new' })).toHaveLength(0);
  expect((await storedVaultCaches(run))[0].itemIds).toEqual(before.itemIds);
  await fixtureSnapshot(run, { action: 'offline', value: false });
  await clickSavePrompt(save, '保存登录信息', '已加密保存');
  const stored = await fixtureSnapshot(run, { action: 'account', account: 'offline-new' });
  expect(stored).toHaveLength(1);
  await expect.poll(async () => (await storedVaultCaches(run))[0]?.itemIds.includes(stored[0].id)).toBe(true);
  const detail = await run.ask({ type: 'detail', itemId: stored[0].id });
  expect(detail.secret.password).toBe('offline-pass-1!');
});

browserTest('DV03 offline update of an existing password fails clearly and succeeds after reconnect', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const alice = (await run.ask({ type: 'items' })).items.find(({ account }) => account === 'alice');
  const before = await fixtureSnapshot(run, { action: 'account', account: 'alice' });
  await run.load({ style: 'native' });
  await run.fill('alice', 'fixture-A8!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await clickSavePrompt(save, '更新密码', '尚未保存');
  await expect(save.locator('main')).toContainText('需要联网后才能保存或更新');
  expect(await fixtureSnapshot(run, { action: 'account', account: 'alice' })).toEqual(before);
  await fixtureSnapshot(run, { action: 'offline', value: false });
  await clickSavePrompt(save, '更新密码', '密码已更新');
  const after = await fixtureSnapshot(run, { action: 'account', account: 'alice' });
  expect(after).toHaveLength(1);
  expect(after[0].recordVersion).not.toBe(before[0].recordVersion);
  const detail = await run.ask({ type: 'detail', itemId: alice.id });
  expect(detail.secret.password).toBe('fixture-A8!');
});

browserTest('DV04 unbind and rebind clear cache and isolate another binding cache', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const binding = (await run.ask({ type: 'state' })).binding;
  const oldCache = (await storedVaultCaches(run))[0];
  expect(oldCache.bindingId).toBe(binding.bindingId);
  const oldSnapshot = await getVaultCacheEntry(run, binding.bindingId);
  await run.ask({ type: 'unbind' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await run.ask({ type: 'bind', appOrigin });
  const rebound = (await run.ask({ type: 'state' })).binding;
  expect(rebound.bindingId).not.toBe(binding.bindingId);
  await expect.poll(async () => (await storedVaultCaches(run)).some(({ bindingId }) => bindingId === rebound.bindingId)).toBe(true);
  await putVaultCacheEntry(run, oldCache.bindingId, oldSnapshot);
  await deleteVaultCacheEntry(run, rebound.bindingId);
  await setStoredOffline(run, true);
  await closeOffscreen(run);
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/无法连接|BuckyOS/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  const caches = await storedVaultCaches(run);
  expect(caches.some(({ bindingId }) => bindingId === oldCache.bindingId)).toBe(true);
  expect(caches.some(({ bindingId }) => bindingId === rebound.bindingId)).toBe(false);
});

browserTest('DV04 concurrent rebind during in-flight save keeps new binding cache isolated', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const oldBinding = (await run.ask({ type: 'state' })).binding;
  await run.load({ style: 'native' });
  await run.fill('binding-race', 'binding-race-pass!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'binding-race');
  await run.worker.evaluate(() => {
    const original = chrome.storage.local.set.bind(chrome.storage.local);
    self.__releasePolicySet = undefined;
    let held = false;
    chrome.storage.local.set = async (items) => {
      if (!held && items && typeof items === 'object' && 'revision' in items && 'binding' in items) {
        held = true;
        await new Promise((resolve) => { self.__releasePolicySet = resolve; });
      }
      return original(items);
    };
  });
  const rebind = run.ask({ type: 'bind', appOrigin });
  await expect.poll(() => run.worker.evaluate(() => typeof self.__releasePolicySet === 'function')).toBe(true);
  await fixtureSnapshot(run, { action: 'holdWrite' });
  try {
    const beforeWrite = (await fixtureSnapshot(run, { action: 'info' })).writeAttempts;
    await save.getByRole('button', { name: '保存登录信息' }).click();
    await expect(save.getByRole('button', { name: '保存登录信息' })).toBeDisabled();
    await expect.poll(async () => (await fixtureSnapshot(run, { action: 'info' })).writeAttempts).toBeGreaterThan(beforeWrite);
    await run.worker.evaluate(() => self.__releasePolicySet());
    await rebind;
    const rebound = (await run.ask({ type: 'state' })).binding;
    expect(rebound.bindingId).not.toBe(oldBinding.bindingId);
    await expect.poll(async () => (await storedVaultCaches(run)).some(({ bindingId }) => bindingId === rebound.bindingId)).toBe(true);
    const caches = await storedVaultCaches(run);
    expect(caches.some(({ bindingId }) => bindingId === oldBinding.bindingId)).toBe(false);
  } finally {
    await fixtureSnapshot(run, { action: 'releaseWrite' });
  }
  const rebound = (await run.ask({ type: 'state' })).binding;
  expect(rebound.bindingId).not.toBe(oldBinding.bindingId);
  await expect.poll(async () => (await run.ask({ type: 'state' })).expiresAt).toBe(0);
  const finalCaches = await storedVaultCaches(run);
  expect(finalCaches.every(({ bindingId }) => bindingId === rebound.bindingId)).toBe(true);
  expect(finalCaches.some(({ bindingId }) => bindingId === oldBinding.bindingId)).toBe(false);
  await run.ask({ type: 'unlock', password: master, duration: 5 });
  expect((await run.ask({ type: 'items' })).locked).toBe(false);
});

browserTest('DV05 corrupt cache falls back online and refills; offline corrupt cache refuses unlock', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  const binding = (await run.ask({ type: 'state' })).binding;
  await run.ask({ type: 'lock' });
  await putVaultCacheEntry(run, binding.bindingId, { bindingId: binding.bindingId, schema: 999, broken: true });
  await closeOffscreen(run);
  await run.ask({ type: 'unlock', password: master, duration: 5 });
  await expect.poll(async () => (await storedVaultCaches(run))[0]?.schema).toBe(1);
  await expect.poll(async () => (await storedVaultCaches(run))[0]?.itemIds.length ?? 0).toBeGreaterThan(0);
  const items = await run.ask({ type: 'items' });
  expect(items.items.map(({ account }) => account)).toEqual(expect.arrayContaining(['alice', 'bob']));
  const alice = items.items.find(({ account }) => account === 'alice');
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe(secretFixtures.alice);

  await run.ask({ type: 'lock' });
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await putVaultCacheEntry(run, binding.bindingId, { bindingId: binding.bindingId, schema: 999, broken: true });
  await closeOffscreen(run);
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/无法连接|BuckyOS/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
});

browserTest('DV06 cache-backed popup shows local-cache status without polling and expiry still locks', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await run.ask({ type: 'lock' });
  const page = run.control;
  await page.clock.install();
  await page.reload();
  await expect(page.getByLabel('保险箱主密码')).toBeVisible();
  const before = await fixtureCounts(run);
  await page.getByLabel('保险箱主密码').fill(master);
  await page.getByRole('button', { name: '解锁', exact: true }).click();
  await expect(page.locator('.password-list .row').filter({ hasText: 'Alice personal' })).toBeVisible();
  const notice = page.locator('.notice').filter({ hasText: '当前使用本地缓存' });
  await expect(notice).toHaveText('当前使用本地缓存；保存或更新密码需要联网');
  await expect(page.locator('.notice').filter({ hasText: '离线' })).toHaveCount(0);
  const state = await run.ask({ type: 'state' });
  expect(state.cacheBacked).toBe(true);
  expect(state.expiresAt).toBeGreaterThan(Date.now());

  await page.clock.fastForward(11_000);
  await page.waitForTimeout(300);
  await expect(page.locator('.password-list .row').filter({ hasText: 'Alice personal' })).toBeVisible();
  await expect(notice).toBeVisible();
  const after = await fixtureCounts(run);
  expectNoZoneReads(before, after);
  expect(after['check-connection']).toBe(before['check-connection']);
  expect(await run.ask({ type: 'state' })).toMatchObject({ cacheBacked: true, expiresAt: state.expiresAt });
  const checked = await run.ask({ type: 'check-connection' });
  expect(checked).toMatchObject({ cacheBacked: true, expiresAt: state.expiresAt });

  await page.getByRole('button', { name: '锁定', exact: true }).click();
  await expect(page.getByLabel('保险箱主密码')).toBeVisible();
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  const again = await run.ask({ type: 'unlock', password: master, duration: 5 });
  expect(again.expiresAt).toBeGreaterThan(Date.now());
  await fixtureSignal(run, { offset: 6 * 60_000 });
  await page.clock.fastForward(6 * 60_000);
  await expect(page.getByLabel('保险箱主密码')).toBeVisible();
  await expect.poll(async () => (await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect((await run.ask({ type: 'items' })).locked).toBe(true);
});

browserTest('DV06 cached listing does not wait for a hanging background online check', async ({ run }) => {
  test.setTimeout(120_000);
  await stopPopupPolling(run);
  await run.unlock();
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await run.ask({ type: 'lock' });
  await fixtureSnapshot(run, { action: 'holdAccount' });
  try {
    await run.ask({ type: 'unlock', password: master, duration: 5 });
    const items = await Promise.race([
      run.ask({ type: 'items' }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('items waited for a hanging online check')), 3000)),
    ]);
    expect(items.locked).toBe(false);
    expect(items.items.map(({ account }) => account)).toEqual(expect.arrayContaining(['alice', 'bob']));
    expect((await run.ask({ type: 'state' })).cacheBacked).toBe(true);
  } finally {
    await fixtureSnapshot(run, { action: 'releaseAccount' });
  }
});

browserTest('017-DV01 cache-backed reads and hint, toolbar and automatic fills make no zone reads', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const before = await fixtureCounts(run);

  await run.load({ style: 'prefilled' });
  await run.page.locator('#password').click();
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await expect(run.page.locator('#user')).toHaveValue('alice');

  await run.load({ style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  const hint = await run.waitForHint(accountsTitle, 'alice');
  await clickUntil(() => hint.getByRole('button', { name: /alice/u }).click(),
    async () => (await run.page.locator('#password').inputValue()) === secretFixtures.alice);
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  await expect(run.page.locator('#user')).toHaveValue('alice');

  const { toolbarTarget } = await run.ask({ type: 'state', captureTarget: true });
  const alice = (await run.ask({ type: 'items' })).items.find(({ account }) => account === 'alice');
  await run.page.locator('#user').fill('');
  await run.page.locator('#password').fill('');
  await run.ask({ type: 'toolbar-fill', itemId: alice.id, target: toolbarTarget });
  await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);

  const detail = await run.ask({ type: 'detail', itemId: alice.id });
  expect(detail.secret.password).toBe(secretFixtures.alice);
  await run.control.reload();
  await run.control.evaluate(() => {
    window.__copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(value) { window.__copied.push(value); } } });
  });
  const aliceRow = run.control.locator('.password-list .row').filter({ hasText: 'Alice personal' });
  await expect(aliceRow).toBeVisible();
  await aliceRow.click();
  await expect(run.control.locator('.detail h2')).toHaveText('Alice personal');
  await run.control.locator('.detail button').filter({ hasText: /^复制$/ }).last().click();
  await expect.poll(async () => run.control.evaluate(() => window.__copied)).toContain(secretFixtures.alice);

  expectNoZoneReads(before, await fixtureCounts(run));
});

browserTest('017-DV04 server logout is handled by the next server operation', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const before = await fixtureCounts(run);
  await fixtureSignal(run, { logout: true });
  const items = await run.ask({ type: 'items' });
  expect(items.locked).toBe(false);
  const alice = items.items.find(({ account }) => account === 'alice');
  expect((await run.ask({ type: 'detail', itemId: alice.id })).secret.password).toBe(secretFixtures.alice);
  expect((await run.ask({ type: 'check-connection' })).expiresAt).toBeGreaterThan(Date.now());
  expectNoZoneReads(before, await fixtureCounts(run));
  await expect(run.ask({ type: 'bind', appOrigin })).rejects.toThrow(/失效|登录/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
});

browserTest('017-DV04 server account switch is handled by the next server operation', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await fixtureSignal(run, { switchAccount: true });
  expect((await run.ask({ type: 'items' })).locked).toBe(false);
  await run.fill('next-op-account', 'next-op-pass-1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'next-op-account');
  await save.getByRole('button', { name: '保存登录信息' }).click().catch(() => undefined);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
  await expect(run.control.getByRole('alert').first()).toContainText(/失效|账号|登录/);
});

browserTest('017-DV04 server generation change is handled by the next server operation', async ({ run }) => {
  test.setTimeout(180_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const alice = (await run.ask({ type: 'items' })).items.find(({ account }) => account === 'alice');
  expect(alice).toBeTruthy();
  await fixtureSnapshot(run, { action: 'newGeneration' });
  await run.fill('generation-next', 'generation-next-pass!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'generation-next');
  await save.getByRole('button', { name: '保存登录信息' }).click().catch(() => undefined);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await expect(run.control.getByRole('alert').first()).toContainText(/代际|重新解锁|重新加载/);
});

browserTest('017-DV05 metadata snapshot reads stay local and writes update them immediately', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const before = await fixtureCounts(run);
  await run.ask({ type: 'state', captureTarget: true });
  await run.page.locator('#password').press('ArrowDown');
  const hint = await run.waitForHint(accountsTitle, 'alice');
  await expect(hint.locator('main')).toContainText('bob');
  await run.ask({ type: 'items' });
  await run.ask({ type: 'check-connection' });
  expectNoZoneReads(before, await fixtureCounts(run));

  await run.load({ style: 'native' });
  await run.fill('snapshot-write', 'snapshot-write-pass!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'snapshot-write');
  await clickSavePrompt(save, '保存登录信息', '已加密保存');
  const info = await fixtureSnapshot(run, { action: 'info' });
  await expect.poll(async () => {
    const [snapshot] = await storedSnapshots(run);
    return snapshot?.version.version === info.pointer.version &&
      snapshot.accounts.filter((account) => account === 'snapshot-write').length === 1;
  }).toBe(true);
  await run.load({ style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  const updated = await run.waitForHint(accountsTitle, 'snapshot-write');
  await expect(updated.locator('main')).toContainText('snapshot-write');
});

browserTest('017-DV06 corrupt metadata snapshot falls back online and refills', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const binding = (await run.ask({ type: 'state' })).binding;
  await run.control.evaluate(async (bindingId) => {
    const opening = indexedDB.open('secret-box-metadata', 1);
    const database = await new Promise((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      const transaction = database.transaction('snapshots', 'readwrite');
      transaction.objectStore('snapshots').put({ bindingId, schema: 999, broken: true }, bindingId);
      await new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
    } finally {
      database.close();
    }
  }, binding.bindingId);
  await closeOffscreen(run);
  await run.load({ style: 'native' });
  const before = await fixtureCounts(run);
  await run.page.locator('#password').press('ArrowDown');
  const hint = await run.waitForHint(accountsTitle, 'alice');
  await expect(hint.locator('main')).toContainText('bob');
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  expect((await fixtureCounts(run)).storage.listPasswordMetadata).toBeGreaterThan(before.storage.listPasswordMetadata);
});

browserTest('017-DV04 update authorization failure clears cache and snapshot', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await run.fill('alice', 'updated-alice-pass!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, '更新密码');
  await fixtureSignal(run, { logout: true });
  await save.getByRole('button', { name: '更新密码' }).click().catch(() => undefined);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
});

browserTest('017-DV04 opening the app with rejected authorization clears cache', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await launchGateway(run, 'expired');
  const { binding } = await run.ask({ type: 'state' });
  await expect(run.ask({ type: 'open-app', bindingId: binding.bindingId }))
    .rejects.toThrow(/重新登录|失效|登录/);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
});

browserTest('017-DV07 remote-added record survives local new save and later update', async ({ run }) => {
  test.setTimeout(180_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  const remote = await fixtureSnapshot(run, { action: 'add', input: {
    type: 'password', name: 'Remote added', account: 'remote-added', password: 'remote-added-pass!', url: loginOrigin, tag: 'fixture', note: '',
  } });
  await run.fill('local-new', 'local-new-pass!');
  await run.page.locator('#login').click();
  const saveNew = await run.waitForHint(saveTitle, 'local-new');
  await clickSavePrompt(saveNew, '保存登录信息', '已加密保存');
  const local = await fixtureSnapshot(run, { action: 'account', account: 'local-new' });
  expect(local).toHaveLength(1);
  await expect.poll(async () => {
    const ids = (await storedVaultCaches(run))[0]?.itemIds ?? [];
    return ids.includes(remote.id) && ids.includes(local[0].id);
  }).toBe(true);
  const items = await run.ask({ type: 'items' });
  expect(items.items.map(({ account }) => account)).toEqual(expect.arrayContaining(['remote-added', 'local-new']));

  await run.load({ style: 'native' });
  await run.fill('remote-added', 'remote-added-pass-2!');
  await run.page.locator('#login').click();
  const saveUpdate = await run.waitForHint(saveTitle, '更新密码');
  await clickSavePrompt(saveUpdate, '更新密码', '密码已更新');
  const updated = await fixtureSnapshot(run, { action: 'account', account: 'remote-added' });
  expect(updated).toHaveLength(1);
  expect(updated[0].recordVersion).not.toBe(remote.recordVersion);
  expect((await run.ask({ type: 'detail', itemId: remote.id })).secret.password).toBe('remote-added-pass-2!');
});

browserTest('017-DV07 retryable pointer conflict keeps cache and allows retry', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await fixtureSnapshot(run, { action: 'pointerConflict', value: true });
  const save = await (async () => {
    await run.fill('retryable-account', 'retryable-pass-1!');
    await run.page.locator('#login').click();
    return await run.waitForHint(saveTitle, 'retryable-account');
  })();
  try {
    await clickSavePrompt(save, '保存登录信息', '尚未保存');
    await expect(save.locator('main')).toContainText(/活动指针正在更新|请重试/);
    expect((await storedVaultCaches(run)).length).toBe(1);
    expect((await run.ask({ type: 'state' })).expiresAt).toBeGreaterThan(Date.now());
    expect((await run.ask({ type: 'items' })).locked).toBe(false);
    await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  } finally {
    await fixtureSnapshot(run, { action: 'pointerConflict', value: false });
  }
  await clickSavePrompt(save, '保存登录信息', '已加密保存');
  const stored = await fixtureSnapshot(run, { action: 'account', account: 'retryable-account' });
  expect(stored).toHaveLength(1);
});

browserTest('017-DV07 write-path generation conflict resets session and cache', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await fixtureSnapshot(run, { action: 'writeGenerationConflict', value: true });
  await run.fill('write-gen-account', 'write-gen-pass-1!');
  await run.page.locator('#login').click();
  const save = await run.waitForHint(saveTitle, 'write-gen-account');
  await save.getByRole('button', { name: '保存登录信息' }).click().catch(() => undefined);
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await expect(run.control.getByRole('alert').first()).toContainText(/代际|重新解锁|重新加载/);
});

browserTest('017-DV07 locked write-path generation conflict clears retained cache', async ({ run }) => {
  test.setTimeout(150_000);
  await stopPopupPolling(run);
  await run.unlock();
  await run.load({ style: 'native' });
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(1);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(1);
  await fixtureSnapshot(run, { action: 'writeGenerationConflict', value: true });
  await fixtureSnapshot(run, { action: 'holdWrite' });
  const before = (await fixtureSnapshot(run, { action: 'info' })).writeAttempts;
  try {
    await run.fill('locked-gen-account', 'locked-gen-pass-1!');
    await run.page.locator('#login').click();
    const save = await run.waitForHint(saveTitle, 'locked-gen-account');
    await save.getByRole('button', { name: '保存登录信息' }).click();
    await expect.poll(async () => (await fixtureSnapshot(run, { action: 'info' })).writeAttempts).toBeGreaterThan(before);
    await run.ask({ type: 'lock' });
    expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
    expect((await storedVaultCaches(run)).length).toBe(1);
  } finally {
    await fixtureSnapshot(run, { action: 'releaseWrite' });
  }
  await expect.poll(async () => (await storedVaultCaches(run)).length).toBe(0);
  await expect.poll(async () => (await storedSnapshots(run)).length).toBe(0);
  expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
  expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  await fixtureSnapshot(run, { action: 'offline', value: true });
  await expect(run.ask({ type: 'unlock', password: master, duration: 5 })).rejects.toThrow(/无法连接|BuckyOS/);
  await expect(run.control.getByRole('alert').first()).toContainText(/代际|重新解锁|重新加载/);
});

browserTest('UX-01 multilingual action, field and result labels recognize a Spanish login widget', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'spanish-widget', origin: loginOrigin });
  await run.fill('usuario-uno', 'clave-fixture-1');
  await run.page.locator('#login').click();
  await expect(run.page.locator('h1')).toHaveText('Inicio de sesión correcto');
  const save = await run.waitForHint(saveTitle, 'usuario-uno');
  await expectHintCount(run, saveTitle, 1);
  await confirmSavedHint(run, 'usuario-uno');
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'usuario-uno');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret)
    .toMatchObject({ url: loginOrigin, password: 'clave-fixture-1' });
});

browserTest('UX-02 multilingual failure and unrelated status texts are not treated as login results', async ({ run }) => {
  await run.unlock();
  const failures = [
    ['fr', 'Échec de la connexion'],
    ['de', 'Anmeldung fehlgeschlagen'],
    ['es', 'Contraseña incorrecta'],
    ['it', 'Accesso non riuscito'],
    ['nl', 'Inloggen mislukt'],
    ['pt', 'Falha no login'],
  ];
  for (const [lang, text] of failures) {
    await run.page.route(loginOrigin + '/done', (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: '<main><h1>' + text + '</h1></main>' }));
    await run.load({ style: 'native' });
    const account = 'failure-' + lang;
    await run.fill(account, 'failure-secret-' + lang);
    await run.page.locator('#login').click();
    await expect(run.page).toHaveURL(loginOrigin + '/done');
    await expect(run.page.locator('h1')).toHaveText(text);
    await run.page.waitForTimeout(900);
    await noSave(run);
    expect((await run.ask({ type: 'items' })).items.some(({ account: saved }) => saved === account)).toBe(false);
  }
});

browserTest('UX-03 a trusted field-group exit with no request or navigation evidence offers a save prompt', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'exit-only' });
  await run.fill('exit-user', 'exit-secret');
  await run.page.locator('#login').click();
  await expect(run.page.locator('h1')).toHaveText('Account home');
  const save = await run.waitForHint(saveTitle, 'exit-user');
  await expectHintCount(run, saveTitle, 1);
  await confirmSavedHint(run, 'exit-user');
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'exit-user');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret)
    .toMatchObject({ url: loginOrigin, password: 'exit-secret' });

  await run.load({ style: 'remain' });
  await run.fill('remain-user', 'remain-secret');
  await run.page.locator('#login').click();
  await run.page.waitForTimeout(1500);
  await noSave(run);
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'remain-user')).toBe(false);

  await run.load({ style: 'exit-failure' });
  await run.fill('failure-exit-user', 'failure-exit-secret');
  await run.page.locator('#login').click();
  await expect(run.page.locator('h1')).toHaveText('Login failed');
  await run.page.waitForTimeout(1500);
  await noSave(run);
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'failure-exit-user')).toBe(false);

  await run.load({ style: 'exit-navigate' });
  await run.fill('navigate-exit-user', 'navigate-exit-secret');
  await run.page.locator('#login').click();
  await expect(run.page.locator('#continue')).toBeVisible();
  await run.page.locator('#continue').click();
  await expect(run.page.locator('h1')).toHaveText('Other page');
  await run.page.waitForTimeout(1500);
  await noSave(run);
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'navigate-exit-user')).toBe(false);

  await run.load({ style: 'exit-route-change' });
  await run.fill('route-change-user', 'route-change-secret');
  await run.page.locator('#login').click();
  await expect(run.page.locator('h1')).toHaveText('Account home');
  await run.page.waitForTimeout(1500);
  await noSave(run);
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'route-change-user')).toBe(false);

  await run.load({ style: 'native' });
  await run.fill('draft-exit-user', 'draft-exit-secret');
  await expect.poll(() => run.tracked()).toMatchObject({ input: true, staged: true });
  await run.page.locator('main').evaluate((main) => main.remove());
  await noSave(run);
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'draft-exit-user')).toBe(false);

  await run.load({ style: 'exit-only' });
  await run.fill('timeout-exit-user', 'timeout-exit-secret');
  await run.page.locator('#login').click();
  await expect(run.page.locator('h1')).toHaveText('Account home');
  await run.waitForHint(saveTitle, 'timeout-exit-user');
  await expectHintCount(run, saveTitle, 1);
  const pending = await run.tracked();
  expect(pending?.submittedAt).toEqual(expect.any(Number));
  const switchTabs = () => run.worker.evaluate(async (loginUrl) => {
    const tabs = await chrome.tabs.query({});
    const target = tabs.find(({ url }) => url === loginUrl);
    const other = tabs.find(({ id }) => id !== target?.id);
    if (!target || !other) throw new Error('Missing tabs for activation');
    await chrome.tabs.update(other.id, { active: true });
    await chrome.tabs.update(target.id, { active: true });
  }, run.page.url());
  await switchTabs();
  await expect.poll(async () => (await run.hints(saveTitle)).length).toBe(1);
  await run.worker.evaluate((time) => {
    globalThis.__realDateNow = Date.now;
    Date.now = () => time;
  }, pending.submittedAt + 121_000);
  try {
    await switchTabs();
    await expect.poll(async () => (await run.hints(saveTitle)).length, { timeout: 5000 }).toBe(0);
  } finally {
    await run.worker.evaluate(() => {
      if (globalThis.__realDateNow) Date.now = globalThis.__realDateNow;
    });
  }
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'timeout-exit-user')).toBe(false);
});

browserTest('UX-04 an authorized cross-origin login iframe is monitored under an unauthorized ancestor page', async ({ run }) => {
  await run.unlock();
  await run.page.route(appOrigin + '/frame-top', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<main><iframe title="Login" width="480" height="320" src="' + loginOrigin + '/frame-login"></iframe></main>' }));
  await run.page.goto(appOrigin + '/frame-top');
  const frame = run.page.frameLocator('iframe[title="Login"]');
  await expect(frame.locator('#user')).toBeVisible();
  await frame.locator('#user').fill('frame-user');
  await frame.locator('#password').fill('frame-secret');
  await frame.locator('#password').press('Escape');
  await run.page.bringToFront();
  await run.worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find(({ url }) => url === 'https://vault.example.test/frame-top');
    if (!tab) throw new Error('Missing fixture login tab');
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  });
  await frame.locator('#login').click();
  await expect(frame.locator('h1')).toHaveText('Account home');
  // The top page is not an authorized site, so the panel may fall back to a prompt window.
  let savedHintText = '';
  await expect.poll(async () => {
    for (const candidate of await run.hints(saveTitle)) {
      const text = await candidate.locator('main').innerText({ timeout: 1000 }).catch(() => '');
      if (!text.includes('frame-user')) continue;
      if (!text.includes('已加密保存')) {
        await candidate.getByRole('button', { name: '保存登录信息' }).click({ timeout: 2000 }).catch(() => undefined);
      }
      savedHintText = await candidate.locator('main').innerText({ timeout: 1000 }).catch(() => '');
      if (savedHintText.includes('已加密保存')) return true;
    }
    return false;
  }, { timeout: 25_000 }).toBe(true);
  expect(savedHintText).toContain(loginOrigin);
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'frame-user');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret)
    .toMatchObject({ url: loginOrigin, password: 'frame-secret' });
});

browserTest('UX-05 layout changes hide the anchored field without DOM attribute mutations and close the hint', async ({ run }) => {
  await run.unlock();
  await run.page.route('**/CAS/portal/loginAuth.html*', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: loginHtml('native').replace('<main>',
      '<style>@media (max-width: 700px) { #password { display: none !important; } }</style><main>') }));
  await run.load({ style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  const hint = await run.waitForHint(accountsTitle, 'alice');
  await expectHintCount(run, accountsTitle, 1);
  await run.page.setViewportSize({ width: 600, height: 768 });
  await expect.poll(async () => (await run.hints(accountsTitle)).length).toBe(0);
  await run.page.setViewportSize({ width: 1024, height: 768 });
  await run.page.locator('#password').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'alice');
});

browserTest('UX-06 HTTP pages are monitored and save a credential to their own origin', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native', origin: httpOrigin });
  await run.fill('http-user', 'http-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(httpOrigin + '/done');
  const save = await run.waitForHint(saveTitle, 'http-user');
  await expect(save.getByText(httpOrigin, { exact: true })).toBeVisible();
  await confirmSavedHint(run, 'http-user');
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'http-user');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret)
    .toMatchObject({ url: httpOrigin, password: 'http-secret' });

  await run.load({ style: 'native', origin: httpOrigin });
  await run.fill('http-user', 'http-updated-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(httpOrigin + '/done');
  const update = await run.waitForHint(saveTitle, '更新密码');
  await expect(update.getByText(httpOrigin, { exact: true })).toBeVisible();
  await confirmHintAction(run, 'http-user', '更新密码', '密码已更新');
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret)
    .toMatchObject({ url: httpOrigin, password: 'http-updated-secret' });
});

browserTest('UX-07 HTTP and HTTPS origins on the same host keep separate credentials', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native', origin: httpOrigin });
  await run.fill('scheme-user', 'scheme-http-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(httpOrigin + '/done');
  const httpHint = await run.waitForHint(saveTitle, 'scheme-user');
  await confirmSavedHint(run, 'scheme-user');

  await run.load({ style: 'native', origin: httpsPairOrigin });
  await run.fill('scheme-user', 'scheme-https-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(httpsPairOrigin + '/done');
  const httpsHint = await run.waitForHint(saveTitle, 'scheme-user');
  await expect(httpsHint.getByRole('button', { name: '保存登录信息' })).toBeVisible();
  await expect(httpsHint.getByRole('button', { name: '更新密码' })).toHaveCount(0);
  await expect(httpsHint.getByText(httpsPairOrigin, { exact: true })).toBeVisible();
  await confirmSavedHint(run, 'scheme-user');
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'scheme-user');
  expect(saved).toHaveLength(2);
  const urls = [];
  for (const item of saved) {
    const { secret } = await run.ask({ type: 'detail', itemId: item.id });
    urls.push(secret.url);
    expect(secret.password).toBe(secret.url === httpOrigin ? 'scheme-http-secret' : 'scheme-https-secret');
  }
  expect(new Set(urls)).toEqual(new Set([httpOrigin, httpsPairOrigin]));
});

browserTest('UX-08 multilingual widgets and non-login controls recognize localized actions, fields and status texts', async ({ run }) => {
  await run.unlock();
  const languages = [
    ['de', 'Anmeldung erfolgreich'],
    ['fr', 'Connexion réussie'],
    ['es', 'Inicio de sesión correcto'],
    ['it', 'Accesso riuscito'],
    ['nl', 'Succesvol ingelogd'],
    ['pt', 'Login realizado com sucesso'],
    ['zh', '登录成功'],
  ];
  for (const [lang, success] of languages) {
    await run.load({ style: 'localized-widget', lang });
    const account = 'multi-' + lang;
    await run.fill(account, 'multi-secret-' + lang);
    await run.page.locator('#login').click();
    await expect(run.page.locator('h1')).toHaveText(success);
    const save = await run.waitForHint(saveTitle, account);
    await expectHintCount(run, saveTitle, 1);
    await expect(save.getByText(loginOrigin, { exact: true })).toBeVisible();
    await save.getByRole('button', { name: '忽略' }).click();
    await expect.poll(async () => (await run.hints(saveTitle)).length).toBe(0);
  }
  await run.load({ style: 'localized-nonlogin' });
  await run.fill('nonlogin-user', 'nonlogin-secret');
  for (const [id, text] of [['#search', 'Buscar'], ['#signup', 'Crear cuenta'], ['#forgot', 'Olvidé mi contraseña']]) {
    expect(await run.page.locator(id).innerText()).toBe(text);
    await run.page.locator(id).click();
  }
  await run.page.waitForTimeout(600);
  await noSave(run);
  expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'nonlogin-user')).toBe(false);
});

browserTest('UX-09 an authorized HTTP login iframe under an HTTP top page saves to its own origin', async ({ run }) => {
  await run.unlock();
  await run.page.route(httpOrigin + '/http-frame-top', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<main><iframe title="Login" width="480" height="320" src="' + httpFrameOrigin + '/fixture-login?style=native"></iframe></main>' }));
  await run.page.goto(httpOrigin + '/http-frame-top');
  const frame = run.page.frameLocator('iframe[title="Login"]');
  await expect(frame.locator('#user')).toBeVisible();
  await frame.locator('#user').fill('http-frame-user');
  await frame.locator('#password').fill('http-frame-secret');
  await frame.locator('#password').press('Escape');
  await run.page.bringToFront();
  await run.worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find(({ url }) => url === 'http://plain.fixture.test/http-frame-top');
    if (!tab) throw new Error('Missing fixture login tab');
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  });
  await frame.locator('#login').click();
  await expect(frame.locator('h1')).toHaveText('Account home');
  const save = await run.waitForHint(saveTitle, 'http-frame-user');
  await expect(save.getByText(httpFrameOrigin, { exact: true })).toBeVisible();
  await confirmSavedHint(run, 'http-frame-user');
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'http-frame-user');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret)
    .toMatchObject({ url: httpFrameOrigin, password: 'http-frame-secret' });
});

browserTest('UX-10 unauthorized or unprotected source frames are not monitored', async ({ run }) => {
  await run.unlock();
  for (const [name, sourceOrigin, revoke] of [['unauthorized', otherOrigin, true], ['unprotected', unprotectedHttpOrigin, false]]) {
    const topOrigin = name === 'unprotected' ? httpOrigin : loginOrigin;
    await run.page.route(topOrigin + '/source-top-' + name, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<main><iframe title="Login" width="480" height="320" src="' + sourceOrigin + '/fixture-login?style=native"></iframe></main>' }));
    if (revoke) {
      await run.worker.evaluate((origin) => {
        const contains = chrome.permissions.contains;
        globalThis.fixtureRestorePermissions = () => { chrome.permissions.contains = contains; };
        chrome.permissions.contains = (permissions, ...args) => permissions.origins?.includes(origin + '/*')
          ? Promise.resolve(false) : contains.call(chrome.permissions, permissions, ...args);
      }, sourceOrigin);
    }
    try {
      await run.page.goto((name === 'unprotected' ? httpOrigin : loginOrigin) + '/source-top-' + name);
      const frame = run.page.frameLocator('iframe[title="Login"]');
      await expect(frame.locator('#user')).toBeVisible();
      await frame.locator('#user').fill('blocked-' + name);
      await frame.locator('#password').fill('blocked-secret-' + name);
      await frame.locator('#login').click();
      await expect(frame.locator('h1')).toHaveText('Account home');
      await run.page.waitForTimeout(1000);
      await noSave(run);
      expect((await run.ask({ type: 'items' })).items.some(({ account }) => account === 'blocked-' + name)).toBe(false);
    } finally {
      if (revoke) await run.worker.evaluate(() => fixtureRestorePermissions());
    }
  }
});

browserTest('UX-11 HTTP and HTTPS accounts do not suggest or fill each other across schemes', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native', origin: httpsPairOrigin });
  await run.fill('https-only-account', 'https-only-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(httpsPairOrigin + '/done');
  await confirmSavedHint(run, 'https-only-account');

  await run.load({ style: 'native', origin: httpOrigin });
  await expect(run.page.locator('#user')).toHaveValue('');
  await expect(run.page.locator('#password')).toHaveValue('');
  await run.page.locator('#user').click();
  await run.page.waitForTimeout(500);
  await expect(run.page.locator('#user')).toHaveValue('');
  await expect(run.page.locator('#password')).toHaveValue('');
  await run.page.locator('#password').press('ArrowDown');
  await run.page.waitForTimeout(700);
  for (const hint of await run.hints(accountsTitle)) {
    const text = await hint.locator('main').innerText({ timeout: 1000 }).catch(() => '');
    expect(text).not.toContain('https-only-account');
  }
  await run.page.keyboard.press('Escape');
  await run.fill('http-only-account', 'http-only-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(httpOrigin + '/done');
  await confirmSavedHint(run, 'http-only-account');

  await run.load({ style: 'native', origin: httpsPairOrigin });
  await expect(run.page.locator('#user')).toHaveValue('');
  await expect(run.page.locator('#password')).toHaveValue('');
  await run.page.locator('#password').press('ArrowDown');
  const httpsList = await run.waitForHint(accountsTitle, 'https-only-account');
  const httpsText = await httpsList.locator('main').innerText();
  expect(httpsText).not.toContain('http-only-account');
  await httpsList.getByRole('button', { name: '关闭' }).click();
  await run.page.locator('#user').click();
  await expect(run.page.locator('#user')).toHaveValue('https-only-account');
  expect(await run.page.locator('#password').inputValue()).not.toBe('http-only-secret');

  await run.load({ style: 'native', origin: httpOrigin });
  await run.page.locator('#password').press('ArrowDown');
  const httpList = await run.waitForHint(accountsTitle, 'http-only-account');
  const httpText = await httpList.locator('main').innerText();
  expect(httpText).not.toContain('https-only-account');
});

browserTest('UX-12 visibility rechecks keep hints on scroll or unrelated resize and close them when fields hide', async ({ run }) => {
  await run.unlock();
  await run.page.route('**/CAS/portal/loginAuth.html*', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<style>@media (max-width: 700px) { #wrap { display: none !important; } }</style>' +
      '<main><div id="wrap"><form method="post" action="/done">' + fields +
      '<button type="submit" id="login">Log in</button></form></div><div style="height: 1800px"></div></main>' }));
  await run.load({ style: 'native' });
  await run.page.locator('#password').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'alice');
  await expectHintCount(run, accountsTitle, 1);
  await run.page.evaluate(() => window.scrollBy(0, 20));
  await run.page.waitForTimeout(1200);
  await expect.poll(async () => (await run.hints(accountsTitle)).length).toBe(1);
  await run.page.setViewportSize({ width: 960, height: 720 });
  await run.page.waitForTimeout(1200);
  await expect.poll(async () => (await run.hints(accountsTitle)).length).toBe(1);
  await run.page.setViewportSize({ width: 600, height: 768 });
  await expect.poll(async () => (await run.hints(accountsTitle)).length).toBe(0);
  await run.page.setViewportSize({ width: 1024, height: 768 });
  await run.page.locator('#password').press('ArrowDown');
  await run.waitForHint(accountsTitle, 'alice');
});

browserTest('UX-13 an authorized HTTPS login iframe is monitored under an HTTP top page', async ({ run }) => {
  await run.unlock();
  await run.page.route(httpOrigin + '/https-frame-top', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<main><iframe title="Login" width="480" height="320" src="' + loginOrigin + '/frame-login"></iframe></main>' }));
  await run.page.goto(httpOrigin + '/https-frame-top');
  const frame = run.page.frameLocator('iframe[title="Login"]');
  await expect(frame.locator('#user')).toBeVisible();
  await frame.locator('#user').fill('https-frame-user');
  await frame.locator('#password').fill('https-frame-secret');
  await frame.locator('#password').press('Escape');
  await run.page.bringToFront();
  await run.worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find(({ url }) => url === 'http://plain.fixture.test/https-frame-top');
    if (!tab) throw new Error('Missing fixture login tab');
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  });
  await frame.locator('#login').click();
  await expect(frame.locator('h1')).toHaveText('Account home');
  const save = await run.waitForHint(saveTitle, 'https-frame-user');
  await expect(save.getByText(loginOrigin, { exact: true })).toBeVisible();
  await confirmSavedHint(run, 'https-frame-user');
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'https-frame-user');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret)
    .toMatchObject({ url: loginOrigin, password: 'https-frame-secret' });
});

browserTest('UX-14 an authorized loopback HTTP login iframe is monitored inside an HTTPS top page', async ({ run }) => {
  await run.unlock();
  await run.page.route(loginOrigin + '/loopback-frame-top', (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<main><iframe title="Login" width="480" height="320" src="' + loopbackHttpOrigin + '/fixture-login?style=native"></iframe></main>' }));
  await run.page.goto(loginOrigin + '/loopback-frame-top');
  const frame = run.page.frameLocator('iframe[title="Login"]');
  await expect(frame.locator('#user')).toBeVisible();
  await frame.locator('#user').fill('loopback-frame-user');
  await frame.locator('#password').fill('loopback-frame-secret');
  await frame.locator('#password').press('Escape');
  await run.page.bringToFront();
  await run.worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find(({ url }) => url === 'https://id1.cloud.huawei.com/loopback-frame-top');
    if (!tab) throw new Error('Missing fixture login tab');
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  });
  await frame.locator('#login').click();
  await expect(frame.locator('h1')).toHaveText('Account home');
  const save = await run.waitForHint(saveTitle, 'loopback-frame-user');
  await expect(save.getByText(loopbackHttpOrigin, { exact: true })).toBeVisible();
  await confirmSavedHint(run, 'loopback-frame-user');
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'loopback-frame-user');
  expect(saved).toHaveLength(1);
  expect((await run.ask({ type: 'detail', itemId: saved[0].id })).secret)
    .toMatchObject({ url: loopbackHttpOrigin, password: 'loopback-frame-secret' });
});

browserTest('UX-15 HTTPS-stored credentials offer a new save on an HTTP login of the same account', async ({ run }) => {
  await run.unlock();
  await run.load({ style: 'native', origin: httpsPairOrigin });
  await run.fill('reverse-user', 'https-reverse-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(httpsPairOrigin + '/done');
  await confirmSavedHint(run, 'reverse-user');
  await run.load({ style: 'native', origin: httpOrigin });
  await run.fill('reverse-user', 'http-reverse-secret');
  await run.page.locator('#login').click();
  await expect(run.page).toHaveURL(httpOrigin + '/done');
  const save = await run.waitForHint(saveTitle, 'reverse-user');
  await expect(save.getByRole('button', { name: '保存登录信息' })).toBeVisible();
  await expect(save.getByRole('button', { name: '更新密码' })).toHaveCount(0);
  await expect(save.getByText(httpOrigin, { exact: true })).toBeVisible();
  await confirmSavedHint(run, 'reverse-user');
  const saved = (await run.ask({ type: 'items' })).items.filter(({ account }) => account === 'reverse-user');
  expect(saved).toHaveLength(2);
  const records = [];
  for (const item of saved) records.push((await run.ask({ type: 'detail', itemId: item.id })).secret);
  expect(records.find(({ url }) => url === httpOrigin)?.password).toBe('http-reverse-secret');
  expect(records.find(({ url }) => url === httpsPairOrigin)?.password).toBe('https-reverse-secret');
});

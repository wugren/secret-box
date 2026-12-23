import { expect } from '@playwright/test';

const minute = 60_000;
const button = (page, name) => page.getByRole('button', { name, exact: true });
const alice = (page) => page.locator('.password-list .row').filter({ hasText: 'Alice personal' });

function vaultProbe(run, command = {}) {
  return run.worker.evaluate((request) => new Promise((resolve, reject) => {
    const channel = new BroadcastChannel('dv-panel');
    const timer = setTimeout(() => {
      channel.close();
      reject(new Error('DV vault worker did not respond'));
    }, 3000);
    channel.onmessage = ({ data }) => {
      clearTimeout(timer);
      channel.close();
      resolve(data);
    };
    channel.postMessage(request);
  }), command);
}

async function locked(page) {
  await expect(page.getByLabel('保险箱主密码')).toBeVisible();
  await expect(page.locator('input[type=url]')).toHaveCount(0);
  await expect(page.getByLabel('解锁时长')).toHaveValue('5');
  await expect(button(page, '解锁')).toBeVisible();
  await expect(page.locator('.search, .password-list, .detail, .secret, [aria-label="当前站点的建议账号"]')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(/Alice personal|Bob work|当前站点的建议账号/);
}

async function noListRequests(run) {
  expect(await vaultProbe(run)).toMatchObject({ items: 0, 'toolbar-accounts': 0 });
}

async function submit(page, password) {
  await page.getByLabel('保险箱主密码').fill(password);
  await page.getByLabel('解锁时长').selectOption('5');
  await button(page, '解锁').click();
}

async function reopen(run) {
  const url = run.control.url();
  await run.control.close();
  const page = await run.context.newPage();
  await page.goto(url);
  return page;
}

async function denyReads(page, itemId) {
  const [list, detail] = await page.evaluate(async (id) => [
    await chrome.runtime.sendMessage({ type: 'items' }),
    await chrome.runtime.sendMessage({ type: 'detail', itemId: id }),
  ], itemId);
  expect(list.value).toEqual({ locked: true, items: [] });
  expect(detail.error).toBeTruthy();
  expect(detail.value).toBeUndefined();
}

export function registerPopupCases(browserTest, { appOrigin, master, secretFixtures, fixtureSnapshot }) {
  async function unlock(run, timed = false) {
    const page = run.control;
    if (timed) await page.clock.install();
    await page.reload();
    // Isolate deadline regressions even on builds with a separate unlock button.
    if (timed) {
      await expect(button(page, '解锁')).toBeVisible();
      if (!(await page.getByLabel('保险箱主密码').count())) await button(page, '解锁').click();
    }
    await submit(page, master);
    await expect(alice(page)).toBeVisible();
    await expect(page.getByText('Bob work', { exact: true })).toBeVisible();
    return page;
  }

  async function searchAndReveal(page) {
    await page.getByRole('searchbox').fill('alice');
    await expect(page.getByText('Bob work', { exact: true })).toHaveCount(0);
    await alice(page).click();
    await expect(page.locator('.detail h2')).toHaveText('Alice personal');
    await page.locator('.detail button').filter({ hasText: /^显示$/ }).click();
    await expect(page.locator('.secret')).toHaveText(secretFixtures.alice);
  }

  browserTest('DV02 popup access unlocks a legacy vault with a short master and site password', async ({ run }) => {
    await fixtureSnapshot(run, { action: 'newGeneration', legacy: true });
    await fixtureSnapshot(run, { action: 'add', input: {
      type: 'password', name: 'Legacy login', account: 'legacy', password: 'x', url: appOrigin, tag: '', note: '',
    } });
    const page = run.control;
    await page.reload();
    await submit(page, 'old');
    await page.getByRole('button', { name: /Legacy login/ }).click();
    await expect(page.locator('.detail h2')).toHaveText('Legacy login');
    await page.locator('.detail button').filter({ hasText: /^显示$/ }).click();
    await expect(page.locator('.secret')).toHaveText('x');
  });

  browserTest('B01 popup access from the toolbar opens the bound vault', async ({ run }) => {
    await run.load({ style: 'native' });
    // A real action popup has different MessageSender fields from a tab at popup.html.
    const toolbarText = () => run.control.evaluate(() =>
      chrome.extension.getViews({ type: 'popup' })[0]?.document.body.innerText);
    await run.control.evaluate(() => chrome.action.openPopup());
    await expect.poll(toolbarText).toContain('保险箱主密码');
    expect(await toolbarText()).toContain('解锁时长');
    expect(await toolbarText()).not.toMatch(/网页 App 地址|Alice personal|Bob work/);
    await run.control.evaluate((password) => {
      const view = chrome.extension.getViews({ type: 'popup' })[0];
      const input = view.document.querySelector('input[type=password]');
      Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, 'value').set.call(input, password);
      input.dispatchEvent(new view.Event('input', { bubbles: true }));
      input.form.requestSubmit();
    }, master);
    await expect.poll(toolbarText).toContain('Alice personal');
    await run.control.evaluate(() => chrome.extension.getViews({ type: 'popup' })[0].close());
    await expect.poll(toolbarText).toBeUndefined();
    await run.control.evaluate(() => chrome.action.openPopup());
    await expect.poll(toolbarText).toContain('Alice personal');
    expect(await toolbarText()).not.toMatch(/网页 App 地址|保险箱主密码/);
  });

  browserTest('B04 popup access distinguishes an unavailable state from no binding', async ({ run }) => {
    const page = run.control;
    await page.addInitScript(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (request) => request.type === 'state'
        ? new Promise((resolve) => { window.failRead = () => resolve({ error: '读取状态失败' }); })
        : send(request);
    });
    await page.reload();
    await page.waitForFunction(() => !!window.failRead);
    const forms = page.locator('input[type=url], .password-list, .detail, .secret');
    await expect(page.getByText('正在读取密匣状态…')).toBeVisible();
    await expect(forms).toHaveCount(0);
    await page.evaluate(() => window.failRead());
    await expect(page.getByRole('alert')).toContainText('读取状态失败');
    await expect(forms).toHaveCount(0);
    await locked(await reopen(run));
  });

  browserTest('B04 popup access clears the disconnected view and keeps the binding', async ({ run }) => {
    const page = await unlock(run);
    await run.worker.evaluate(() => chrome.offscreen.closeDocument());
    await expect(page.getByRole('alert')).toContainText('面板连接已断开', { timeout: 10000 });
    await expect(page.locator('input[type=url], .password-list, .detail, .secret')).toHaveCount(0);
    await locked(await reopen(run));
  });

  browserTest('L01 popup access stays private after binding, settings and reopening', async ({ run }) => {
    const page = run.control;
    await run.ask({ type: 'unbind' });
    await page.reload();
    await expect(page.locator('input[type=url]')).toBeVisible();
    await expect(page.getByLabel('保险箱主密码')).toHaveCount(0);
    await page.locator('input[type=url]').fill(appOrigin);
    await button(page, '连接保险箱').click();
    await locked(page);
    await expect(page.getByRole('button', { name: /打开网页 App/ })).toBeEnabled();
    await button(page, '设置').click();
    await expect(page.locator('input[type=url]')).toBeVisible();
    await button(page, '返回').click();
    await locked(page);
    await run.load({ style: 'native' });
    await page.reload();
    await locked(page);
    await locked(await reopen(run));
    await noListRequests(run);
  });

  browserTest('L02 popup access can retry an incorrect password without exposing entries', async ({ run }) => {
    await run.control.reload();
    await submit(run.control, 'incorrect-password');
    await expect(run.control.getByRole('alert')).toContainText('主密码错误');
    await locked(run.control);
    await noListRequests(run);
    await submit(run.control, master);
    await expect(alice(run.control)).toBeVisible();
  });

  browserTest('L03 popup access supports search, detail and reuse before expiry', async ({ run }) => {
    await run.load({ style: 'native' });
    const page = await unlock(run);
    await expect(page.getByText('当前站点的建议账号')).toBeVisible();
    const reads = await vaultProbe(run);
    expect(reads.items).toBeGreaterThan(0);
    expect(reads['toolbar-accounts']).toBeGreaterThan(0);
    const { expiresAt } = await run.ask({ type: 'state' });
    await searchAndReveal(page);
    await vaultProbe(run, { offset: 4 * minute });
    const next = await reopen(run);
    await expect(alice(next)).toBeVisible();
    await expect(next.locator('input[type=url], .unlock-form')).toHaveCount(0);
    expect(await next.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'state' })).value.expiresAt)).toBe(expiresAt);
  });

  browserTest('L04 popup access ignores a successful list reply delivered after manual lock', async ({ run }) => {
    const page = await unlock(run);
    await searchAndReveal(page);
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (request) => {
        const reply = await send(request);
        if (request.type === 'items' && !window.releaseList) {
          window.heldListHasAlice = reply.value.items.some(({ account }) => account === 'alice');
          await new Promise((resolve) => { window.releaseList = resolve; });
        }
        return reply;
      };
      window.dispatchEvent(new Event('focus'));
    });
    await expect.poll(() => page.evaluate(() => window.heldListHasAlice)).toBe(true);
    await button(page, '锁定').click();
    await locked(page);
    await page.evaluate(async () => {
      window.releaseList();
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    await locked(page);
    expect(await run.ask({ type: 'items' })).toEqual({ locked: true, items: [] });
  });

  browserTest('DV05 L06 popup access expires with visible details and can be unlocked again', async ({ run }) => {
    const page = await unlock(run, true);
    const { items } = await run.ask({ type: 'items' });
    const id = items.find(({ account }) => account === 'alice').id;
    await searchAndReveal(page);
    // Advance the view independently. Its own timer must remove the visible password.
    await page.clock.fastForward(6 * minute);
    await locked(page);
    await vaultProbe(run, { offset: 6 * minute });
    expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
    await denyReads(page, id);
    const other = await run.context.newPage();
    await other.goto(page.url());
    await locked(other);
    await denyReads(other, id);
    await other.close();
    await submit(page, master);
    await searchAndReveal(page);
  });

  browserTest('L07 popup access expires on the original deadline while closed', async ({ run }) => {
    const page = await unlock(run);
    const url = page.url();
    await vaultProbe(run, { offset: 4 * minute });
    await page.close();
    await vaultProbe(run, { offset: 6 * minute });
    const next = await run.context.newPage();
    await next.goto(url);
    await locked(next);
  });

  for (const logout of [false, true]) {
    browserTest('DV05 L08 popup access is revoked early by ' + (logout ? 'login loss' : 'manual lock'), async ({ run }) => {
      const page = await unlock(run, true);
      const { items } = await run.ask({ type: 'items' });
      const id = items.find(({ account }) => account === 'alice').id;
      await searchAndReveal(page);
      if (logout) {
        await vaultProbe(run, { logout: true });
        await page.clock.fastForward(11_000);
        await expect(page.getByRole('alert').first()).toContainText(/失效|登录/);
      } else {
        await button(page, '锁定').click();
      }
      await locked(page);
      if (!logout) {
        // The view hides immediately, before the background has finished revoking the session.
        await expect(button(page, '设置')).toBeEnabled();
        await expect.poll(async () => (await run.ask({ type: 'state' })).expiresAt).toBe(0);
      }
      await denyReads(page, id);
      await locked(await reopen(run));
    });
  }

  for (const mode of ['deadline', 'manual lock']) {
    browserTest('DV05 popup access discards a pending copy after ' + mode, async ({ run }) => {
      const page = await unlock(run);
      await searchAndReveal(page);
      const { expiresAt } = await run.ask({ type: 'state' });
      await page.evaluate(() => {
        window.copies = 0;
        Object.defineProperty(navigator, 'clipboard', { value: { async writeText() { window.copies++; } } });
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = async (request) => {
          const reply = await send(request);
          if (request.type === 'detail' && reply.value?.secret.password && !window.releaseCopy) {
            await new Promise((resolve) => { window.releaseCopy = resolve; });
          }
          return reply;
        };
      });
      await button(page, '复制').last().click();
      await page.waitForFunction(() => !!window.releaseCopy);
      if (mode === 'manual lock') {
        await button(page, '锁定').click();
        await locked(page);
        await submit(page, master);
        await expect(alice(page)).toBeVisible();
      }
      await page.evaluate(async (deadline) => {
        if (deadline) Date.now = () => deadline;
        window.releaseCopy();
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      }, mode === 'deadline' ? expiresAt : 0);
      if (mode === 'deadline') await locked(page);
      else await expect(alice(page)).toBeVisible();
      await expect(page.locator('.detail, .secret')).toHaveCount(0);
      expect(await page.evaluate(() => window.copies)).toBe(0);
    });
  }

  browserTest('DV05 popup access checks the deadline before the first input on resume', async ({ run }) => {
    const page = await unlock(run);
    await searchAndReveal(page);
    const { expiresAt } = await run.ask({ type: 'state' });
    const attempts = await page.evaluate((deadline) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      let reads = 0;
      chrome.runtime.sendMessage = (request) => {
        if (request.type === 'detail') reads++;
        return send(request);
      };
      Date.now = () => deadline;
      document.querySelector('.detail .secret').parentElement.querySelector('button:last-child').click();
      return reads;
    }, expiresAt);
    expect(attempts).toBe(0);
    await locked(page);
  });

  browserTest('DV05 popup access rejects a suspended toolbar fill across lock and after expiry', async ({ run }) => {
    await run.load({ style: 'native' });
    await run.unlock();
    const { toolbarTarget } = await run.ask({ type: 'state', captureTarget: true });
    const { items } = await run.ask({ type: 'items' });
    const itemId = items.find(({ account }) => account === 'alice').id;
    const fill = { type: 'toolbar-fill', itemId, target: toolbarTarget };
    await run.worker.evaluate(() => {
      const send = chrome.tabs.sendMessage.bind(chrome.tabs);
      chrome.tabs.sendMessage = async (...args) => {
        const result = await send(...args);
        if (args[1].type === 'form-target' && result && !self.releaseTarget) {
          await new Promise((resolve) => { self.releaseTarget = resolve; });
        }
        return result;
      };
    });
    const pending = run.ask(fill).catch((error) => error.message);
    await expect.poll(() => run.worker.evaluate(() => !!self.releaseTarget)).toBe(true);
    await run.ask({ type: 'lock' });
    await expect(run.ask(fill)).rejects.toThrow(/解锁|锁定|授权/);
    await run.unlock();
    await run.worker.evaluate(() => self.releaseTarget());
    expect(await pending).toMatch(/授权/);
    await expect(run.page.locator('#password')).toHaveValue('');
    await vaultProbe(run, { offset: 6 * minute });
    await expect(run.ask(fill)).rejects.toThrow(/解锁|锁定|授权/);
    await expect(run.page.locator('#password')).toHaveValue('');
    await run.unlock();
    await run.ask(fill);
    await expect(run.page.locator('#password')).toHaveValue(secretFixtures.alice);
  });

  for (const singleField of [false, true]) {
    browserTest('DV05 popup access revokes dispatched ' + (singleField ? 'single-field' : 'form') + ' fills', async ({ run }) => {
      await run.load({ style: 'native' });
      await run.unlock();
      const { toolbarTarget } = await run.ask({ type: 'state', captureTarget: true });
      const { items } = await run.ask({ type: 'items' });
      const itemId = items.find(({ account }) => account === 'alice').id;
      const password = run.page.locator('#password');
      async function request() {
        if (!singleField) return { type: 'toolbar-fill', itemId, target: toolbarTarget };
        await password.focus();
        const target = await run.ask({ type: 'toolbar-field', target: toolbarTarget, field: 'password' });
        const { secret, recordVersion } = await run.ask({ type: 'detail', itemId });
        return { type: 'toolbar-fill', itemId, target, manual: {
          field: 'password', formId: target.formId, sourceOrigin: new URL(secret.url).origin, recordVersion,
        } };
      }
      await run.worker.evaluate(() => {
        const send = chrome.tabs.sendMessage.bind(chrome.tabs);
        chrome.tabs.sendMessage = async (...args) => {
          if (args[1].type === 'form-fill' && !self.deliverFill) {
            await new Promise(resolve => { self.deliverFill = resolve; });
          }
          return send(...args);
        };
      });
      const pending = run.ask(await request()).catch(error => error.message);
      await expect.poll(() => run.worker.evaluate(() => !!self.deliverFill)).toBe(true);
      await run.ask({ type: 'lock' });
      await run.worker.evaluate(() => self.deliverFill());
      expect(await pending).toMatch(/填充|授权/);
      await expect(password).toHaveValue('');
      await expect(run.page.locator('#user')).toHaveValue('');
      await run.unlock();
      await run.ask(await request());
      await expect(password).toHaveValue(secretFixtures.alice);
    });
  }

  browserTest('DV05 popup access drops a delayed unlock before dispatch to the vault', async ({ run }) => {
    await run.worker.evaluate(() => {
      const contexts = chrome.runtime.getContexts.bind(chrome.runtime);
      const get = chrome.storage.local.get.bind(chrome.storage.local);
      let offscreenReady = false;
      chrome.runtime.getContexts = async (...args) => {
        const result = await contexts(...args);
        if (args[0].contextTypes?.includes('OFFSCREEN_DOCUMENT')) offscreenReady = true;
        return result;
      };
      chrome.storage.local.get = async (...args) => {
        const result = await get(...args);
        if (offscreenReady && args[0]?.binding === null && !self.releaseUnlock) {
          await new Promise(resolve => { self.releaseUnlock = resolve; });
        }
        return result;
      };
    });
    const pending = run.unlock().catch(error => error.message);
    await expect.poll(() => run.worker.evaluate(() => !!self.releaseUnlock)).toBe(true);
    await run.ask({ type: 'lock' });
    await run.worker.evaluate(() => self.releaseUnlock());
    expect(await pending).toMatch(/授权/);
    expect((await run.ask({ type: 'state' })).expiresAt).toBe(0);
    await run.unlock();
    expect((await run.ask({ type: 'items' })).locked).toBe(false);
  });
}

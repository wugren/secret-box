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

export function registerPopupCases(browserTest, { appOrigin, master, secretFixtures }) {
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

  async function crossDeadline(run) {
    const page = await unlock(run, true);
    const { expiresAt } = await run.ask({ type: 'state' });
    const before = await vaultProbe(run, { offset: 6 * minute });
    await page.clock.fastForward(6 * minute);
    await expect.poll(async () => (await vaultProbe(run))['check-connection']).toBeGreaterThan(before['check-connection']);
    expect((await run.ask({ type: 'state' })).expiresAt).toBe(expiresAt);
    expect(await page.evaluate(() => Date.now())).toBeGreaterThan(expiresAt);
    await expect(alice(page)).toBeVisible();
    return page;
  }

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

  browserTest('L06 popup access lasts past five minutes only for the open panel', async ({ run }) => {
    const page = await crossDeadline(run);
    const other = await run.context.newPage();
    await other.goto(page.url());
    await locked(other);
    await other.close();
    await searchAndReveal(page);
    await locked(await reopen(run));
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
    browserTest('L08 popup access is revoked after expiry by ' + (logout ? 'login loss' : 'manual lock'), async ({ run }) => {
      const page = await crossDeadline(run);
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
      await denyReads(page, id);
    });
  }
}

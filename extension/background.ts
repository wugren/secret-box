import type {
  Binding, ExtensionRequest, FillDecision, HintView, NavigationEvidence, PageCommand, PopupState, Result, SaveResult, SiteEpoch, SiteRequest, SubmissionConfirmation, Target, VaultCommand, VaultPolicy, VaultRequest, WritePermission,
} from './protocol';
import { loginPageTraceCodes, navigationAddress, navigationFingerprint, sameBinding, sameSiteEpoch, siteEpoch, within } from './protocol';
import { forgetExpiredLogin, forgetLogin, linkedDeclaredTransition, linkedTransition, loginExpiresAt, loginTabs, manualPendingInSource, onlyRemovedQuery,
  rememberLogin, resultLocation, trackedLogin, trackLogin } from './login-navigation';
import type { NavigationStart, TrackedLogin } from './login-navigation';
import { appOriginOf, sitePermission } from './origins';
import { observeScriptValues } from './script-values';
import { loginTraceUntil, readLoginTrace, recordLoginTrace, startLoginTrace, stopLoginTrace, tracedLoginTab } from './login-trace';
import { readDeclaredAuth } from './declared-auth';

type HintTarget = { target: Target; epoch: SiteEpoch; submissionId?: string; selectedItemId?: string; save: boolean; browser?: boolean };
type SiteTarget = Omit<Target, 'formId' | 'documentId'> & { documentId?: string };
type SiteAccess = SiteTarget & { epoch: SiteEpoch };
const trustedStorage = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
const documentGrants = new Map<string, { epoch: SiteEpoch; source: Omit<Target, 'formId'> }>();
type NavigationReport = { source: Omit<Target, 'formId'>; observationId: string; address: string; fingerprint: string;
  submissionId?: string; challenge?: boolean; nativeQuery?: boolean; observedAt: number };
const navigationReports = new Map<string, NavigationReport>();
const settledNavigationReports = new Map<string, TrackedLogin | null>();
const abortedDeclaredNavigations = new Set<string>();
const usernameSteps = new Map<number, {
  account: string; source: Omit<Target, 'formId'>; address: string; expiresAt: number; next?: string;
}>();

function settleNavigationReport(key: string, login: TrackedLogin | null) {
  settledNavigationReports.set(key, login);
  setTimeout(() => {
    if (settledNavigationReports.get(key) === login) settledNavigationReports.delete(key);
  }, 10_000);
}

function declaredNavigationKey(documentId: string, submissionId: string | undefined, fingerprint: string) {
  return `${documentId}:${submissionId ?? ''}:${fingerprint}`;
}

async function profile(): Promise<VaultPolicy> {
  await trustedStorage;
  return chrome.storage.local.get<VaultPolicy>({ binding: null, revision: 0 });
}

function secureOrigin(url: string | undefined): string | null {
  try {
    const parsed = new URL(url ?? '');
    return parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

const offscreenUrl = chrome.runtime.getURL('offscreen.html');
let opening: Promise<void> | undefined;
let authorizationRev = 0;
const activeFills = new Map<string, {
  target: Target; hintId: string; authorization: number; expiresAt: number;
}>();

async function ensureOffscreen() {
  if (opening) return opening;
  opening = within((async () => {
    if (!chrome.offscreen || !chrome.runtime.getContexts) throw new Error('当前浏览器版本不支持密钥会话');
    const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [offscreenUrl] });
    if (!existing.length) {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html', reasons: [chrome.offscreen.Reason.WORKERS],
        justification: '使用专用工作线程执行密钥派生，并在内存中维护受限的解锁会话。',
      });
    }
  })(), 5000, '建立密钥工作进程超时').finally(() => { opening = undefined; });
  return opening;
}

async function vault<T = unknown>(command: VaultCommand, binding: Binding | null, expectedSite?: SiteAccess): Promise<T> {
  await ensureOffscreen();
  const policy = await profile();
  if (!sameBinding(binding, policy.binding)) throw new Error('密匣绑定已变化，请重新操作');
  if (expectedSite && !sameSiteEpoch(expectedSite.epoch, (await siteAccess(policy, expectedSite))?.epoch ?? null)) {
    throw new Error('站点授权已变化，请重新操作');
  }
  const reply = await within(chrome.runtime.sendMessage({ channel: 'vault', policy, command } satisfies VaultRequest) as Promise<Result<T> | undefined>,
    95_000, '密钥操作超时，请重试');
  if (!reply) throw new Error('密钥工作进程不可用，请重试');
  if (reply.error !== undefined) throw new Error(reply.error);
  return reply.value;
}

async function hasOrigin(origin: string) {
  return await chrome.permissions.contains({ origins: [sitePermission(origin)] });
}

async function siteAccess(saved: VaultPolicy, target: SiteTarget) {
  const { tabId, origin, documentId, frameId = 0 } = target;
  const epoch = siteEpoch(saved, origin);
  if (!epoch || !saved.binding || !await hasOrigin(saved.binding.appOrigin)) return null;
  const document = await snapshotDocument(tabId, origin, frameId).catch(() => undefined);
  if (document && frameId) {
    const seen = new Set<number>([frameId]);
    let frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null);
    if (!frame || frame.documentLifecycle !== 'active' || frame.documentId !== document.documentId) return null;
    document.parentFrameId = frame.parentFrameId;
    while (frame && frame.parentFrameId >= 0) {
      const parentId: number = frame.parentFrameId;
      if (seen.has(parentId)) return null;
      seen.add(parentId);
      const parent = await chrome.webNavigation.getFrame({ tabId, frameId: parentId }).catch(() => null);
      const parentOrigin = secureOrigin(parent?.url);
      if (!parent || parent.documentLifecycle !== 'active' || parent.documentId !== frame.parentDocumentId ||
          !parentOrigin || !siteEpoch(saved, parentOrigin) || !await hasOrigin(parentOrigin)) return null;
      if (parentId === 0) {
        if ((target.topOrigin && target.topOrigin !== parentOrigin) ||
            (target.topDocumentId && target.topDocumentId !== parent.documentId) ||
            (await snapshotDocument(tabId, parentOrigin).catch(() => undefined))?.documentId !== parent.documentId) return null;
        document.topOrigin = parentOrigin;
        document.topDocumentId = parent.documentId;
      }
      frame = parent;
    }
    if (!document.topDocumentId) return null;
  }
  return document && (!documentId || document.documentId === documentId) ? { epoch, document } : null;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

Object.assign(globalThis, {
  secretBoxLoginTrace: Object.freeze({
    start: async () => {
      const browserWindow = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      const [tab] = await chrome.tabs.query({ active: true, windowId: browserWindow.id });
      return startLoginTrace(tab);
    },
    read: readLoginTrace,
    stop: () => stopLoginTrace(),
  }),
});

async function notify<T>(target: Target, message: PageCommand): Promise<T> {
  return await chrome.tabs.sendMessage(target.tabId, message, { documentId: target.documentId }) as T;
}

async function traceHint(hintId: string, code: 'popup-rendered' | 'popup-view-failed') {
  const tabId = tracedLoginTab();
  if (tabId !== undefined && typeof hintId === 'string' && hintId && (await trackedLogin(tabId))?.hintId === hintId) {
    recordLoginTrace(tabId, code);
  }
}

async function verifyTarget(target: Target, form = true, hintId?: string) {
  const current = await chrome.tabs.get(target.tabId);
  if (!current.active || secureOrigin(current.url) !== (target.topOrigin ?? target.origin) ||
      !await notify<boolean>(target, { type: 'form-check', formId: form ? target.formId : '', hintId })) {
    throw new Error('原登录页面或表单已变化，请重新操作');
  }
}

async function verifyBinding(expected: Binding | null): Promise<VaultPolicy> {
  const current = await profile();
  if (!expected || !sameBinding(expected, current.binding) || !await hasOrigin(expected.appOrigin)) {
    throw new Error('密匣绑定已变化或浏览器限制了对网页 App 的访问');
  }
  return current;
}

async function verifySite(saved: VaultPolicy, target: SiteTarget, epoch: SiteEpoch) {
  if (!sameSiteEpoch(epoch, (await siteAccess(saved, target))?.epoch ?? null)) {
    throw new Error('站点授权已变化，请重新操作');
  }
}

async function injectCurrent(tabId: number) {
  const [result] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content.js'] });
  if (!result?.documentId) throw new Error('无法定位当前登录页面');
  return result.documentId;
}

async function snapshotDocument(tabId: number, origin: string, frameId = 0): Promise<Omit<Target, 'formId'> | undefined> {
  const [document] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] }, injectImmediately: true, func: () => location.origin,
  });
  if (document?.documentId && document.result === origin) return { tabId, documentId: document.documentId, origin, frameId };
  return undefined;
}

async function validSubmitter(saved: VaultPolicy, login: TrackedLogin) {
  return !!saved.binding && sameSiteEpoch(login.epoch, siteEpoch(saved, login.source.origin)) &&
    await chrome.permissions.contains({ permissions: ['webNavigation'] }) &&
    await hasOrigin(saved.binding.appOrigin) && await hasOrigin(login.source.origin) &&
    (!login.source.frameId || !!login.source.topOrigin &&
      (await snapshotDocument(login.source.tabId, login.source.topOrigin).catch(() => undefined))?.documentId === login.source.topDocumentId);
}

function documentTarget(sender: chrome.runtime.MessageSender, submitted = false): Omit<Target, 'formId'> | null {
  const origin = secureOrigin(sender.url);
  if (sender.tab?.id === undefined || sender.frameId === undefined || !sender.documentId ||
      (sender.documentLifecycle !== undefined && sender.documentLifecycle !== 'active' &&
        !(submitted && sender.documentLifecycle === 'pending_deletion')) || !origin) return null;
  return { tabId: sender.tab.id, documentId: sender.documentId, origin, frameId: sender.frameId };
}

async function restoreToolbar(tabId: number, hintId?: string) {
  const popup = await chrome.action.getPopup({ tabId });
  if (hintId ? popup === chrome.runtime.getURL(`hint.html#${hintId}`) : popup.startsWith(chrome.runtime.getURL('hint.html#'))) {
    await chrome.action.setPopup({ tabId, popup: 'popup.html' });
  }
}

async function discardLogin(login: TrackedLogin, saved?: VaultPolicy) {
  const { tabId } = login.source;
  if (!await forgetLogin(tabId, login)) return;
  if (Date.now() >= loginExpiresAt(login)) recordLoginTrace(tabId, 'candidate-expired');
  await restoreToolbar(tabId, login.hintId).catch(() => undefined);
  const { binding } = saved ?? await profile();
  if (binding) await vault({ type: 'pending-dismiss', tabId, submissionId: login.id }, binding);
}

async function checkBrowserResult(saved: VaultPolicy, login: TrackedLogin, active = true) {
  const result = login.result;
  if (!result || (login.declaredPhase && (!login.completed || login.attempt)) || !await validSubmitter(saved, login)) {
    throw new Error('待保存登录已失效');
  }
  const tab = await chrome.tabs.get(result.tabId);
  if ((active && !tab.active) || !await siteAccess(saved, result) ||
      (login.declaredPhase && !onlyRemovedQuery(login.destinationLocation, await resultLocation(tab.url ?? ''))) ||
      (await notify<NavigationEvidence>({ ...result, formId: '' },
        { type: 'navigation-result', frameExit: login.frameExit, signature: login.signature,
          requireAuthentication: login.requireAuthentication,
          providerAuthenticated: login.declaredPhase === 'authorized' }))?.state !== 'success' ||
      await trackedLogin(result.tabId) !== login || login.result !== result ||
      (login.declaredPhase && (!login.completed || login.attempt))) {
    throw new Error('待保存登录页面已变化');
  }
  return tab;
}

async function presentBrowserHint(saved: VaultPolicy, login: TrackedLogin) {
  const result = login.result;
  if (!login.hintId || login.presented || !result) return;
  const tab = await checkBrowserResult(saved, login, false);
  if (!tab.active || login.presented) {
    if (!tab.active) recordLoginTrace(login.source.tabId, 'popup-tab-inactive');
    return;
  }
  const sourceWindow = await chrome.windows.get(tab.windowId);
  if (!sourceWindow.focused || login.presented || login.result !== result) {
    if (!sourceWindow.focused) recordLoginTrace(login.source.tabId, 'popup-window-inactive');
    return;
  }
  login.presented = true;
  const popup = `hint.html#${login.hintId}`;
  try {
    await rememberLogin(login);
    await checkBrowserResult(await profile(), login);
    if (login.result !== result) throw new Error('待保存登录页面已变化');
    try {
      await chrome.action.setPopup({ tabId: login.source.tabId, popup });
      if (login.result !== result) throw new Error('待保存登录页面已变化');
      if (typeof chrome.action.openPopup === 'function') {
        await chrome.action.openPopup({ windowId: tab.windowId });
        if (login.result !== result) throw new Error('待保存登录页面已变化');
        recordLoginTrace(login.source.tabId, 'popup-opened');
        return;
      }
    } catch {
      recordLoginTrace(login.source.tabId, 'popup-toolbar-unavailable');
      await checkBrowserResult(await profile(), login);
    }
    if (login.result !== result) throw new Error('待保存登录页面已变化');
    await chrome.windows.create({ url: chrome.runtime.getURL(popup), type: 'popup', width: 385, height: 410, focused: true });
    if (login.result !== result) throw new Error('待保存登录页面已变化');
    recordLoginTrace(login.source.tabId, 'popup-window-opened');
  } catch (error) {
    recordLoginTrace(login.source.tabId, 'popup-open-failed');
    login.presented = false;
    await rememberLogin(login);
    await restoreToolbar(login.source.tabId, login.hintId).catch(() => undefined);
    if (login.declaredReturned && login.result && login.result !== result) {
      void profile().then((current) => presentBrowserHint(current, login)).catch(() => undefined);
    }
    throw error;
  }
}

async function confirmLogin(saved: VaultPolicy, login: TrackedLogin, result: Omit<Target, 'formId'>) {
  if (!login.staged || await trackedLogin(result.tabId) !== login || login.result) return;
  if ((login.destination && login.destination.documentId !== result.documentId) ||
      (login.declaredPhase && (!login.completed || login.attempt))) return;
  login.result = result;
  await rememberLogin(login);
  try {
    await checkBrowserResult(saved, login, false);
    if (login.result !== result) return;
    if (!login.hintId) {
      const confirmation = await vault<SubmissionConfirmation>({ type: 'submission-confirm', target: login.source, epoch: login.epoch,
        submissionId: login.id }, saved.binding);
      if (await trackedLogin(result.tabId) !== login || login.result !== result) return;
      if (confirmation.kind !== 'hint') {
        recordLoginTrace(result.tabId, confirmation.kind === 'duplicate' ? 'credentials-duplicate' : 'confirmation-unavailable');
        return await discardLogin(login, saved);
      }
      login.hintId = confirmation.id;
      recordLoginTrace(result.tabId, 'save-hint-created');
      await rememberLogin(login);
    }
    await presentBrowserHint(saved, login);
  } catch (error) {
    recordLoginTrace(result.tabId, 'confirmation-failed');
    if (!login.hintId && login.result === result) {
      login.result = undefined;
      await rememberLogin(login);
    }
    throw error;
  }
}

async function inspectNavigation(login: TrackedLogin) {
  const destination = login.destination;
  if (!destination || !login.staged || !login.completed) return;
  if (login.result) return;
  const saved = await profile();
  if (!await validSubmitter(saved, login) || !await siteAccess(saved, destination)) {
    recordLoginTrace(destination.tabId, 'result-site-unavailable');
    return;
  }
  const outcome = await notify<NavigationEvidence>({ ...destination, formId: '' },
    { type: 'navigation-result', signature: login.signature, requireAuthentication: login.requireAuthentication,
      providerAuthenticated: login.declaredPhase === 'authorized', observeUntil: loginExpiresAt(login) }).catch((error: unknown) => {
    recordLoginTrace(destination.tabId, 'result-document-unreachable');
    throw error;
  });
  if (await trackedLogin(destination.tabId) !== login || login.destination !== destination || !login.completed) return;
  if (outcome?.state === 'failure') {
    recordLoginTrace(destination.tabId, 'result-failed');
    await discardLogin(login, saved);
  } else if (outcome?.state === 'success' && login.declaredPhase !== 'service') {
    recordLoginTrace(destination.tabId, 'result-confirmed');
    await confirmLogin(saved, login, destination);
  } else {
    recordLoginTrace(destination.tabId, outcome ? 'result-waiting' : 'result-response-missing');
  }
}

async function inspectFrameExit(saved: VaultPolicy, login: TrackedLogin, parent: Omit<Target, 'formId'>) {
  if (login.input || !login.staged || login.destination || login.result ||
      login.source.parentFrameId !== 0 || login.parentAuthenticatedBefore !== false || !login.parentFrames ||
      login.source.topDocumentId !== parent.documentId || parent.frameId !== 0) return;
  const frames = await chrome.webNavigation.getAllFrames({ tabId: parent.tabId }).catch(() => null);
  if (!frames || frames.some((frame) => frame.frameId === login.source.frameId ||
      (frame.parentFrameId === 0 && !login.parentFrames!.includes(frame.frameId))) ||
      await trackedLogin(parent.tabId) !== login) return;
  const outcome = await notify<NavigationEvidence>({ ...parent, formId: '' },
    { type: 'navigation-result', frameExit: true }).catch(() => null);
  if (outcome?.state !== 'success' || await trackedLogin(parent.tabId) !== login) return;
  login.frameExit = true;
  await confirmLogin(saved, login, parent);
}

function uiPath(sender: chrome.runtime.MessageSender) {
  const url = sender.url?.split(/[?#]/u, 1)[0];
  if (url === chrome.runtime.getURL('popup.html')) return 'popup';
  if (url === chrome.runtime.getURL('hint.html')) return 'hint';
  return null;
}

async function resolveHint(saved: VaultPolicy, hintId: string, sender?: chrome.runtime.MessageSender): Promise<HintTarget> {
  const hint = await vault<HintTarget>({ type: 'hint-target', hintId }, saved.binding);
  if (hint.browser) {
    const login = await trackedLogin(hint.target.tabId);
    if (!login || login.id !== hint.submissionId || login.hintId !== hintId || (sender &&
        (sender.url !== `${chrome.runtime.getURL('hint.html')}#${hintId}` || (sender.frameId ?? 0) !== 0 ||
          (sender.documentLifecycle !== undefined && sender.documentLifecycle !== 'active') ||
          (sender.tab && sender.tab.url !== sender.url)))) throw new Error('提示已失效');
    await checkBrowserResult(saved, login);
    return hint;
  }
  if (hint.save && !await manualSaveAvailable(hint.target, hint.submissionId)) throw new Error('提示已失效');
  if (sender && (sender.url !== `${chrome.runtime.getURL('hint.html')}#${hintId}` ||
      sender.frameId === undefined || sender.frameId === 0 || !sender.documentId ||
      (sender.documentLifecycle !== undefined && sender.documentLifecycle !== 'active') ||
      sender.tab?.id !== hint.target.tabId || secureOrigin(sender.tab.url) !== (hint.target.topOrigin ?? hint.target.origin))) {
    throw new Error('提示已失效');
  }
  if (sender) {
    const view = await chrome.webNavigation.getFrame({ tabId: hint.target.tabId, frameId: sender.frameId!,
      documentId: sender.documentId }).catch(() => null);
    if (view?.parentDocumentId && view.parentDocumentId !== hint.target.documentId) throw new Error('提示已失效');
  }
  await verifySite(saved, hint.target, hint.epoch);
  await verifyTarget(hint.target, !hint.save, hint.save ? undefined : hintId);
  return hint;
}

async function fill(saved: VaultPolicy, target: Target, itemId: string, epoch: SiteEpoch, hintId?: string, resume = false) {
  const expected = authorizationRev;
  await verifyTarget(target, true, hintId);
  await verifyBinding(saved.binding);
  const decision = await vault<FillDecision>({ type: 'fill', target, itemId, hintId, resume }, saved.binding, { ...target, epoch });
  await verifyTarget(target, true, hintId);
  const current = await verifyBinding(saved.binding);
  await verifySite(current, target, epoch);
  if (expected !== authorizationRev) throw new Error('密匣授权状态已变化，请重新填充');
  if (decision.kind === 'locked') return false;
  const { credentials, expiresAt } = decision;
  if (Date.now() >= expiresAt) throw new Error('密匣授权状态已变化，请重新填充');
  const grantId = hintId ? crypto.randomUUID() : undefined;
  if (grantId && hintId) activeFills.set(grantId, { target, hintId, authorization: expected, expiresAt });
  try {
    if (!await notify<boolean>(target, { type: 'form-fill', formId: target.formId, itemId, hintId, grantId, credentials, expiresAt })) {
      throw new Error('登录字段或填充授权已变化，请重新选择账号');
    }
  } finally {
    if (grantId) activeFills.delete(grantId);
  }
  return true;
}

async function openUnlock(target: Target, hintId: string, fillId?: string, browser?: boolean) {
  const url = new URL(chrome.runtime.getURL('popup.html'));
  url.searchParams.set('unlock', hintId);
  if (fillId) url.searchParams.set('fill', fillId);
  const tab = await chrome.tabs.get(target.tabId);
  const source = await chrome.windows.get(tab.windowId);
  const width = 440;
  const height = 500;
  const left = source.left !== undefined && source.width !== undefined
    ? Math.round(source.left + (source.width - width) / 2) : undefined;
  const top = source.top !== undefined && source.height !== undefined
    ? Math.round(source.top + (source.height - height) / 2) : undefined;
  if (!browser && !await notify<boolean>(target, { type: 'hint-hold', hintId })) throw new Error('原提示已关闭，请重新操作');
  try {
    await chrome.windows.create({ url: url.href, type: 'popup', width, height, left, top, focused: true });
  } catch (error) {
    if (!browser) await notify(target, { type: 'hint-refresh', hintId }).catch(() => undefined);
    throw error;
  }
}

async function monitorDocument(saved: VaultPolicy, sender: chrome.runtime.MessageSender) {
  const { tab, documentId, documentLifecycle, frameId } = sender;
  const origin = secureOrigin(sender.url);
  let epoch: SiteEpoch | null = null;
  if (tab?.id === undefined || !documentId || !origin || frameId === undefined ||
      (documentLifecycle !== undefined && documentLifecycle !== 'active')) return { epoch, revision: saved.revision };

  const access = await siteAccess(saved, { tabId: tab.id, origin, documentId, frameId });
  epoch = access?.epoch ?? null;
  const current = await profile();
  if (current.revision !== saved.revision) return { epoch: null, revision: saved.revision };
  if (access) {
    const grant = { epoch: access.epoch, source: access.document };
    documentGrants.set(documentId, grant);
    setTimeout(() => {
      if (documentGrants.get(documentId) === grant) documentGrants.delete(documentId);
    }, 120_000);
  } else documentGrants.delete(documentId);
  void chrome.scripting.executeScript({
    target: { tabId: tab.id, documentIds: [documentId] },
    world: 'MAIN', injectImmediately: true, func: observeScriptValues, args: [epoch !== null, saved.revision],
  }).catch(() => undefined);
  return { epoch, revision: saved.revision };
}

async function handleSite(message: SiteRequest, saved: VaultPolicy, sender: chrome.runtime.MessageSender, submitted?: TrackedLogin) {
  if (message.type === 'site-status') {
    const status = await monitorDocument(saved, sender);
    const traceUntil = loginTraceUntil(sender.tab?.id);
    if (!traceUntil) return status;
    recordLoginTrace(sender.tab?.id, status.epoch ? 'page-monitor-ready' : 'page-monitor-unavailable');
    return { ...status, traceUntil };
  }
  const target = documentTarget(sender, message.type === 'site-submit');
  if (!target) return null;
  if (message.type === 'site-submit' || message.type === 'site-input') {
    if (!submitted || !await validSubmitter(saved, submitted) ||
        (submitted.input && !await siteAccess(saved, submitted.source))) {
      if (!submitted?.input) recordLoginTrace(target.tabId, 'submission-site-rejected');
      if (submitted) await discardLogin(submitted, saved);
      return false;
    }
    const staged = await vault<boolean>({ type: 'submission-stage', target: submitted.source, epoch: submitted.epoch,
      submission: { id: message.id, submittedAt: message.submittedAt, credentials: message.credentials,
        actions: submitted.actions, input: submitted.input, currentPassword: message.currentPassword } }, saved.binding).catch((error: unknown) => {
      if (!submitted.input) recordLoginTrace(target.tabId, 'submission-storage-failed');
      throw error;
    });
    if (!staged || await trackedLogin(target.tabId) !== submitted) {
      if (!submitted.input) recordLoginTrace(target.tabId, staged ? 'submission-superseded' : 'submission-storage-rejected');
      if (staged) await vault({ type: 'pending-dismiss', tabId: target.tabId, submissionId: submitted.id }, saved.binding);
      else await discardLogin(submitted, saved);
      return false;
    }
    submitted.staged = true;
    if (!submitted.input) recordLoginTrace(target.tabId, 'submission-staged');
    await rememberLogin(submitted);
    if (submitted.completed) void inspectNavigation(submitted).catch(() => undefined);
    if (submitted.source.topDocumentId && submitted.source.topOrigin) {
      void inspectFrameExit(saved, submitted, { tabId: target.tabId, frameId: 0,
        documentId: submitted.source.topDocumentId, origin: submitted.source.topOrigin }).catch(() => undefined);
    }
    return true;
  }
  const login = await trackedLogin(target.tabId);
  const access = await siteAccess(saved, target);
  const epoch = access?.epoch ?? null;
  if (!epoch || !sameSiteEpoch(epoch, message.epoch)) return null;
  const authorized = { ...access!.document, epoch };
  switch (message.type) {
    case 'site-frame-exit': {
      if (login) await inspectFrameExit(saved, login, authorized);
      return null;
    }
    case 'site-username-read': {
      const step = usernameSteps.get(target.tabId);
      if (step?.next !== target.documentId || step.source.origin !== target.origin || Date.now() >= step.expiresAt) return null;
      usernameSteps.delete(target.tabId);
      return step.account;
    }
    case 'site-pending': {
      if (!message.manual) {
        if (login && login.id === message.submissionId && login.source.documentId === target.documentId &&
            message.outcome === 'authenticated') await confirmLogin(saved, login, authorized);
        return null;
      }
      if (!manualPendingInSource(login) || login.source.documentId !== target.documentId) return null;
      return vault({ type: 'hint-pending', target: authorized, epoch, manual: true, outcome: message.outcome }, saved.binding, authorized);
    }
    case 'site-focus': {
      const formTarget = { ...authorized, formId: message.formId };
      await verifyTarget(formTarget);
      return vault({ type: 'hint-create', target: formTarget, epoch, focusId: message.focusId }, saved.binding, authorized);
    }
    case 'site-fill-check': {
      const grant = activeFills.get(message.grantId);
      if (!grant || grant.authorization !== authorizationRev || grant.expiresAt <= Date.now() ||
          grant.target.tabId !== target.tabId || grant.target.documentId !== target.documentId ||
          grant.target.origin !== target.origin) return false;
      await verifyTarget(grant.target, true, grant.hintId);
      const state = await vault<{ expiresAt: number }>({ type: 'check-connection' }, saved.binding, authorized);
      return state.expiresAt === grant.expiresAt && grant.expiresAt > Date.now() &&
        grant.authorization === authorizationRev && activeFills.get(message.grantId) === grant;
    }
    case 'site-close': return vault({ type: 'site-close', target, hintId: message.hintId }, saved.binding, authorized);
    default: return null;
  }
}

async function handleHint(message: Extract<ExtensionRequest, { type: `hint-${string}` }>, saved: VaultPolicy, sender: chrome.runtime.MessageSender) {
  const { hintId } = message;
  const { target, epoch, save, submissionId, browser } = await resolveHint(saved, hintId, sender);
  switch (message.type) {
    case 'hint-view': {
      const view = await vault<HintView>({ type: 'hint-view', hintId }, saved.binding);
      await resolveHint(await profile(), hintId, sender);
      if (!browser || !loginTraceUntil(target.tabId)) return view;
      if (view.kind === 'save' && view.action === 'none') recordLoginTrace(target.tabId, 'credentials-duplicate');
      return { ...view, tracePresentation: true };
    }
    case 'hint-edit': {
      if (!save) throw new Error('当前没有待保存的登录信息');
      const view = await vault(message, saved.binding);
      await resolveHint(await profile(), hintId, sender);
      return view;
    }
    case 'hint-unlock':
      if (!save) throw new Error('请先选择账号');
      return openUnlock(target, hintId, undefined, browser);
    case 'hint-fill':
      if (save) throw new Error('当前提示用于保存');
      if (!await fill(saved, target, message.itemId, epoch, hintId)) {
        const current = await resolveHint(await verifyBinding(saved.binding), hintId, sender);
        if (current.selectedItemId !== message.itemId) throw new Error('账号选择已变化，请重新操作');
        return openUnlock(target, hintId, message.itemId);
      }
      await notify(target, { type: 'hint-close', hintId }).catch(() => undefined);
      return vault({ type: 'hint-dismiss', hintId }, saved.binding);
    case 'hint-save': {
      if (!save) throw new Error('当前没有待保存的登录信息');
      const result = await vault<SaveResult>({ type: 'hint-save', hintId, mode: message.mode, itemId: message.itemId }, saved.binding);
      if (result.state === 'saved' && submissionId) {
        if (browser) {
          const login = await trackedLogin(target.tabId);
          if (login?.hintId === hintId && login.id === submissionId) await discardLogin(login, saved).catch(() => undefined);
        } else await notify(target, { type: 'mark-saved', submissionId, hintId }).catch(() => undefined);
      }
      return result;
    }
    case 'hint-dismiss': {
      await vault({ type: 'hint-dismiss', hintId }, saved.binding);
      const login = save ? await trackedLogin(target.tabId) : undefined;
      if (login && login.id === submissionId) await discardLogin(login, saved);
      return null;
    }
  }
}

async function monitorTabs() {
  for (const { id, url } of await chrome.tabs.query({})) {
    if (id !== undefined && (!url || secureOrigin(url))) {
      void chrome.tabs.sendMessage(id, { type: 'site-monitor' } satisfies PageCommand).catch(() => undefined);
    }
  }
}

async function reattachOpenTabs() {
  for (const { id } of await chrome.tabs.query({ url: 'https://*/*', discarded: false })) {
    if (id !== undefined) void injectCurrent(id).catch(() => undefined);
  }
}

async function storePolicy(saved: VaultPolicy, binding: Binding | null) {
  authorizationRev++;
  usernameSteps.clear();
  documentGrants.clear();
  await chrome.storage.local.set({ revision: saved.revision + 1, binding } satisfies VaultPolicy);
  for (const tabId of await loginTabs()) {
    const login = await trackedLogin(tabId);
    if (login && login.epoch.revision <= saved.revision) await forgetLogin(tabId, login);
    await restoreToolbar(tabId, login?.hintId).catch(() => undefined);
  }
  void vault({ type: 'policy-sync' }, binding).catch(() => undefined);
  void monitorTabs().catch(() => undefined);
}

async function unregisterLegacyScripts() {
  const scripts = await chrome.scripting.getRegisteredContentScripts();
  const ids = scripts.map(({ id }) => id).filter((id) => /^site-[a-f0-9]{64}$/u.test(id));
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
}

async function handle(message: ExtensionRequest, sender: chrome.runtime.MessageSender): Promise<unknown> {
  let submitted: TrackedLogin | undefined;
  if (message.type === 'login-hint-rendered') {
    if (uiPath(sender) === 'hint') await traceHint(message.hintId, 'popup-rendered');
    return null;
  }
  if (message.type === 'site-login-trace') {
    if (documentTarget(sender, true) && loginPageTraceCodes.includes(message.code)) recordLoginTrace(sender.tab?.id, message.code);
    return null;
  }
  if (message.type === 'site-script-navigation' || message.type === 'site-script-navigation-aborted') {
    const observedAt = Date.now();
    const source = documentTarget(sender, true);
    const observationId = message.observationId;
    if (!source || typeof observationId !== 'string' || observationId.length !== 36) return false;
    const key = `${source.documentId}:${observationId}`;
    if (message.type === 'site-script-navigation-aborted') {
      recordLoginTrace(source.tabId, 'navigation-observation-aborted');
      const paired = settledNavigationReports.get(key);
      if (paired !== null) settleNavigationReport(key, null);
      const report = navigationReports.get(source.documentId);
      if (report?.observationId === observationId) navigationReports.delete(source.documentId);
      const { fingerprint, submissionId } = message;
      let abortedKey: string | undefined;
      if (source.frameId === 0 && typeof fingerprint === 'string' && /^[a-zA-Z0-9+/]{43}=$/u.test(fingerprint) &&
          (submissionId === undefined || (typeof submissionId === 'string' && submissionId.length === 36))) {
        abortedKey = declaredNavigationKey(source.documentId, submissionId, fingerprint);
        if (!abortedDeclaredNavigations.has(abortedKey)) {
          const key = abortedKey;
          abortedDeclaredNavigations.add(key);
          setTimeout(() => abortedDeclaredNavigations.delete(key), 10_000);
        }
      }
      if (paired) await discardLogin(paired);
      else if (abortedKey) {
        const login = await trackedLogin(source.tabId);
        if (login?.declaredNavigationKeys?.includes(abortedKey)) await discardLogin(login);
      }
      return true;
    }
    if (typeof message.address !== 'string' || message.address.length > 4096 ||
        typeof message.fingerprint !== 'string' || !/^[a-zA-Z0-9+/]{43}=$/u.test(message.fingerprint) ||
        (message.challenge !== undefined && (message.challenge !== true || message.submissionId !== undefined)) ||
        (message.nativeQuery !== undefined && (message.nativeQuery !== true || !message.challenge)) ||
        navigationAddress(message.address) !== message.address) return false;
    if (message.submissionId === undefined) {
      const login = await trackedLogin(source.tabId);
      if (!login || login.result || source.frameId !== login.source.frameId) return false;
    } else if (typeof message.submissionId !== 'string' || message.submissionId.length !== 36) {
      return false;
    }
    if (settledNavigationReports.has(key) || Date.now() - observedAt >= 10_000) return false;
    const report: NavigationReport = { source, observationId, address: message.address,
      fingerprint: message.fingerprint, submissionId: message.submissionId,
      challenge: message.challenge, nativeQuery: message.nativeQuery, observedAt };
    if ((navigationReports.get(source.documentId)?.observedAt ?? 0) > observedAt) return false;
    navigationReports.set(source.documentId, report);
    recordLoginTrace(source.tabId, 'navigation-observed');
    setTimeout(() => {
      if (navigationReports.get(source.documentId) === report) navigationReports.delete(source.documentId);
    }, 10_000);
    return true;
  }
  if (message.type === 'site-result-changed' || message.type === 'site-result-interrupted') {
    const source = documentTarget(sender, message.type === 'site-result-interrupted');
    const login = source && await trackedLogin(source.tabId);
    if (!source || !login || (login.destination?.documentId !== source.documentId &&
        (message.type !== 'site-result-interrupted' || login.declaredReturnFromDocumentId !== source.documentId))) return false;
    if (message.type === 'site-result-interrupted') {
      recordLoginTrace(login.source.tabId, 'result-interrupted');
      await discardLogin(login);
    }
    else await inspectNavigation(login);
    return null;
  }
  if (message.type === 'site-username') {
    const source = documentTarget(sender, true);
    const grant = source && documentGrants.get(source.documentId);
    const account = typeof message.account === 'string' ? message.account.trim() : '';
    const address = message.action && navigationAddress(message.action);
    if (!grant || !source || grant.source.tabId !== source.tabId || grant.source.origin !== source.origin ||
        !sameSiteEpoch(grant.epoch, message.epoch) || !account || account.length > 4096 ||
        !address || secureOrigin(address) !== source.origin) return false;
    const step = { account, source: grant.source, address, expiresAt: Date.now() + 90_000 };
    usernameSteps.set(source.tabId, step);
    setTimeout(() => {
      if (usernameSteps.get(source.tabId) === step) usernameSteps.delete(source.tabId);
    }, 90_000);
    return true;
  }
  if (message.type === 'site-failed') {
    const source = documentTarget(sender, true);
    const login = source && await trackedLogin(source.tabId);
    if (login && login.id === message.submissionId && login.source.documentId === source.documentId &&
        login.source.origin === source.origin && login.source.formId === message.formId &&
        sameSiteEpoch(login.epoch, message.epoch)) {
      recordLoginTrace(login.source.tabId, 'submission-discarded');
      await discardLogin(login);
    }
    return null;
  }
  if (message.type === 'site-submit' || message.type === 'site-input') {
    if (message.type === 'site-submit') recordLoginTrace(sender.tab?.id, 'login-submitted');
    let source = documentTarget(sender, message.type === 'site-submit');
    if (!source || typeof message.id !== 'string' || !Number.isFinite(message.submittedAt) ||
        message.submittedAt > Date.now() + 1000) {
      if (message.type === 'site-submit') recordLoginTrace(sender.tab?.id, 'submission-document-rejected');
      return false;
    }
    if (source.frameId) {
      const grant = message.type === 'site-submit' ? documentGrants.get(source.documentId) : undefined;
      const access = grant?.source.origin === source.origin && grant.source.tabId === source.tabId
        ? { document: grant.source, epoch: grant.epoch }
        : await siteAccess(await profile(), source);
      if (!access || !sameSiteEpoch(access.epoch, message.epoch)) {
        if (message.type === 'site-submit') recordLoginTrace(source.tabId, 'submission-frame-rejected');
        return false;
      }
      source = access.document;
    }
    const actions = Array.isArray(message.actions) ? message.actions.slice(0, 5).filter((address) =>
      typeof address === 'string' && navigationAddress(address) === address) : [];
    submitted = { source: { ...source, formId: message.formId }, epoch: message.epoch, id: message.id,
      submittedAt: message.submittedAt, actions, staged: false, input: message.type === 'site-input',
      signature: message.signature, navigationOnly: message.type === 'site-input' && message.navigationOnly === true };
    if (!submitted.input && source.frameId === 0 && message.currentPassword === undefined) {
      submitted.declaredAuth = readDeclaredAuth(sender.url);
    }
    if (!await trackLogin(submitted)) {
      if (!submitted.input) recordLoginTrace(source.tabId, 'submission-tracking-rejected');
      return false;
    }
    expireLogin(submitted);
    if (source.parentFrameId === 0 && source.topDocumentId && source.topOrigin && !submitted.input) {
      const parent = await notify<NavigationEvidence>({
        tabId: source.tabId, documentId: source.topDocumentId, origin: source.topOrigin, formId: '',
      }, { type: 'navigation-result', frameExit: true }).catch(() => undefined);
      if (parent) submitted.parentAuthenticatedBefore = parent.state === 'success';
      const frames = await chrome.webNavigation.getAllFrames({ tabId: source.tabId }).catch(() => null);
      if (frames?.some((frame) => frame.documentId === source.documentId)) {
        submitted.parentFrames = frames.filter((frame) => frame.parentFrameId === 0).map((frame) => frame.frameId);
      }
    }
  }
  const saved = await profile();
  const { binding } = saved;
  if (message.type === 'site-status' || message.type === 'site-focus' || message.type === 'site-fill-check' ||
      message.type === 'site-submit' || message.type === 'site-input' || message.type === 'site-pending' ||
      message.type === 'site-username-read' || message.type === 'site-frame-exit' ||
      message.type === 'site-close') return handleSite(message, saved, sender, submitted);
  if (message.type === 'hint-view' || message.type === 'hint-unlock' || message.type === 'hint-fill' ||
      message.type === 'hint-save' || message.type === 'hint-edit' || message.type === 'hint-dismiss') {
    if (uiPath(sender) !== 'hint') throw new Error('无权处理站点提示');
    return handleHint(message, saved, sender).catch((error: unknown) => {
      if (message.type === 'hint-view') void traceHint(message.hintId, 'popup-view-failed').catch(() => undefined);
      throw error;
    });
  }
  if (uiPath(sender) !== 'popup') throw new Error('请从扩展弹窗操作');
  if (sender.frameId && sender.frameId !== 0) throw new Error('请从扩展弹窗操作');

  switch (message.type) {
    case 'state': {
      let toolbarTarget: PopupState['toolbarTarget'];
      const tab = binding ? await activeTab() : undefined;
      if (message.captureTarget && tab) {
        const origin = secureOrigin(tab?.url);
        if (tab?.id !== undefined && origin) {
          toolbarTarget = (await siteAccess(saved, { tabId: tab.id, origin }))?.document;
        }
      }
      const state = binding && await hasOrigin(binding.appOrigin)
        ? await vault<{ expiresAt: number; pendingTab?: { tabId: number; origin: string } }>({ type: 'state', tabId: tab?.id }, binding)
          .catch(() => ({ expiresAt: 0, pendingTab: undefined }))
        : { expiresAt: 0, pendingTab: undefined };
      const tracked = state.pendingTab && await trackedLogin(state.pendingTab.tabId);
      const pendingSite = state.pendingTab && manualPendingInSource(tracked) &&
        await siteAccess(saved, tracked.source) ? state.pendingTab.origin : undefined;
      return { binding, toolbarTarget, expiresAt: state.expiresAt, pendingSite } satisfies PopupState;
    }
    case 'bind': {
      const appOrigin = appOriginOf(message.appOrigin);
      if (!await hasOrigin(appOrigin)) throw new Error('浏览器限制了密匣访问该节点，请在浏览器扩展设置中检查网站访问权限');
      const next = await vault<Binding>({ type: 'bind', appOrigin }, binding);
      next.bindingId = crypto.randomUUID();
      return updateProfile(async () => {
        const current = await profile();
        if (!sameBinding(binding, current.binding) || !await hasOrigin(appOrigin)) throw new Error('密匣绑定已变化，请重新连接');
        await storePolicy(current, next);
        return next;
      });
    }
    case 'unbind':
      return storePolicy(saved, null);
    case 'lock':
      authorizationRev++;
      return vault({ type: 'lock' }, binding);
    case 'unlock': {
      const resume = message.hintId ? await resolveHint(saved, message.hintId) : null;
      if ((resume && !resume.save && (!message.fillId || message.fillId !== resume.selectedItemId)) ||
          (message.fillId && (!resume || resume.save))) throw new Error('账号选择已变化，请重新操作');
      await verifyBinding(binding);
      const state = await vault({ type: 'unlock', password: message.password, duration: message.duration }, binding);
      if (resume && message.hintId) {
        const current = await resolveHint(await verifyBinding(binding), message.hintId);
        if (message.fillId) {
          if (message.fillId !== current.selectedItemId) throw new Error('账号选择已变化，请重新操作');
          const tab = await chrome.tabs.get(resume.target.tabId);
          await chrome.windows.update(tab.windowId, { focused: true });
          try {
            await fill(saved, resume.target, message.fillId, resume.epoch, message.hintId, true);
          } catch (error) {
            if (sender.tab) await chrome.windows.update(sender.tab.windowId, { focused: true }).catch(() => undefined);
            throw error;
          }
          await notify(resume.target, { type: 'hint-close', hintId: message.hintId }).catch(() => undefined);
          await vault({ type: 'hint-dismiss', hintId: message.hintId }, binding);
        } else if (resume.browser) {
          const login = await trackedLogin(resume.target.tabId);
          if (!login || login.hintId !== message.hintId) throw new Error('原提示已关闭，请重新操作');
          const view = await vault<HintView>({ type: 'hint-view', hintId: message.hintId }, binding);
          if (view.kind === 'save' && view.action === 'none') {
            await discardLogin(login, saved);
            return state;
          }
          login.presented = false;
          await rememberLogin(login);
          const tab = await chrome.tabs.get(login.source.tabId);
          await chrome.windows.update(tab.windowId, { focused: true });
          await presentBrowserHint(saved, login);
        } else {
          if (!await notify<boolean>(resume.target, { type: 'hint-refresh', hintId: message.hintId })) {
            throw new Error('原提示已关闭，请重新操作');
          }
        }
      }
      return state;
    }
    case 'check-connection':
    case 'items':
    case 'detail': {
      const expected = authorizationRev;
      await verifyBinding(binding);
      const value = await vault(message, binding);
      await verifyBinding(binding);
      if (expected !== authorizationRev) throw new Error('密匣授权状态已变化');
      return value;
    }
    case 'toolbar-fill': {
      const tab = await activeTab();
      const { tabId, documentId, origin } = message.target;
      const access = tab?.id === tabId && secureOrigin(tab.url) === origin ? await siteAccess(saved, message.target) : null;
      if (!access) {
        throw new Error('原登录页面已变化，请重新打开扩展');
      }
      await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, files: ['content.js'] }).catch(() => {
        throw new Error('原登录页面已变化，请重新打开扩展');
      });
      const target = { tabId, documentId, origin, formId: '' };
      const formId = await notify<string | null>(target, { type: 'form-target' });
      if (!formId) throw new Error('无法确认登录表单，请先聚焦用户名或密码框');
      return fill(saved, { ...target, formId }, message.itemId, access.epoch);
    }
    case 'open-pending': {
      const active = await activeTab();
      if (active?.id === undefined) throw new Error('没有当前登录页面');
      const state = await vault<{ pendingTab?: { tabId: number; origin: string } }>({ type: 'state', tabId: active.id }, binding);
      const next = state.pendingTab;
      const login = next && await trackedLogin(next.tabId);
      if (!next || !manualPendingInSource(login) || !await siteAccess(saved, login.source)) {
        throw new Error('没有可保存的登录信息');
      }
      const tab = await chrome.tabs.get(next.tabId);
      if (secureOrigin(tab.url) !== (login.source.topOrigin ?? next.origin)) throw new Error('登录页面已变化');
      await chrome.tabs.update(next.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      await notify(login.source, { type: 'pending-open', manual: true });
      return null;
    }
  }
}

async function manualSaveAvailable(target: Target, submissionId?: string) {
  const login = await trackedLogin(target.tabId);
  return manualPendingInSource(login) && login.id === submissionId && login.source.documentId === target.documentId;
}

async function writePermission(message: WritePermission) {
  const expected = authorizationRev;
  const current = await verifyBinding(message.binding);
  if (message.browser) {
    const login = await trackedLogin(message.target.tabId);
    if (!login || login.id !== message.submissionId || login.source.documentId !== message.target.documentId ||
        !sameSiteEpoch(message.epoch, login.epoch)) throw new Error('待保存登录已失效');
    await checkBrowserResult(current, login);
  } else {
    await verifyTarget(message.target, false);
    await verifySite(current, message.target, message.epoch);
    if (!await manualSaveAvailable(message.target, message.submissionId)) throw new Error('待保存登录已失效');
  }
  if (expected !== authorizationRev) throw new Error('密匣授权状态已变化');
  return true;
}

let profileUpdates = Promise.resolve<unknown>(undefined);

function updateProfile<T>(action: () => Promise<T>) {
  const next = profileUpdates.then(action);
  profileUpdates = next.catch(() => undefined);
  return next;
}

chrome.runtime.onMessage.addListener((message: ExtensionRequest | WritePermission, sender, respond) => {
  if (!message || sender.id !== chrome.runtime.id) return false;
  let action: Promise<unknown>;
  if ('channel' in message) {
    if (message.channel !== 'write-permission' || sender.url !== offscreenUrl || sender.tab) return false;
    action = writePermission(message);
  } else {
    if (typeof message.type !== 'string') return false;
    action = message.type === 'unbind' ?
      updateProfile(() => handle(message, sender)) : handle(message, sender);
  }
  void action.then(
    (value) => respond({ value } satisfies Result<unknown>),
    (error: unknown) => respond({ error: error instanceof Error ? error.message : '操作失败，请重试' }),
  );
  return true;
});

const navigationQueue = new Map<number, Promise<void>>();
const navigationStarts = new Map<string, NavigationStart>();

function navigationKey(event: { tabId: number; frameId: number }) {
  return `${event.tabId}:${event.frameId}`;
}

function orderNavigation(tabId: number, handleNavigation: (login: TrackedLogin | undefined) => Promise<void>) {
  const previous = navigationQueue.get(tabId) ?? Promise.resolve();
  const next = previous.then(async () => handleNavigation(await trackedLogin(tabId))).catch(() => undefined);
  navigationQueue.set(tabId, next);
  void next.then(() => {
    if (navigationQueue.get(tabId) === next) navigationQueue.delete(tabId);
  });
}

chrome.webNavigation.onBeforeNavigate.addListener((event) => {
  const observedAt = Date.now();
  const key = navigationKey(event);
  const earlier = navigationStarts.get(key);
  const start = earlier && observedAt - earlier.observedAt < 10_000 ? earlier : {
    address: navigationAddress(event.url), fingerprint: navigationFingerprint(event.url), browserTime: event.timeStamp, observedAt,
  };
  if (start !== earlier) {
    navigationStarts.set(key, start);
    setTimeout(() => {
      if (navigationStarts.get(key) === start) navigationStarts.delete(key);
    }, 10_000);
  }
  orderNavigation(event.tabId, async (login) => {
    if (!login || event.frameId !== (login.source.frameId ?? 0)) return;
    if (login.result && (login.declaredPhase !== 'authorized' || login.declaredReturned)) return discardLogin(login);
    login.result = undefined;
    const from = login.destination ?? login.source;
    login.attempt = { ...start, from: from.documentId };
    login.completed = false;
    await rememberLogin(login);
  });
});

chrome.webNavigation.onCommitted.addListener((event) => {
  const committedAt = Date.now();
  const key = navigationKey(event);
  const start = navigationStarts.get(key);
  navigationStarts.delete(key);
  const step = usernameSteps.get(event.tabId);
  if (step && (step.source.frameId ?? 0) === event.frameId && step.source.documentId !== event.documentId) {
    if (!step.next && Date.now() < step.expiresAt && event.transitionType === 'form_submit' &&
        !event.transitionQualifiers.includes('forward_back') && navigationAddress(event.url) === step.address) {
      step.next = event.documentId;
    } else {
      usernameSteps.delete(event.tabId);
    }
  }
  orderNavigation(event.tabId, async (initialLogin) => {
    let login = initialLogin;
    const origin = secureOrigin(event.url);
    function declaredKey(candidate: TrackedLogin) {
      const from = candidate.destination ?? candidate.source;
      const fingerprint = (candidate.attempt ?? start)?.fingerprint;
      return fingerprint && declaredNavigationKey(from.documentId, candidate.destination ? undefined : candidate.id, fingerprint);
    }
    function reportFor(candidate: TrackedLogin) {
      const from = candidate.destination ?? candidate.source;
      const observed = navigationReports.get(from.documentId);
      return observed && Date.now() - observed.observedAt < 10_000 &&
        observed.source.tabId === event.tabId && observed.source.frameId === event.frameId &&
        observed.source.origin === from.origin && observed.submissionId === (candidate.destination ? undefined : candidate.id)
        ? observed : undefined;
    }
    function transitionFor(candidate?: TrackedLogin) {
      if (!candidate || candidate.result || candidate.source.documentId === event.documentId ||
          event.frameId !== (candidate.source.frameId ?? 0)) return;
      const timelyStart = start && committedAt - start.observedAt < 10_000 ? start : undefined;
      const declared = linkedDeclaredTransition(candidate, event, committedAt, timelyStart);
      const key = declared && declaredKey(candidate);
      if (declared || candidate.declaredPhase) return key && !abortedDeclaredNavigations.has(key) ? declared : undefined;
      return linkedTransition(candidate, event, committedAt, reportFor(candidate), timelyStart);
    }
    let transition = transitionFor(login);
    if ((transition !== 'form' || login?.destination) && origin && event.documentId &&
        ['link', 'form_submit', 'manual_subframe'].includes(event.transitionType) &&
        (!login || (event.frameId === (login.source.frameId ?? 0) && !login.result)) &&
        !event.transitionQualifiers.some((qualifier) => qualifier === 'from_address_bar' || qualifier === 'forward_back')) {
      // Browser events and renderer messages can reach the worker in either order.
      const wait = committedAt + 250 - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      login = await trackedLogin(event.tabId);
      transition = transitionFor(login);
    }
    if (!login) {
      if (event.frameId === 0) recordLoginTrace(event.tabId, 'navigation-without-candidate');
      return;
    }
    if (login.source.documentId === event.documentId) return;
    if (event.frameId !== (login.source.frameId ?? 0)) {
      if (event.frameId === 0 && login.source.topDocumentId !== event.documentId) await discardLogin(login);
      return;
    }
    if (!origin || !event.documentId || !transition || login.result) {
      recordLoginTrace(event.tabId, 'navigation-association-rejected');
      return discardLogin(login);
    }
    const location = await resultLocation(event.url);
    if (await trackedLogin(event.tabId) !== login || login.result) return;
    transition = transitionFor(login);
    if (!transition) {
      recordLoginTrace(event.tabId, 'navigation-association-lost');
      return discardLogin(login);
    }
    const report = transition === 'script' || (transition === 'form' && login.destination) ? reportFor(login) : undefined;
    if (report) {
      const { documentId } = report.source;
      navigationReports.delete(documentId);
      settleNavigationReport(`${documentId}:${report.observationId}`, login);
    }
    if (transition === 'declared-service') login.declaredPhase = 'service';
    else if (transition === 'declared-authorized') login.declaredPhase = 'authorized';
    else if (transition === 'declared-return') {
      login.declaredReturned = true;
      login.declaredReturnFromDocumentId = login.destination?.documentId;
    }
    if (transition !== 'form' && transition !== 'script') {
      const key = declaredKey(login);
      if (key) (login.declaredNavigationKeys ??= []).push(key);
    }
    login.requireAuthentication ||= transition !== 'form' || origin !== login.source.origin;
    login.destination = { tabId: event.tabId, documentId: event.documentId, origin, frameId: event.frameId,
      topOrigin: login.source.topOrigin, topDocumentId: login.source.topDocumentId };
    login.destinationLocation = location;
    recordLoginTrace(event.tabId, transition === 'form' ? 'navigation-form-associated' :
      transition === 'script' ? 'navigation-script-associated' : transition);
    login.completed = false;
    login.attempt = undefined;
    await rememberLogin(login);
  });
});

chrome.webNavigation.onCompleted.addListener((event) => {
  orderNavigation(event.tabId, async (login) => {
    if (!login || login.destination?.documentId !== event.documentId || (login.declaredPhase && login.attempt)) return;
    login.completed = true;
    await rememberLogin(login);
    void inspectNavigation(login).catch(() => undefined);
  });
});

function sameDocumentNavigation(event: chrome.webNavigation.WebNavigationTransitionCallbackDetails, history = false) {
  orderNavigation(event.tabId, async (login) => {
    if (login && (login.result?.documentId === event.documentId ||
        (login.declaredPhase && login.destination?.documentId === event.documentId))) {
      const location = history && !event.transitionQualifiers.includes('forward_back') &&
        !event.transitionQualifiers.includes('from_address_bar') ? await resultLocation(event.url) : undefined;
      if (!onlyRemovedQuery(login.destinationLocation, location)) {
        await discardLogin(login);
      } else {
        login.destinationLocation = location;
        await rememberLogin(login);
        if (!login.result) void inspectNavigation(login).catch(() => undefined);
      }
      return;
    }
    if (login && !login.sourceRouteChanged && login.source.documentId === event.documentId) {
      login.sourceRouteChanged = true;
      await rememberLogin(login);
    }
    if (login?.source.documentId === event.documentId &&
        !event.transitionQualifiers.includes('forward_back') && !event.transitionQualifiers.includes('from_address_bar')) {
      void notify(login.source, { type: 'site-route', submissionId: login.id, url: event.url }).catch(() => undefined);
    }
    if (login?.destination?.documentId === event.documentId) {
      login.destinationLocation = await resultLocation(event.url);
      await rememberLogin(login);
      void inspectNavigation(login).catch(() => undefined);
    }
  });
}
chrome.webNavigation.onHistoryStateUpdated.addListener((event) => sameDocumentNavigation(event, true));
chrome.webNavigation.onReferenceFragmentUpdated.addListener((event) => sameDocumentNavigation(event));

chrome.webNavigation.onErrorOccurred.addListener((event) => {
  navigationStarts.delete(navigationKey(event));
  orderNavigation(event.tabId, async (login) => {
    if (login && event.frameId === (login.source.frameId ?? 0)) {
      recordLoginTrace(event.tabId, 'navigation-failed');
      await discardLogin(login);
    }
  });
});

function showActiveLogin(tabId: number) {
  void trackedLogin(tabId).then(async (login) => {
    if (login?.hintId && !login.presented) await presentBrowserHint(await profile(), login);
    if (!login) {
      await restoreToolbar(tabId);
      await forgetExpiredLogin(tabId);
    }
  }).catch(() => undefined);
}

function expireLogin(login: TrackedLogin) {
  setTimeout(() => { void discardLogin(login).catch(() => undefined); }, Math.max(0, loginExpiresAt(login) - Date.now()));
}

void loginTabs().then(async (tabs) => {
  for (const tabId of tabs) {
    const login = await trackedLogin(tabId);
    if (login) expireLogin(login);
    else if (await forgetExpiredLogin(tabId)) await restoreToolbar(tabId).catch(() => undefined);
  }
}).catch(() => undefined);

chrome.tabs.onActivated.addListener(({ tabId }) => showActiveLogin(tabId));
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  void chrome.tabs.query({ active: true, windowId }).then(([tab]) => {
    if (tab?.id !== undefined) showActiveLogin(tab.id);
  }).catch(() => undefined);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  stopLoginTrace(tabId);
  usernameSteps.delete(tabId);
  void profile().then(async ({ binding }) => {
    await forgetLogin(tabId);
    if (binding) await vault({ type: 'pending-dismiss', tabId }, binding);
  }).catch(() => undefined);
});

function browserAccessChanged() {
  authorizationRev++;
  void updateProfile(async () => {
    const saved = await profile();
    if (saved.binding) await storePolicy(saved, saved.binding);
  }).catch(() => undefined);
}

chrome.permissions.onAdded.addListener(browserAccessChanged);
chrome.permissions.onRemoved.addListener(browserAccessChanged);
chrome.runtime.onInstalled.addListener(() => {
  void unregisterLegacyScripts().catch(() => undefined);
  void reattachOpenTabs().catch(() => undefined);
});
chrome.runtime.onStartup.addListener(() => {
  void unregisterLegacyScripts().catch(() => undefined);
});

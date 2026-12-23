import type {
  AccountUseTimes, AutomaticFillChoice, Binding, ExtensionRequest, FillDecision, HintView, ManualFill, ManualFillField, NavigationEvidence, PageCommand, PopupState,
  Result, SaveOfferState, SavePanelCommand, SavePromptDismissal, SaveResult, SiteEpoch, SiteRequest, SubmissionConfirmation, Target,
  VaultCommand, VaultPolicy, VaultRequest, VaultSessionReset, WritePermission,
} from './protocol';
import { accountUseKey, HINT_TTL, isPayPalDeveloperDashboard, loginCandidateState, loginPageTraceCodes, navigationAddress, navigationFingerprint,
  paypalAccountFingerprint, sameBinding, sameSiteEpoch, siteEpoch, textFingerprint, USERNAME_TTL,
  validLoginCredentials, validPreviousUsername, within } from './protocol';
import { activeLogin, forgetExpiredLogin, forgetLogin, linkedDeclaredTransition, linkedTransition, loginExpiresAt, loginTabs, manualPendingInSource, onlyRemovedQuery,
  rememberLogin, resultLocation, trackedLogin, trackLogin } from './login-navigation';
import type { NavigationStart, RequestOutcome, TrackedLogin } from './login-navigation';
import { appOriginOf, passwordManagementUrl, sitePermission } from './origins';
import { checkedAppCallback } from './app-launch';
import { observeScriptValues } from './script-values';
import { loginTraceUntil, readLoginTrace, recordLoginTrace, startLoginTrace, stopLoginTrace, tracedLoginTab } from './login-trace';
import { isPayPalAccountDashboard, isPayPalAccountLogin, isPayPalAuthenticationPage, isPayPalDeveloperLogin, readDeclaredAuth } from './declared-auth';
import { passwordOriginMatch } from './credential-origin';
import { matchesPanelSender } from './save-panel';
import type { PanelOwner } from './save-panel';

type HintTarget = { target: Target; epoch: SiteEpoch; submissionId?: string; selectedItemId?: string; save: boolean; browser?: boolean };
type SiteTarget = Omit<Target, 'formId' | 'documentId'> & { documentId?: string };
type SiteAccess = SiteTarget & { epoch: SiteEpoch };
const trustedStorage = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
const documentGrants = new Map<string, { epoch: SiteEpoch; source: Omit<Target, 'formId'>;
  frameAncestors: NonNullable<TrackedLogin['frameAncestors']> }>();
type NavigationReport = { source: Omit<Target, 'formId'>; observationId: string; address: string; fingerprint: string;
  parentPost?: Extract<ExtensionRequest, { type: 'site-script-navigation' }>['parentPost'];
  submissionId?: string; challenge?: boolean; nativeQuery?: boolean; paypalVerificationReturn?: boolean;
  paypalCodeSubmit?: true; paypalCodeSubmissionId?: string; observedAt: number };
const navigationReports = new Map<string, NavigationReport>();
const reloadReports = new Map<string, Omit<NavigationReport, 'address'> & { activationAt: number }>();
const abortedReloads = new Set<string>();
const reloadEvidenceLifetime = 2500;
const submissionQueue = new Map<number, Promise<unknown>>();
const settledNavigationReports = new Map<string, TrackedLogin | null>();
const abortedDeclaredNavigations = new Set<string>();
type UsernameStep = { account: string; source: Omit<Target, 'formId'>; epoch: SiteEpoch; address?: string; edited?: boolean;
  marked?: boolean; observedAt: number; expiresAt: number; next?: string; continuation?: 'frame' | 'parent' | 'top' };
type UsernameNavigation = { from?: string; to: string; origin: string | null; address?: string; observedAt: number;
  parentDocumentId?: string; startedAt?: number;
  isForm: boolean; manualSubframe: boolean; clientRedirect: boolean };
type UsernameDocument = { id: string; expiresAt: number };
const usernameSteps = new Map<number, Map<string, UsernameStep>>();
const usernameDocuments = new Map<string, UsernameDocument>();
const usernameArrivals = new Map<number, Map<string, UsernameNavigation>>();
const rendererMessageGrace = 250;

function rememberUsernameDocument(key: string, id: string) {
  const document = { id, expiresAt: Date.now() + 2 * USERNAME_TTL };
  usernameDocuments.set(key, document);
  setTimeout(() => {
    if (usernameDocuments.get(key) === document) usernameDocuments.delete(key);
  }, 2 * USERNAME_TTL);
}

function rememberUsernameArrival(tabId: number, navigation: UsernameNavigation) {
  const arrivals = usernameArrivals.get(tabId) ?? new Map<string, UsernameNavigation>();
  if (arrivals.size >= 32) {
    const oldest = arrivals.keys().next().value;
    if (oldest !== undefined) arrivals.delete(oldest);
  }
  arrivals.set(navigation.to, navigation);
  usernameArrivals.set(tabId, arrivals);
  setTimeout(() => {
    if (usernameArrivals.get(tabId) !== arrivals || arrivals.get(navigation.to) !== navigation) return;
    arrivals.delete(navigation.to);
    if (!arrivals.size) usernameArrivals.delete(tabId);
  }, USERNAME_TTL + 1);
}

function usernameDestination(step: UsernameStep, navigation?: UsernameNavigation) {
  const target = step.continuation === 'top' ? step.source.topDocumentId :
    step.continuation === 'parent' ? step.source.parentDocumentId : undefined;
  if (!navigation?.from || (step.source.documentId !== navigation.from &&
      (!target || target !== navigation.from || !step.address || !(navigation.isForm || navigation.manualSubframe))) ||
      !passwordOriginMatch(step.source.origin, navigation.origin) ||
      step.observedAt > navigation.observedAt || navigation.observedAt > step.expiresAt ||
      (step.address && step.address !== navigation.address) ||
      !(navigation.isForm || navigation.manualSubframe && step.address || step.edited && navigation.clientRedirect)) {
    return undefined;
  }
  return navigation.to;
}

async function usernameFrameTransition(step: UsernameStep, source: Omit<Target, 'formId'>) {
  if (step.continuation !== 'frame' || !source.parentDocumentId || step.source.origin !== source.origin) return false;
  const arrivals = usernameArrivals.get(source.tabId);
  const arrival = arrivals?.get(source.documentId);
  if (!arrival || arrival.from || arrival.parentDocumentId !== source.parentDocumentId || arrival.origin !== source.origin) return false;
  // A completed first step can host the password in a newly created child.
  const parent = step.next ?? step.source.documentId;
  const since = step.next ? arrivals?.get(step.next)?.observedAt : step.observedAt;
  if (!since || (arrival.startedAt ?? arrival.observedAt) < since || arrival.observedAt - since > 10_000 ||
      (!step.next && step.address && step.address !== arrival.address)) return false;
  if (parent === source.parentDocumentId) return true;
  // A replacement must share the live parent and have displaced the old frame.
  if (step.next || !step.source.frameId || source.parentDocumentId !== step.source.parentDocumentId) return false;
  const frames = await chrome.webNavigation.getAllFrames({ tabId: source.tabId }).catch(() => null);
  return !!frames && !frames.some((frame) => frame.frameId === step.source.frameId);
}

async function previousUsername(saved: VaultPolicy, source: Omit<Target, 'formId'>) {
  const steps = usernameSteps.get(source.tabId);
  if (!steps) return undefined;
  const now = Date.now();
  const candidates = Array.from(steps.values()).filter((step) => step.marked && step.expiresAt >= now &&
    sameSiteEpoch(step.epoch, siteEpoch(saved, step.source.origin)) && passwordOriginMatch(source.origin, step.source.origin));
  for (const step of candidates.sort((left, right) => right.observedAt - left.observedAt)) {
    if (step.next !== source.documentId && !await usernameFrameTransition(step, source)) continue;
    if (await hasOrigin(step.source.origin)) {
      step.next = source.documentId;
      step.continuation = undefined;
      return step.account;
    }
  }
}

function clearPreviousUsernames(source: Target, epoch: SiteEpoch) {
  const steps = usernameSteps.get(source.tabId);
  if (steps) {
    for (const [key, step] of steps) {
      if (epoch.bindingId === step.epoch.bindingId && epoch.revision === step.epoch.revision &&
          (step.next === source.documentId || step.source.documentId === source.documentId)) steps.delete(key);
    }
    if (!steps.size) usernameSteps.delete(source.tabId);
  }
  const arrivals = usernameArrivals.get(source.tabId);
  if (arrivals) {
    for (const [key, navigation] of arrivals) {
      if (key === source.documentId || navigation.from === source.documentId) arrivals.delete(key);
    }
    if (!arrivals.size) usernameArrivals.delete(source.tabId);
  }
}

async function reconcileSubmissionUsername(saved: VaultPolicy, tabId: number) {
  const login = await trackedLogin(tabId);
  if (!login?.usernameStep || login.result || !login.signature) return;
  const stepAccount = await previousUsername(saved, login.source);
  const accountHash = stepAccount === undefined ? login.accountHashBeforeStep : textFingerprint(stepAccount);
  if (login.signature.accountHash === accountHash) return;
  const updated = await vault<boolean>({ type: 'submission-username', target: login.source, epoch: login.epoch,
    submissionId: login.id, stepAccount }, saved.binding);
  if (updated && !login.result && await trackedLogin(tabId) === login) {
    login.signature.accountHash = accountHash;
    if (login.paypalDeveloper || login.paypalAccount) login.paypalAccountHash = paypalAccountFingerprint(stepAccount);
    await rememberLogin(login).catch(() => undefined);
  }
}

function markAccountUsed(epoch: SiteEpoch, itemId: string) {
  return chrome.storage.local.set({ [accountUseKey(epoch.bindingId, itemId)]: Date.now() }).catch(() => undefined);
}

type SavePromptPreference = { blocked?: boolean; dismissals?: Record<string, number> };
const savePromptDismissalThreshold = 3;
const countedPromptClosures = new Set<string>();

function savePromptKey(epoch: SiteEpoch) {
  return `save-prompt:${epoch.bindingId}:${textFingerprint(epoch.origin)}`;
}

async function savePromptPreference(epoch: SiteEpoch): Promise<SavePromptPreference> {
  await trustedStorage;
  const key = savePromptKey(epoch);
  return (await chrome.storage.local.get({ [key]: {} }))[key] as SavePromptPreference;
}

function recordSavePromptDismissal(epoch: SiteEpoch, hintId: string, account: string, reason: SavePromptDismissal) {
  if (reason === 'ignore') {
    if (countedPromptClosures.has(hintId)) return Promise.resolve();
    countedPromptClosures.add(hintId);
    setTimeout(() => countedPromptClosures.delete(hintId), HINT_TTL);
  }
  return updateProfile(async () => {
    const preference = await savePromptPreference(epoch);
    const accountKey = textFingerprint(account);
    if (reason === 'never') {
      await chrome.storage.local.set({ [savePromptKey(epoch)]: { blocked: true } });
    } else if (!preference.blocked) {
      const count = preference.dismissals?.[accountKey] ?? 0;
      await chrome.storage.local.set({ [savePromptKey(epoch)]: {
        dismissals: { ...preference.dismissals, [accountKey]: Math.min(count + 1, savePromptDismissalThreshold) },
      } });
    }
  });
}

function clearSavePromptDismissals(epoch: SiteEpoch, account: string) {
  return updateProfile(async () => {
    const preference = await savePromptPreference(epoch);
    const key = textFingerprint(account);
    if (!preference.dismissals || !Object.hasOwn(preference.dismissals, key)) return;
    const dismissals = { ...preference.dismissals };
    delete dismissals[key];
    await chrome.storage.local.set({ [savePromptKey(epoch)]: { ...preference, dismissals } });
  });
}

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
  target: Target; hintId?: string; automatic?: string; field?: ManualFillField; authorization: number; expiresAt: number;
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

async function vault<T = unknown>(command: VaultCommand, binding: Binding | null, expectedSite?: SiteAccess, panelId?: string): Promise<T> {
  const authorization = authorizationRev;
  await ensureOffscreen();
  const policy = await profile();
  if (!sameBinding(binding, policy.binding)) throw new Error('密匣绑定已变化，请重新操作');
  if (expectedSite && !sameSiteEpoch(expectedSite.epoch, (await siteAccess(policy, expectedSite))?.epoch ?? null)) {
    throw new Error('站点授权已变化，请重新操作');
  }
  // A lock may have reached the worker while the unlock was waiting for the offscreen document.
  if (command.type === 'unlock' && authorization !== authorizationRev) throw new Error('密匣授权状态已变化，请重新解锁');
  const reply = await within(chrome.runtime.sendMessage({ channel: 'vault', policy, command, panelId } satisfies VaultRequest) as Promise<Result<T> | undefined>,
    95_000, '密钥操作超时，请重试');
  if (!reply) throw new Error('密钥工作进程不可用，请重试');
  if (reply.error !== undefined) throw new Error(reply.error);
  return reply.value;
}

async function hasOrigin(origin: string) {
  return await chrome.permissions.contains({ origins: [sitePermission(origin)] });
}

async function siteAccess(saved: VaultPolicy, target: SiteTarget, unavailable?: (reason: string) => void) {
  function deny(reason: string) {
    unavailable?.(reason);
    return null;
  }
  const { tabId, origin, documentId, frameId = 0 } = target;
  const epoch = siteEpoch(saved, origin);
  if (!saved.binding) return deny('page-monitor-binding-required');
  if (!saved.binding.bindingId) return deny('page-monitor-binding-identity-missing');
  if (!epoch) return deny('page-monitor-protected-site');
  if (!await hasOrigin(saved.binding.appOrigin)) return deny('page-monitor-node-permission-missing');
  if (unavailable && !await hasOrigin(origin)) return deny('page-monitor-site-permission-missing');
  const document = await snapshotDocument(tabId, origin, frameId).catch(() => undefined);
  if (!document || (documentId && document.documentId !== documentId)) return deny('page-monitor-document-unavailable');
  let sameOriginAncestors = true;
  const frameAncestors: NonNullable<TrackedLogin['frameAncestors']> = [];
  if (frameId) {
    const seen = new Set<number>([frameId]);
    let frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => null);
    if (!frame || frame.documentLifecycle !== 'active' || frame.documentId !== document.documentId) {
      return deny('page-monitor-document-unavailable');
    }
    document.parentFrameId = frame.parentFrameId;
    document.parentDocumentId = frame.parentDocumentId;
    while (frame && frame.parentFrameId >= 0) {
      const parentId: number = frame.parentFrameId;
      if (seen.has(parentId)) return deny('page-monitor-ancestor-unavailable');
      seen.add(parentId);
      const parent = await chrome.webNavigation.getFrame({ tabId, frameId: parentId }).catch(() => null);
      const parentOrigin = secureOrigin(parent?.url);
      if (!parent || parent.documentLifecycle !== 'active' || parent.documentId !== frame.parentDocumentId) {
        return deny('page-monitor-ancestor-unavailable');
      }
      if (!parentOrigin || !siteEpoch(saved, parentOrigin)) return deny('page-monitor-protected-ancestor');
      if (!await hasOrigin(parentOrigin)) return deny('page-monitor-ancestor-permission-missing');
      frameAncestors.push({ documentId: parent.documentId, frameId: parentId, origin: parentOrigin });
      if (parentOrigin !== origin) sameOriginAncestors = false;
      if (parentId === 0) {
        if ((target.topOrigin && target.topOrigin !== parentOrigin) ||
            (target.topDocumentId && target.topDocumentId !== parent.documentId) ||
            (await snapshotDocument(tabId, parentOrigin).catch(() => undefined))?.documentId !== parent.documentId) {
          return deny('page-monitor-ancestor-unavailable');
        }
        document.topOrigin = parentOrigin;
        document.topDocumentId = parent.documentId;
      }
      frame = parent;
    }
    if (!document.topDocumentId) return deny('page-monitor-ancestor-unavailable');
  }
  return { epoch, document, sameOriginAncestors, frameAncestors };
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

async function focusedToolbarDocument(saved: VaultPolicy, root: Omit<Target, 'formId'>) {
  type Focus = { index: number; child: number };
  const focusOf = (document: Omit<Target, 'formId'>) =>
    notify<Focus>({ ...document, formId: '' }, { type: 'focused-frame' }).catch(() => undefined);
  let document = root;
  let focus: Focus | undefined = await focusOf(root);
  if (!focus || focus.child < 0) return root;
  const frames = await chrome.webNavigation.getAllFrames({ tabId: root.tabId }).catch(() => null);
  while (focus && focus.child >= 0) {
    const children = frames?.filter((frame) => frame.parentFrameId === document.frameId &&
      frame.parentDocumentId === document.documentId && frame.documentLifecycle === 'active') ?? [];
    const focusedChild: number = focus.child;
    const candidates = await Promise.all(children.map(async ({ frameId, documentId, url }) => {
      const origin = secureOrigin(url);
      if (!origin) return;
      const access = await siteAccess(saved, { tabId: root.tabId, frameId, documentId, origin,
        topOrigin: root.origin, topDocumentId: root.documentId });
      if (!access) return;
      const focus = await focusOf(access.document);
      if (focus?.index === focusedChild) return { document: access.document, focus };
    }));
    const [match, ambiguous] = candidates.filter((candidate) => candidate !== undefined);
    if (!match || ambiguous) return undefined;
    ({ document, focus } = match);
  }
  return document;
}

async function verifyToolbarFocus(saved: VaultPolicy, target: Omit<Target, 'formId'>) {
  if (!target.topOrigin) return;
  const { tabId, topOrigin, topDocumentId, documentId } = target;
  const root = (await siteAccess(saved, { tabId, origin: topOrigin, documentId: topDocumentId }))?.document;
  if (!root || (await focusedToolbarDocument(saved, root))?.documentId !== documentId) {
    throw new Error('原登录页面或表单已变化，请重新操作');
  }
}

async function traceHint(hintId: string, code: 'popup-view-started' | 'popup-rendered' | 'popup-view-failed') {
  const tabId = tracedLoginTab();
  if (tabId !== undefined && typeof hintId === 'string' && hintId && (await trackedLogin(tabId))?.hintId === hintId) {
    recordLoginTrace(tabId, code);
  }
}

async function verifyTarget(target: Target, form = true, hintId?: string, automatic?: string, field?: ManualFillField) {
  const current = await chrome.tabs.get(target.tabId);
  if (!current.active || secureOrigin(current.url) !== (target.topOrigin ?? target.origin) ||
      (automatic && (current.incognito || !(await chrome.windows.get(current.windowId)).focused)) ||
      !await notify<boolean>(target, { type: 'form-check', formId: form ? target.formId : '', hintId, automatic, field })) {
    throw new Error('原登录页面或表单已变化，请重新操作');
  }
}

async function verifyFillSite(saved: VaultPolicy, target: Target, epoch: SiteEpoch, automatic: boolean) {
  if (!automatic) return verifySite(saved, target, epoch);
  const access = await siteAccess(saved, target);
  if (!access?.sameOriginAncestors || !sameSiteEpoch(access.epoch, epoch)) {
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

async function validSubmitter(saved: VaultPolicy, login: TrackedLogin, staging = false) {
  const grant = staging && !login.input ? documentGrants.get(login.source.documentId) : undefined;
  const authorizedDeparture = grant?.source.tabId === login.source.tabId &&
    grant.source.topDocumentId === login.source.topDocumentId && sameSiteEpoch(grant.epoch, login.epoch);
  const mainResult = login.destination?.frameId === 0 ? login.destination : undefined;
  if (!saved.binding || !sameSiteEpoch(login.epoch, siteEpoch(saved, login.source.origin))) return false;
  const origins = new Set([saved.binding.appOrigin, login.source.origin]);
  if (login.source.topOrigin) origins.add(login.source.topOrigin);
  for (const ancestor of login.frameAncestors ?? []) origins.add(ancestor.origin);
  return await chrome.permissions.contains({ permissions: ['webNavigation'], origins: Array.from(origins, sitePermission) }) &&
    (!login.source.frameId || !!login.source.topOrigin &&
      (authorizedDeparture ||
        (await snapshotDocument(login.source.tabId, mainResult?.origin ?? login.source.topOrigin).catch(() => undefined))?.documentId ===
          (mainResult?.documentId ?? login.source.topDocumentId)));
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

function browserHintUrl(hintId: string) {
  return chrome.runtime.getURL(`hint.html?surface=save#${hintId}`);
}

function topHintSender(sender: chrome.runtime.MessageSender, hintId: string) {
  return sender.url === browserHintUrl(hintId) && sender.frameId === 0 &&
    (sender.documentLifecycle === undefined || sender.documentLifecycle === 'active') && sender.tab?.url === sender.url;
}

async function ownedSavePromptWindow(windowId: number, hintId: string) {
  const popup = await chrome.windows.get(windowId, { populate: true }).catch(() => undefined);
  if (popup?.type === 'popup' && popup.tabs?.length === 1 &&
      (popup.tabs[0].pendingUrl ?? popup.tabs[0].url) === browserHintUrl(hintId)) return popup;
}

async function closeSavePromptWindow(windowId: number, hintId: string) {
  if (await ownedSavePromptWindow(windowId, hintId)) await chrome.windows.remove(windowId).catch(() => undefined);
}

function promptHintId(login: TrackedLogin) {
  return login.savePanel?.hintId ?? login.savePromptWindow?.hintId;
}

async function panelCommand(tabId: number, panel: PanelOwner, command: SavePanelCommand) {
  const timeout = command.type === 'save-panel-show' ? 3500 : command.type === 'save-panel-check' ? 1000 : 500;
  const reply = chrome.tabs.sendMessage(tabId, command, { documentId: panel.documentId });
  return await within(reply, timeout, '保存面板响应超时').catch(() => false) === true;
}

async function closeSavePanel(login: TrackedLogin, panel: PanelOwner) {
  // Revoke before sending close. A late iframe or response cannot claim a replacement.
  if (login.savePanel === panel) login.savePanel = undefined;
  await panelCommand(login.source.tabId, panel, { type: 'save-panel-close', panelId: panel.panelId });
}

function withdrawSavePrompt(login: TrackedLogin, hintId = promptHintId(login)) {
  if (!hintId) return;
  if (login.savePanel?.hintId === hintId) void closeSavePanel(login, login.savePanel);
  const window = login.savePromptWindow;
  if (window?.hintId === hintId) login.savePromptWindow = undefined;
  void chrome.runtime.sendMessage({ type: 'save-prompt-withdrawn', hintId }).catch(() => undefined);
  if (window?.hintId === hintId) void closeSavePromptWindow(window.id, hintId).catch(() => undefined);
}

async function discardLogin(login: TrackedLogin, saved?: VaultPolicy, completedHintId?: string) {
  const { tabId } = login.source;
  if (!await forgetLogin(tabId, login)) return;
  if (!completedHintId || promptHintId(login) !== completedHintId) withdrawSavePrompt(login);
  if (Date.now() >= loginExpiresAt(login)) recordLoginTrace(tabId, 'candidate-expired');
  await restoreToolbar(tabId, login.hintId).catch(() => undefined);
  const { binding } = saved ?? await profile();
  if (binding) await vault({ type: 'pending-dismiss', tabId, submissionId: login.id }, binding);
}

function ordinaryPasswordSubmission(login: TrackedLogin, inSource = false) {
  const signature = login.signature;
  return login.staged && (!login.input || inSource && !login.paypalAccount && login.source.origin !== 'https://accounts.google.com') &&
    !login.onlyForFallback && !login.generatedPassword &&
    login.source.frameId === 0 && !login.declaredAuth && !login.declaredPhase && !login.paypalDeveloper &&
    !!(signature?.passwordId || signature?.passwordField) && !signature?.changePassword && !signature?.newPasswordField;
}

function saveOfferTarget(login: TrackedLogin) {
  if (login.unmarkedLogin) return;
  const target = login.destination ?? login.source;
  if (ordinaryPasswordSubmission(login, target === login.source) && !login.attempt && target.frameId === 0 && target.origin === login.source.origin &&
      target.documentId === login.saveOfferDocumentId &&
      (target === login.source ? !login.navigationOnly : login.completed || login.saveOfferDomReady)) return target;
}

function saveOfferReviewTarget(login: TrackedLogin) {
  const target = login.destination ?? login.source;
  // This binding permits checking an interruption, not issuing a new offer.
  if (ordinaryPasswordSubmission(login, target === login.source) && (!login.attempt || login.attempt.from === target.documentId) &&
      (!login.result || login.saveOfferLocation) &&
      target.frameId === 0 && target.origin === login.source.origin &&
      (target.documentId === login.saveOfferReviewDocumentId || target.documentId === login.saveOfferDocumentId)) return target;
}

function sameOfferLocation(expected: TrackedLogin['saveOfferLocation'], current: TrackedLogin['saveOfferLocation']) {
  return expected?.parameters.length === current?.parameters.length && onlyRemovedQuery(expected, current);
}

async function askSaveOffer(login: TrackedLogin, target: Omit<Target, 'formId'>, observe = false) {
  const inSource = target.documentId === login.source.documentId;
  return notify<SaveOfferState>({ ...target, formId: '' }, { type: 'save-offer-evidence', submissionId: login.id,
    inSource, signature: login.signature, httpStatus: login.destinationHttpStatus,
    requireResponseStatus: !inSource && !login.completed ? true : undefined,
    observeUntil: observe ? loginExpiresAt(login) : undefined });
}

async function withdrawSaveOffer(login: TrackedLogin) {
  if (!login.saveOfferLocation) return;
  const { hintId } = login;
  login.saveOfferLocation = undefined;
  login.result = undefined;
  login.hintId = undefined;
  login.presented = false;
  login.saveOfferWindowRequested = undefined;
  login.autoPresented = undefined;
  login.autoNewPresented = undefined;
  submissionConfirmations.delete(login);
  if (hintId) {
    withdrawSavePrompt(login, hintId);
    await restoreToolbar(login.source.tabId, hintId).catch(() => undefined);
  }
  await rememberLogin(login);
}

// A matched widget POST includes a single-use submission, the originating
// child entry and a successful request chain. Ordinary parent POSTs lack that
// proof. Send the same distinction when offering and when accepting a save.
function parentResultContext(login: TrackedLogin) {
  const verifiedWidgetReturn = !!(login.parentPost && login.widgetSubmission && login.childEntry &&
    login.signature && login.completed && login.destination?.frameId === 0 &&
    !login.attempt && !login.requireAuthentication && Date.now() < loginExpiresAt(login));
  const verifiedFormPost = !!login.verifiedFormPostDocumentId && login.completed && !login.attempt &&
    login.verifiedFormPostDocumentId === login.destination?.documentId;
  return { parentPost: login.parentPost, verifiedWidgetReturn, verifiedFormPost };
}

async function checkBrowserResult(saved: VaultPolicy, login: TrackedLogin, active = true, recheckOffer = false) {
  const result = login.result;
  const offerLocation = login.saveOfferLocation;
  if (result && offerLocation) {
    const { tabId } = result;
    const tab = await chrome.tabs.get(tabId);
    if ((active && !tab.active) || saveOfferTarget(login) !== result ||
        !await validSubmitter(saved, login) || !await siteAccess(saved, result) ||
        !sameOfferLocation(offerLocation, await resultLocation(tab.url ?? '')) ||
        await askSaveOffer(login, result) !== 'ready') {
      throw new Error('待保存登录页面已变化');
    }
    const latest = await chrome.tabs.get(tabId);
    if ((active && !latest.active) || latest.url !== tab.url ||
        await trackedLogin(tabId) !== login || login.result !== result || saveOfferTarget(login) !== result ||
        login.saveOfferLocation !== offerLocation) {
      throw new Error('待保存登录页面已变化');
    }
    return latest;
  }
  const verifiedReturn = currentPayPalVerifiedReturn(login);
  if (!result || (login.paypalManualOnly && !verifiedReturn) || (login.declaredPhase && (!login.completed || login.attempt)) ||
      !await validSubmitter(saved, login)) {
    throw new Error('待保存登录已失效');
  }
  const tab = await chrome.tabs.get(result.tabId);
  if (recheckOffer && login.destination === result && saveOfferTarget(login) === result &&
      await askSaveOffer(login, result) !== 'ready') throw new Error('待保存登录页面已变化');
  if (login.frameExit && !await sourceFrameRemoved(login)) throw new Error('登录框架已变化');
  if ((active && !tab.active) || !await siteAccess(saved, result) ||
      (login.declaredPhase && !onlyRemovedQuery(login.destinationLocation, await resultLocation(tab.url ?? ''))) ||
      (verifiedReturn && !onlyRemovedQuery(verifiedReturn.location, await resultLocation(tab.url ?? ''))) ||
      (await notify<NavigationEvidence>({ ...result, formId: '' },
        { type: 'navigation-result', signature: login.signature,
          httpStatus: login.destinationHttpStatus,
          verifySubmittedSource: recheckOffer && !login.destination && ordinaryPasswordSubmission(login) &&
            login.source.documentId === result.documentId,
          requireAuthentication: login.frameExit ? frameExitNeedsAuthentication(login) :
            login.requireAuthentication || (login.unmarkedLogin && !login.widgetSubmission && !!login.destination),
          ...parentResultContext(login),
          frameExit: login.frameExit,
          frameSubmittedAt: login.frameExit && login.source.parentFrameId ? login.submittedAt : undefined,
          submissionId: login.id,
          paypalDeveloperResult: login.paypalDeveloper,
          paypalAccountResult: paypalResultMode(login),
          paypalAccountHash: login.paypalDeveloper ? login.paypalAccountHash : undefined,
          providerAuthenticated: login.declaredPhase === 'authorized' }))?.state !== 'success' ||
      (login.parentReload && await reloadedChildResult(login) !== 'success') ||
      await trackedLogin(result.tabId) !== login || login.result !== result ||
      (login.unmarkedLogin && !login.destination && !successfulLoginRequest(login)) ||
      (verifiedReturn && currentPayPalVerifiedReturn(login) !== verifiedReturn) ||
      (login.declaredPhase && (!login.completed || login.attempt))) {
    throw new Error('待保存登录页面已变化');
  }
  return tab;
}

type SavePromptPreparation = { hintId: string; finished: Promise<void>; creation?: Promise<void>; autoNew?: boolean };
const savePromptPreparations = new WeakMap<TrackedLogin, SavePromptPreparation>();
const saveConfirmations = new WeakMap<TrackedLogin, { hintId: string; sender: chrome.runtime.MessageSender }>();

function rejectedWindowBounds(error: unknown) {
  return /invalid value for bounds|bounds must be at least|window bounds are out of range/i.test(String(error));
}

// Chrome knows the usable work area, including display changes since windows.get().
async function createPromptWindow(options: chrome.windows.CreateData, revalidate: () => Promise<void>) {
  try {
    return await chrome.windows.create(options);
  } catch (error) {
    if ((options.left === undefined && options.top === undefined) || !rejectedWindowBounds(error)) throw error;
    await revalidate();
    const { left, top, ...positionedByBrowser } = options;
    return chrome.windows.create(positionedByBrowser);
  }
}

function savePromptBounds(source: chrome.windows.Window, tabHeight?: number) {
  const { left, top, width: sourceWidth } = source;
  if (left === undefined || top === undefined || sourceWidth === undefined ||
      !Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(sourceWidth) || sourceWidth <= 0) {
    throw new Error('无法确定原浏览器窗口的位置，请重新打开密匣');
  }
  // Chrome doesn't expose the password icon's position. Use the space above the
  // page as an estimate, limiting the effect of docked DevTools and bookmarks.
  const width = 360;
  const toolbar = source.height && tabHeight ? source.height - tabHeight : 88;
  const offsetY = source.state === 'fullscreen' ? 12 : Math.min(104, Math.max(76, toolbar - 8));
  const inset = Math.min(132, Math.max(12, (sourceWidth - width) / 2));
  return { width, left: Math.round(left + sourceWidth - width - inset), top: Math.round(top + offsetY) };
}

async function currentPromptSource(tab: chrome.tabs.Tab, requireFocus: boolean) {
  const source = await chrome.windows.get(tab.windowId, { populate: true });
  const active = source.tabs?.find((current) => current.active);
  if (tab.id === undefined || (requireFocus && !source.focused) || source.incognito !== tab.incognito ||
      active?.id !== tab.id || active.url !== tab.url) return;
  return { source, active };
}

async function currentSavePromptBounds(tab: chrome.tabs.Tab, requireFocus: boolean) {
  const current = await currentPromptSource(tab, requireFocus);
  if (current) return savePromptBounds(current.source, current.active.height);
}

function promptDocumentId(login: TrackedLogin) {
  const target = login.result ?? login.destination ?? login.source;
  return target.frameId ? target.topDocumentId : target.documentId;
}

async function presentBrowserHint(saved: VaultPolicy, login: TrackedLogin, manual = false, resume = false) {
  const { hintId, result } = login;
  if (!hintId || !result || (!manual && !resume && (login.presented || (login.saveOfferLocation && login.saveOfferWindowRequested)))) return;
  await presentSavePrompt(saved, login, hintId, manual, result, resume);
}

async function presentSavePrompt(saved: VaultPolicy, login: TrackedLogin, hintId: string, manual: boolean,
  result?: TrackedLogin['result'], resume = false): Promise<void> {
  const { tabId } = login.source;
  for (let previous = savePromptPreparations.get(login); previous; previous = savePromptPreparations.get(login)) {
    if (!manual && !resume) return;
    await previous.finished;
    if (await trackedLogin(tabId) !== login || login.result !== result ||
        (result ? login.hintId : login.manualSaveHintId) !== hintId) return;
  }
  let complete!: () => void;
  const finished = new Promise<void>((resolve) => { complete = resolve; });
  const preparation: SavePromptPreparation = { hintId, finished, autoNew: false };
  savePromptPreparations.set(login, preparation);
  async function isCurrent() {
    return await trackedLogin(tabId) === login && savePromptPreparations.get(login) === preparation &&
      login.result === result && (result ? login.hintId : login.manualSaveHintId) === hintId;
  }

  async function presented() {
    if (result) {
      login.presented = true;
      login.autoPresented = !manual;
      login.autoNewPresented = preparation.autoNew;
      if (login.saveOfferLocation && !manual) login.saveOfferWindowRequested = true;
    }
    await rememberLogin(login).catch(() => undefined);
  }

  async function alignWindow(id: number, tab: chrome.tabs.Tab, bounds: ReturnType<typeof savePromptBounds>) {
    // A move or resize during the browser call can change the anchor without changing tabs.
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await currentSavePromptBounds(tab, false).catch(() => undefined);
      if (!current || !await isCurrent()) return false;
      if (current.left === bounds.left && current.top === bounds.top) return true;
      if (attempt === 2) return false;
      try {
        await chrome.windows.update(id, { left: current.left, top: current.top });
      } catch (error) {
        return rejectedWindowBounds(error) && !!await currentSavePromptBounds(tab, false) && await isCurrent();
      }
      bounds = current;
    }
    return false;
  }

  try {
    if (!await isCurrent() || saveConfirmations.has(login)) return;
    const authorization = authorizationRev;
    const existing = login.savePromptWindow;
    const tab = await checkSavePromptCandidate(saved, login, hintId, undefined, false);
    if (!await isCurrent()) return;
    const previous = login.savePanel;
    if (previous) {
      if (!await currentPromptSource(tab, true) || !await isCurrent()) return;
      if (!resume && previous.ready && previous.hintId === hintId && previous.documentId === promptDocumentId(login) &&
          await panelCommand(tabId, previous, { type: 'save-panel-check', panelId: previous.panelId, visible: true })) return;
      await closeSavePanel(login, previous);
      await rememberLogin(login).catch(() => undefined);
      if (!await isCurrent()) return;
    }
    if (!resume && existing?.hintId === hintId && await ownedSavePromptWindow(existing.id, hintId)) {
      if (manual || !result) {
        const bounds = await currentSavePromptBounds(tab, true);
        if (!await isCurrent() || login.savePromptWindow !== existing) return;
        if (authorization !== authorizationRev) throw new Error('密匣授权状态已变化');
        if (!bounds) return;
        try {
          await chrome.windows.update(existing.id, { ...bounds, focused: true });
        } catch (error) {
          if (!rejectedWindowBounds(error)) throw error;
          await checkSavePromptCandidate(await profile(), login, hintId);
          if (authorization !== authorizationRev || !await isCurrent() || !await currentSavePromptBounds(tab, true) ||
              !await ownedSavePromptWindow(existing.id, hintId)) return;
          await chrome.windows.update(existing.id, { focused: true });
        }
        if (!await alignWindow(existing.id, tab, bounds) || authorization !== authorizationRev) {
          await closeSavePromptWindow(existing.id, hintId);
          if (await isCurrent() && login.savePromptWindow === existing) {
            login.savePromptWindow = undefined;
            await rememberLogin(login).catch(() => undefined);
          }
        }
      }
      return;
    }
    if (!await isCurrent()) return;
    if (existing) {
      await closeSavePromptWindow(existing.id, existing.hintId);
      if (await ownedSavePromptWindow(existing.id, existing.hintId)) throw new Error('原保存提示尚未关闭，请重试');
    }
    if (!await isCurrent()) return;
    if (login.savePromptWindow === existing) login.savePromptWindow = undefined;

    async function allowPresentation() {
      const view = await vault<HintView>({ type: 'hint-view', hintId }, saved.binding);
      if (!await isCurrent()) return false;
      if (view.kind !== 'save' || view.action === 'none') {
        await discardLogin(login, saved);
        return false;
      }
      preparation.autoNew = !manual && view.action === 'new';
      if (preparation.autoNew || login.unmarkedLogin) {
        const preference = await savePromptPreference(login.epoch);
        if (preference.blocked || (preference.dismissals?.[textFingerprint(view.account)] ?? 0) >= savePromptDismissalThreshold) {
          recordLoginTrace(tabId, 'save-prompt-suppressed');
          return false;
        }
      }
      return true;
    }

    if (!manual && !await allowPresentation()) return;
    const source = await checkSavePromptCandidate(await profile(), login, hintId, undefined, false);
    if (!await currentPromptSource(source, true) || !await isCurrent()) {
      recordLoginTrace(tabId, 'save-panel-inactive');
      return;
    }
    if (authorization !== authorizationRev) throw new Error('密匣授权状态已变化');
    const documentId = promptDocumentId(login);
    if (!documentId) throw new Error('待保存登录页面已变化');
    // hint-view needs this provisional owner while show is waiting for the iframe's first render.
    const panel: NonNullable<TrackedLogin['savePanel']> = { hintId, panelId: crypto.randomUUID(), documentId };
    login.savePanel = panel;
    recordLoginTrace(tabId, 'save-panel-requested');
    const shown = await panelCommand(tabId, panel, { type: 'save-panel-show', hintId, panelId: panel.panelId });
    if (login.savePanel !== panel) return;
    if (shown && panel.frameDocumentId && await isCurrent() && authorization === authorizationRev &&
        login.savePanel === panel && documentId === promptDocumentId(login)) {
      panel.ready = true;
      await presented();
      recordLoginTrace(tabId, 'save-panel-opened');
      return;
    }
    await closeSavePanel(login, panel);
    await rememberLogin(login).catch(() => undefined);
    if (!await isCurrent() || authorization !== authorizationRev || !await allowPresentation()) return;
    const freshTab = await checkSavePromptCandidate(await profile(), login, hintId);
    const bounds = await currentSavePromptBounds(freshTab, true);
    if (!bounds || !await isCurrent() || authorization !== authorizationRev || documentId !== promptDocumentId(login) ||
        freshTab.url !== source.url || source.windowId !== freshTab.windowId) return;
    recordLoginTrace(tabId, 'popup-window-requested');
    preparation.creation = (async () => {
      const created = await createPromptWindow({ ...bounds, height: 264, url: browserHintUrl(hintId), type: 'popup',
        focused: true, incognito: freshTab.incognito }, async () => {
        await checkSavePromptCandidate(await profile(), login, hintId);
        if (!await currentSavePromptBounds(freshTab, true) || !await isCurrent() || authorization !== authorizationRev) {
          throw new Error('待保存登录页面已变化');
        }
      });
      if (created?.id === undefined) throw new Error('未能打开保存提示窗口');
      if (created.incognito !== freshTab.incognito || !await alignWindow(created.id, freshTab, bounds) ||
          authorization !== authorizationRev) {
        await closeSavePromptWindow(created.id, hintId);
        if (!await isCurrent()) return;
        throw new Error('保存提示的浏览窗口已变化');
      }
      login.savePromptWindow = { id: created.id, hintId };
      await presented();
      recordLoginTrace(tabId, 'popup-window-opened');
    })();
    await preparation.creation;
  } catch (error) {
    if (!await isCurrent()) return;
    recordLoginTrace(tabId, 'popup-open-failed');
    if (result && !promptHintId(login)) {
      login.presented = false;
      login.saveOfferWindowRequested = undefined;
      login.autoPresented = manual ? false : undefined;
      login.autoNewPresented = undefined;
      await rememberLogin(login).catch(() => undefined);
    }
    throw error;
  } finally {
    if (savePromptPreparations.get(login) === preparation) {
      savePromptPreparations.delete(login);
      if (login.result && login.result !== result && !login.presented) {
        void profile().then((current) => presentBrowserHint(current, login)).catch(() => undefined);
      }
    }
    complete();
  }
}
async function settleUsernameReports(login: TrackedLogin) {
  if (login.usernameStep) {
    const incoming = usernameArrivals.get(login.source.tabId)?.has(login.source.documentId);
    const wait = login.submittedAt + rendererMessageGrace - Date.now();
    if (incoming && wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  await submissionQueue.get(login.source.tabId)?.catch(() => undefined);
}

const submissionConfirmations = new WeakMap<TrackedLogin, Promise<SubmissionConfirmation>>();
const paypalManualOpenings = new WeakSet<TrackedLogin>();

function prefersPayPalManual(login: TrackedLogin) {
  return paypalManualOpenings.has(login) || !!login.paypalManualHintId;
}

async function confirmLogin(saved: VaultPolicy, login: TrackedLogin, result: Omit<Target, 'formId'>, manual = false,
  offerLocation?: NonNullable<TrackedLogin['saveOfferLocation']>, recheckOffer = false) {
  if (login.widgetSubmission && (!login.parentPost || login.destination?.documentId !== result.documentId)) return;
  if (login.unmarkedLogin && loginCandidateState({
    marked: false,
    submitted: !login.input && !login.navigationOnly && !manual && !offerLocation,
    attributed: !!(login.signature?.accountHash && login.signature.passwordId && !login.onlyForFallback),
    authenticated: login.widgetSubmission ? parentResultContext(login).verifiedWidgetReturn :
      login.destination ? login.destination.documentId === result.documentId && !!login.completed :
      login.source.documentId === result.documentId && successfulLoginRequest(login),
  }) !== 'confirmed') return;
  if (login.unmarkedLogin && (await savePromptPreference(login.epoch)).blocked) {
    recordLoginTrace(result.tabId, 'save-prompt-suppressed');
    return await discardLogin(login, saved);
  }
  await settleUsernameReports(login);
  const verifiedReturn = currentPayPalVerifiedReturn(login);
  if (!login.staged || (login.onlyForFallback && !manual) || await trackedLogin(result.tabId) !== login || login.result ||
      (!manual && login.saveOfferUsed)) return;
  const manualHint = login.manualSaveHintId;
  const activeManualHintId = manualHint && (savePromptPreparations.get(login)?.hintId === manualHint ||
    (login.savePanel?.hintId === manualHint && login.savePanel.ready &&
      await panelCommand(result.tabId, login.savePanel, { type: 'save-panel-check', panelId: login.savePanel.panelId, visible: false })) ||
    (login.savePromptWindow?.hintId === manualHint && await ownedSavePromptWindow(login.savePromptWindow.id, manualHint)))
    ? manualHint : undefined;
  if ((!manual && activeManualHintId) || await trackedLogin(result.tabId) !== login || login.result) return;
  if (recheckOffer && ((login.destination && !login.completed) || login.attempt || saveOfferTarget(login) !== result)) return;
  if (offerLocation) {
    if (saveOfferTarget(login) !== result || prefersPayPalManual(login)) return;
  } else {
    if ((login.paypalManualOnly && !verifiedReturn) || (!manual && verifiedReturn && prefersPayPalManual(login))) return;
    if (!login.destination && login.source.origin === 'https://accounts.google.com') return;
    if (login.paypalDeveloper && !isPayPalDeveloperDashboard(login.destinationLocation?.address)) return;
    if (login.paypalAccount && (login.input || !login.paypalAccountHash ||
        !isPayPalAccountDashboard(login.destinationLocation?.address))) return;
  }
  if ((login.destination && login.destination.documentId !== result.documentId) ||
      (login.declaredPhase && (!login.completed || login.attempt))) return;
  login.result = result;
  login.saveOfferLocation = offerLocation;
  if (!login.destination && login.source.frameId) {
    recordLoginTrace(result.tabId, result.frameId === 0 ? 'frame-exit-confirmation-started' : 'frame-confirmation-started');
  }
  try {
    await rememberLogin(login);
    await checkBrowserResult(saved, login, false, recheckOffer);
    if (login.result !== result) return;
    if (!login.hintId) {
      if (!manual && !offerLocation) await noteSubmissionProgress(saved, login);
      const allowAutomatic = !login.unmarkedLogin && !offerLocation && !manual && !login.paypalDeveloper && !login.paypalAccount &&
        !(await savePromptPreference(login.epoch)).blocked && !login.saveOfferRetainedAfterInterruption;
      if (await trackedLogin(result.tabId) !== login || login.result !== result) return;
      let request = submissionConfirmations.get(login);
      if (!request) {
        const confirmation = vault<SubmissionConfirmation>({ type: 'submission-confirm', target: login.source, epoch: login.epoch,
          submissionId: login.id, manual, allowAutomatic, activeManualHintId, paypalVerifiedReturn: !offerLocation && verifiedReturn ? true : undefined,
          saveOffer: offerLocation ? true : undefined }, saved.binding);
        submissionConfirmations.set(login, confirmation);
        void confirmation.catch(() => {
          if (submissionConfirmations.get(login) === confirmation) submissionConfirmations.delete(login);
        });
        request = confirmation;
      }
      const confirmation = await request;
      if (await trackedLogin(result.tabId) !== login || login.result !== result) return;
      if (confirmation.kind === 'manual-pending' || (!manual && verifiedReturn && prefersPayPalManual(login) && confirmation.kind === 'hint')) {
        if (offerLocation) {
          login.saveOfferUsed = true;
          return await withdrawSaveOffer(login);
        }
        login.result = undefined;
        if (login.paypalAccount) login.paypalManualOnly = true;
        login.paypalVerifiedReturn = undefined;
        submissionConfirmations.delete(login);
        await rememberLogin(login);
        return;
      }
      if (!offerLocation && confirmation.kind !== 'unavailable') {
        clearPreviousUsernames(login.source, login.epoch);
        void notify({ ...result, formId: '' }, { type: 'login-confirmed', submissionId: login.id }).catch(() => undefined);
      }
      if (confirmation.kind !== 'hint') {
        if (!offerLocation && confirmation.kind === 'duplicate' && confirmation.itemId) void markAccountUsed(login.epoch, confirmation.itemId);
        const code = confirmation.kind === 'generated' ? 'generated-password-saved' :
          confirmation.kind === 'duplicate' ? 'credentials-duplicate' : 'confirmation-unavailable';
        recordLoginTrace(result.tabId, code);
        return await discardLogin(login, saved);
      }
      login.hintId = confirmation.id;
      if (offerLocation) login.saveOfferUsed = true;
      recordLoginTrace(result.tabId, 'save-hint-created');
      await rememberLogin(login);
    }
    await presentBrowserHint(saved, login, manual);
  } catch (error) {
    if (await trackedLogin(result.tabId) !== login || login.result !== result) return;
    recordLoginTrace(result.tabId, 'confirmation-failed');
    if (offerLocation && !login.hintId) return await withdrawSaveOffer(login);
    if (!login.hintId) {
      login.result = undefined;
      await rememberLogin(login);
    }
    throw error;
  }
}

async function inspectSaveOffer(saved: VaultPolicy, login: TrackedLogin) {
  const target = saveOfferTarget(login);
  if (login.result || login.saveOfferUsed) return true;
  if (!target || !await validSubmitter(saved, login) || !await siteAccess(saved, target)) return false;
  const location = await resultLocation((await chrome.tabs.get(target.tabId)).url ?? '');
  if (!location || (login.destination && !sameOfferLocation(location, login.destinationLocation)) ||
      await trackedLogin(target.tabId) !== login || saveOfferTarget(login) !== target) return false;
  const state = await askSaveOffer(login, target, true).catch(() => undefined);
  if (await trackedLogin(target.tabId) !== login || saveOfferTarget(login) !== target) return true;
  if (state === 'failed') {
    recordLoginTrace(target.tabId, 'save-offer-failed');
    await discardLogin(login, saved);
    return true;
  }
  if (state === 'retry') {
    recordLoginTrace(target.tabId, 'save-offer-retry-pending');
    return true;
  }
  if (login.result || login.saveOfferUsed) return true;
  if (state !== 'ready') {
    recordLoginTrace(target.tabId, state === 'waiting' ? 'save-offer-waiting' : 'save-offer-evidence-unavailable');
    return false;
  }
  recordLoginTrace(target.tabId, 'save-offer-ready');
  if (!login.input && !login.requireAuthentication && !login.paypalAccount && !login.saveOfferRetainedAfterInterruption &&
      await vault<boolean>({ type: 'submission-matches-saved', target: login.source, epoch: login.epoch, submissionId: login.id }, saved.binding)) {
    const inSource = target === login.source;
    // A linked navigation must finish. A same-document submit needs fresh authentication evidence from its own fields.
    if ((!inSource && !login.completed) || login.result || login.saveOfferUsed || saveOfferTarget(login) !== target) return true;
    const evidence = await notify<NavigationEvidence>({ ...target, formId: '' }, { type: 'navigation-result', signature: login.signature,
      submissionId: login.id, verifySubmittedSource: inSource, httpStatus: login.destinationHttpStatus }).catch(() => undefined);
    if (await trackedLogin(target.tabId) !== login || saveOfferTarget(login) !== target || login.result || login.saveOfferUsed) return true;
    if (evidence?.state === 'failure') {
      await discardLogin(login, saved);
      return true;
    }
    if (evidence?.state === 'success') {
      await confirmLogin(saved, login, target, false, undefined, true);
      return true;
    }
  }
  await confirmLogin(saved, login, target, false, location);
  return true;
}

async function reviewSaveOfferInterruption(saved: VaultPolicy, login: TrackedLogin, target: Omit<Target, 'formId'>) {
  if (login.attempt || saveOfferReviewTarget(login) !== target || await trackedLogin(target.tabId) !== login) return;
  if (saveOfferTarget(login) === target && !login.result && !login.saveOfferUsed) {
    await inspectSaveOffer(saved, login);
    return;
  }
  if (!await validSubmitter(saved, login) || !await siteAccess(saved, target)) return;
  const state = await askSaveOffer(login, target).catch(() => undefined);
  if (await trackedLogin(target.tabId) !== login || login.attempt || saveOfferReviewTarget(login) !== target) return;
  if (state === 'failed') {
    recordLoginTrace(target.tabId, 'save-offer-failed');
    await discardLogin(login, saved);
  } else if (login.saveOfferLocation && (state === 'retry' || state === 'waiting')) {
    login.saveOfferUsed = true;
    await withdrawSaveOffer(login);
  }
}

async function rememberSoftSaveOfferInterruption(login: TrackedLogin) {
  if (login.saveOfferRetainedAfterInterruption) return;
  // Keeping a draft through a soft interruption must not newly enable legacy automatic writes.
  login.saveOfferRetainedAfterInterruption = true;
  await rememberLogin(login).catch(() => undefined);
}

function paypalResultMode(login: TrackedLogin): Extract<PageCommand, { type: 'navigation-result' }>['paypalAccountResult'] {
  if (!login.paypalAccount) return;
  if (!isPayPalAccountDashboard(login.destinationLocation?.address)) return 'pending';
  if (login.destination?.documentId === login.source.documentId) return 'same-document';
  return login.paypalAccountRedirect ? 'redirect' : 'destination';
}

function currentPayPalVerifiedReturn(login: TrackedLogin) {
  const proof = login.paypalVerifiedReturn;
  if (login.paypalAccount && proof && !login.attempt && login.destination?.documentId === proof.documentId &&
      onlyRemovedQuery(proof.location, login.destinationLocation)) return proof;
}

function isPayPalManualVerification(address: string | undefined) {
  return isPayPalAuthenticationPage(address) &&
    !/\/(?:password-recovery|account-recovery|log-?out|sign-?out|cancel)(?:\/|$)/iu.test(address ?? '');
}

function paypalManualDestination(login: TrackedLogin | undefined) {
  const target = login?.destination;
  const address = login?.destinationLocation?.address;
  if (login?.paypalAccount && login.staged && !login.input && login.paypalAccountHash && login.source.frameId === 0 &&
      (login.destinationHttpStatus ?? 0) < 400 &&
      target?.frameId === 0 && target.origin === login.source.origin &&
      (isPayPalManualVerification(address) || isPayPalAccountDashboard(address))) return target;
}

async function keepPayPalManualDraft(login: TrackedLogin, destination: Omit<Target, 'formId'>) {
  if (await trackedLogin(destination.tabId) !== login || login.result || paypalManualDestination(login) !== destination) return false;
  if (!login.paypalManualOnly || login.paypalVerifiedReturn) {
    login.paypalManualOnly = true;
    login.paypalVerifiedReturn = undefined;
    await rememberLogin(login).catch(() => undefined);
  }
  return true;
}

async function noteSubmissionProgress(saved: VaultPolicy, login: TrackedLogin) {
  const deadline = await vault<number | null>({ type: 'submission-progress', target: login.source,
    epoch: login.epoch, submissionId: login.id }, saved.binding);
  if (deadline && await trackedLogin(login.source.tabId) === login) {
    login.progressDeadline = Math.max(login.progressDeadline ?? 0, deadline);
    await rememberLogin(login);
  }
}

async function inspectNavigation(login: TrackedLogin) {
  const destination = login.destination;
  if (!destination || !login.staged || login.attempt) return;
  if (login.result && (!login.saveOfferLocation || !login.paypalAccount || !login.completed)) return;
  if (!login.completed && saveOfferTarget(login) !== destination) return;
  if (login.usernameStep) await settleUsernameReports(login);
  const saved = await profile();
  if (!await validSubmitter(saved, login) || !await siteAccess(saved, destination)) {
    recordLoginTrace(destination.tabId, 'result-site-unavailable');
    return;
  }
  if (login.completed && !login.input && !login.result && login.progressDocumentId !== destination.documentId &&
      destination.documentId !== login.source.documentId && (login.destinationHttpStatus ?? 200) < 400) {
    login.progressDocumentId = destination.documentId;
    await noteSubmissionProgress(saved, login);
    if (await trackedLogin(destination.tabId) !== login || login.destination !== destination || login.attempt) return;
  }
  const offerHandled = saveOfferTarget(login) === destination && await inspectSaveOffer(saved, login);
  if (await trackedLogin(destination.tabId) !== login || login.destination !== destination || !login.completed ||
      (offerHandled && !login.paypalAccount)) return;
  const paypalDeveloperResult = login.paypalDeveloper && isPayPalDeveloperDashboard(login.destinationLocation?.address);
  const paypalAccountResult = paypalResultMode(login);
  const reported = await notify<NavigationEvidence>({ ...destination, formId: '' },
    { type: 'navigation-result', signature: login.signature,
      requireAuthentication: login.requireAuthentication || (login.unmarkedLogin && !login.widgetSubmission), ...parentResultContext(login),
      httpStatus: login.destinationHttpStatus,
      paypalDeveloperResult, paypalAccountResult, paypalAccountHash: paypalDeveloperResult ? login.paypalAccountHash : undefined,
      submissionId: paypalAccountResult === 'same-document' ? login.id : undefined,
      resultSubmissionId: login.id,
      providerAuthenticated: login.declaredPhase === 'authorized',
      observeUntil: loginExpiresAt(login) }).catch((error: unknown) => {
    recordLoginTrace(destination.tabId, 'result-document-unreachable');
    throw error;
  });
  const outcome = login.parentReload && reported?.state === 'success' ? { state: await reloadedChildResult(login) } : reported;
  if (offerHandled || await trackedLogin(destination.tabId) !== login || login.destination !== destination || !login.completed) return;
  if (outcome?.state === 'failure') {
    if (saveOfferReviewTarget(login) === destination && reported?.interruption === 'cancelled') {
      recordLoginTrace(destination.tabId, 'save-offer-cancelled');
      return await discardLogin(login, saved);
    }
    if (reported?.paypalManualInteraction && await keepPayPalManualDraft(login, destination)) return;
    if (await trackedLogin(destination.tabId) !== login || login.destination !== destination || !login.completed) return;
    if (saveOfferReviewTarget(login) === destination) {
      recordLoginTrace(destination.tabId, 'save-offer-interruption-rechecked');
      await rememberSoftSaveOfferInterruption(login);
      return await reviewSaveOfferInterruption(saved, login, destination);
    }
    recordLoginTrace(destination.tabId, 'result-failed');
    await discardLogin(login, saved);
  } else if (outcome?.state === 'success' && (!login.paypalManualOnly || currentPayPalVerifiedReturn(login)) && login.declaredPhase !== 'service' &&
      (!login.paypalDeveloper || paypalDeveloperResult) && paypalAccountResult !== 'pending') {
    recordLoginTrace(destination.tabId, 'result-confirmed');
    await confirmLogin(saved, login, destination);
  } else {
    if (login.parentPost && reported?.state === 'success' && outcome?.state === 'continue') {
      recordLoginTrace(destination.tabId, 'result-waiting-child');
      retryChildCheck(login, destination);
    } else {
      recordLoginTrace(destination.tabId, outcome ? 'result-waiting' : 'result-response-missing');
    }
  }
}

// A child script may not be ready at top-level completion. A missed reply
// does not change the top document's DOM, so its observer alone cannot retry.
const childChecks = new WeakMap<TrackedLogin, { pending: boolean; attempts: number }>();
function retryChildCheck(login: TrackedLogin, destination: TrackedLogin['destination']) {
  const check = childChecks.get(login) ?? { pending: false, attempts: 0 };
  const delay = [250, 750, 1500, 3000][check.attempts] ?? 5000;
  if (check.pending || Date.now() + delay >= loginExpiresAt(login)) return;
  check.pending = true;
  check.attempts++;
  childChecks.set(login, check);
  setTimeout(() => {
    check.pending = false;
    if (activeLogin(login.source.tabId) === login && login.destination === destination && !login.result) {
      void inspectNavigation(login).catch(() => undefined);
    }
  }, delay);
}

async function reloadedChildResult(login: TrackedLogin): Promise<NavigationEvidence['state']> {
  const { destination, sourceAddress, signature } = login;
  if (!login.parentReload || !destination || !sourceAddress || !signature) return 'success';
  const frames = await chrome.webNavigation.getAllFrames({ tabId: destination.tabId }).catch(() => null);
  if (!frames?.some((frame) => frame.frameId === 0 && frame.documentId === destination.documentId)) return 'continue';
  const { verifiedWidgetReturn } = parentResultContext(login);
  const sourceFrames = frames.filter((frame) => frame.frameId > 0 && frame.documentLifecycle === 'active' &&
    (navigationAddress(frame.url) === sourceAddress ||
      (verifiedWidgetReturn || login.uniqueSourceOrigin) && secureOrigin(frame.url) === login.source.origin));
  const matches = await Promise.all(sourceFrames.map(({ documentId }) =>
    notify<boolean | null>({ tabId: destination.tabId, documentId, origin: login.source.origin, formId: '' },
      { type: 'reloaded-login-form', signature, verifiedWidgetReturn }).catch(() => null)));
  if (matches.includes(true)) return 'failure';
  return matches.every((match) => match === false) ? 'success' : 'continue';
}

async function sourceFrameRemoved(login: TrackedLogin) {
  if (!login.source.frameId) return false;
  const frames = await chrome.webNavigation.getAllFrames({ tabId: login.source.tabId }).catch(() => null);
  return !!frames && frames.some((frame) => frame.documentId === login.source.topDocumentId && frame.frameId === 0) &&
    !frames.some((frame) => frame.frameId === login.source.frameId ||
      (login.siblingFrameIds && frame.parentFrameId === login.source.parentFrameId &&
        secureOrigin(frame.url) === login.source.origin && !login.siblingFrameIds.includes(frame.frameId)));
}

function frameExitWitness(login: TrackedLogin, reporter: Omit<Target, 'formId'>) {
  const { source } = login;
  return reporter.tabId === source.tabId && ((reporter.documentId === source.parentDocumentId &&
    reporter.frameId === source.parentFrameId) || (reporter.documentId === source.topDocumentId && reporter.frameId === 0));
}

function frameExitNeedsAuthentication(login: TrackedLogin) {
  return login.requireAuthentication || !login.requestSucceeded || !!login.source.parentFrameId;
}

async function inspectFrameExit(saved: VaultPolicy, login: TrackedLogin, reporter?: Omit<Target, 'formId'>, retry = false) {
  if (login.destination || login.result || login.onlyForFallback ||
      !login.source.frameId || !login.source.topDocumentId || !login.source.topOrigin) return;
  if (reporter && !frameExitWitness(login, reporter)) return;
  if (reporter) login.frameExitReported = true;
  if (!login.staged || (!login.requestSucceeded && (login.input || login.scriptSubmit || !login.frameExitReported))) return;
  if (!await sourceFrameRemoved(login)) {
    if (reporter && !retry) {
      setTimeout(() => void inspectFrameExit(saved, login, reporter, true).catch(() => undefined), 100);
    }
    return;
  }
  const top = { tabId: login.source.tabId, frameId: 0,
    documentId: login.source.topDocumentId, origin: login.source.topOrigin };
  if (await trackedLogin(top.tabId) !== login || login.destination || login.result || !await validSubmitter(saved, login)) return;
  login.frameExit = true;
  if (login.usernameStep) await settleUsernameReports(login);
  const parent = login.frameAncestors?.find((frame) => frame.frameId && frame.documentId === login.source.parentDocumentId);
  const witnesses = parent ? [top, { ...parent, tabId: top.tabId, topOrigin: top.origin, topDocumentId: top.documentId }] : [top];
  const outcomes = await Promise.all(witnesses.map(async (witness) => {
    const access = await siteAccess(saved, witness);
    if (!access) return;
    const evidence = await notify<NavigationEvidence>({ ...access.document, formId: '' }, {
      type: 'navigation-result', signature: login.signature, submissionId: login.id,
      requireAuthentication: frameExitNeedsAuthentication(login),
      frameExit: true, frameSubmittedAt: login.source.parentFrameId ? login.submittedAt : undefined,
      resultSubmissionId: login.id, observeUntil: loginExpiresAt(login),
    }).catch(() => undefined);
    return { target: access.document, state: evidence?.state };
  }));
  if (await trackedLogin(top.tabId) !== login || login.destination || login.result) return;
  if (outcomes.some((outcome) => outcome?.state === 'failure')) return discardLogin(login, saved);
  const successful = outcomes.find((outcome) => outcome?.state === 'success');
  if (successful) await confirmLogin(saved, login, successful.target);
}

function uiPath(sender: chrome.runtime.MessageSender) {
  const url = sender.url?.split(/[?#]/u, 1)[0];
  if (url === chrome.runtime.getURL('popup.html')) return 'popup';
  if (url === chrome.runtime.getURL('hint.html')) return 'hint';
  return null;
}

async function verifyPanelSender(login: TrackedLogin, hintId: string, sender: chrome.runtime.MessageSender,
  tab: chrome.tabs.Tab, reading = false) {
  const panel = login.savePanel;
  const { tabId } = login.source;
  const mounting = reading && !panel?.ready && savePromptPreparations.get(login)?.hintId === hintId;
  if (!panel || panel.hintId !== hintId || (!mounting && (!panel.ready || !panel.frameDocumentId)) ||
      !matchesPanelSender(sender, tabId, panel) || sender.tab?.windowId !== tab.windowId || sender.tab.incognito !== tab.incognito ||
      panel.documentId !== promptDocumentId(login)) throw new Error('提示已失效');
  if (!await panelCommand(tabId, panel, { type: 'save-panel-check', panelId: panel.panelId, visible: !mounting })) {
    throw new Error('保存提示已关闭或被遮挡');
  }
  // webNavigation does not enumerate chrome-extension iframe URLs on all Chrome
  // builds. Verify the HTTPS parent directly. Its isolated content script owns
  // the random panel URL, and Chrome identifies the requesting child document.
  const top = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
  if (!top || top.documentId !== panel.documentId || top.documentLifecycle !== 'active' ||
      !await currentPromptSource(tab, true) || panel.documentId !== promptDocumentId(login) ||
      activeLogin(tabId) !== login || login.savePanel !== panel || !matchesPanelSender(sender, tabId, panel)) {
    throw new Error('提示已失效');
  }
  panel.frameDocumentId = sender.documentId;
}

async function resolveHint(saved: VaultPolicy, hintId: string, sender?: chrome.runtime.MessageSender, reading = false): Promise<HintTarget> {
  const authorization = authorizationRev;
  const hint = await vault<HintTarget>({ type: 'hint-target', hintId }, saved.binding);
  if (hint.save) {
    const login = await trackedLogin(hint.target.tabId);
    if (!login || login.id !== hint.submissionId ||
        (hint.browser ? login.hintId : login.manualSaveHintId) !== hintId) throw new Error('提示已失效');
    if (sender && login.savePanel) {
      if (login.savePanel.hintId !== hintId || !matchesPanelSender(sender, hint.target.tabId, login.savePanel)) throw new Error('提示已失效');
      const tab = await checkSavePromptCandidate(saved, login, hintId, hint);
      await verifyPanelSender(login, hintId, sender, tab, reading);
      if (authorization !== authorizationRev) throw new Error('密匣授权状态已变化');
      return hint;
    }
    if (sender && (!sender.tab || !topHintSender(sender, hintId))) throw new Error('提示已失效');
    const popup = sender?.tab;
    if (popup && login.savePromptWindow?.hintId !== hintId) {
      const preparation = savePromptPreparations.get(login);
      if (preparation?.hintId === hintId) await preparation.creation;
    }
    const window = login.savePromptWindow;
    if (popup && (window?.hintId !== hintId || window.id !== popup.windowId ||
        !await ownedSavePromptWindow(window.id, hintId))) throw new Error('提示已失效');
    const tab = await checkSavePromptCandidate(saved, login, hintId, hint);
    if (popup && (login.savePromptWindow !== window || popup.incognito !== tab.incognito)) throw new Error('提示已失效');
    return hint;
  }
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
  await verifyTarget(hint.target, true, hintId);
  return hint;
}

async function fill(saved: VaultPolicy, target: Target, itemId: string, epoch: SiteEpoch, hintId?: string, resume = false,
  automatic?: { id: string; recordVersion: string }, manual?: ManualFill) {
  const expected = authorizationRev;
  await verifyTarget(target, true, hintId, automatic?.id, manual?.field);
  await verifyBinding(saved.binding);
  const decision = await vault<FillDecision>({
    type: 'fill', target, itemId, hintId, resume, recordVersion: automatic?.recordVersion, manual,
  }, saved.binding, { ...target, epoch });
  await verifyTarget(target, true, hintId, automatic?.id, manual?.field);
  const current = await verifyBinding(saved.binding);
  await verifyFillSite(current, target, epoch, !!automatic);
  if (manual) await verifyToolbarFocus(current, target);
  if (expected !== authorizationRev) throw new Error('密匣授权状态已变化，请重新填充');
  if (decision.kind === 'locked') return false;
  const { credentials, expiresAt } = decision;
  if (Date.now() >= expiresAt) throw new Error('密匣授权状态已变化，请重新填充');
  const grantId = crypto.randomUUID();
  activeFills.set(grantId, { target, hintId, authorization: expected, expiresAt, automatic: automatic?.id, field: manual?.field });
  try {
    if (!await notify<boolean>(target, {
      type: 'form-fill', formId: target.formId, itemId, hintId, grantId, credentials, expiresAt, automatic: automatic?.id,
      field: manual?.field,
    })) {
      throw new Error('登录字段或填充授权已变化，请重新选择账号');
    }
  } finally {
    activeFills.delete(grantId);
  }
  await markAccountUsed(epoch, itemId);
  return true;
}

async function openUnlock(target: Target, hintId: string, sender: chrome.runtime.MessageSender, fillId?: string, browser?: boolean) {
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
    await createPromptWindow({ url: url.href, type: 'popup', width, height, left, top, focused: true, incognito: tab.incognito },
      async () => {
        const hint = await resolveHint(await profile(), hintId, sender);
        if (hint.target.documentId !== target.documentId || hint.target.tabId !== target.tabId ||
            (fillId && hint.selectedItemId !== fillId)) throw new Error('原提示已变化，请重新操作');
      });
  } catch (error) {
    if (!browser) await notify(target, { type: 'hint-refresh', hintId }).catch(() => undefined);
    throw error;
  }
}

type MonitorStatus = { epoch: SiteEpoch | null; revision: number; reason?: string };
const monitorRequests = new Map<string, { revision: number; result: Promise<MonitorStatus> }>();

async function monitorDocument(saved: VaultPolicy, sender: chrome.runtime.MessageSender): Promise<MonitorStatus> {
  const { tab, documentId, documentLifecycle, frameId } = sender;
  const origin = secureOrigin(sender.url);
  if (tab?.id === undefined || !documentId || !origin || frameId === undefined ||
      (documentLifecycle !== undefined && documentLifecycle !== 'active')) {
    return { epoch: null, revision: saved.revision, reason: 'page-monitor-inactive-document' };
  }

  const pending = monitorRequests.get(documentId);
  if (pending?.revision === saved.revision) return pending.result;
  if (pending && pending.revision > saved.revision) {
    return { epoch: null, revision: saved.revision, reason: 'page-monitor-policy-changed' };
  }
  const result = inspectMonitorDocument(saved, { tabId: tab.id, origin, documentId, frameId }).finally(() => {
    if (monitorRequests.get(documentId)?.result === result) monitorRequests.delete(documentId);
  });
  monitorRequests.set(documentId, { revision: saved.revision, result });
  return result;
}

async function inspectMonitorDocument(saved: VaultPolicy, target: Required<Pick<Target, 'tabId' | 'origin' | 'documentId' | 'frameId'>>) {
  const { tabId, documentId, frameId } = target;
  let reason: string | undefined;
  const report = (failure: string) => { reason = failure; };
  let access = await siteAccess(saved, target, report);
  if (reason === 'page-monitor-document-unavailable' || reason === 'page-monitor-ancestor-unavailable') {
    // At document_start Chrome can expose the sender before script injection can inspect the same document.
    await new Promise((resolve) => setTimeout(resolve, 125));
    const policy = await profile();
    if (policy.revision !== saved.revision) return { epoch: null, revision: saved.revision, reason: 'page-monitor-policy-changed' };
    reason = undefined;
    access = await siteAccess(policy, target, report);
  }
  const current = await profile();
  if (current.revision !== saved.revision) return { epoch: null, revision: saved.revision, reason: 'page-monitor-policy-changed' };
  const epoch = access?.epoch ?? null;
  if (access) {
    const grant = { epoch: access.epoch, source: access.document, frameAncestors: access.frameAncestors };
    documentGrants.set(documentId, grant);
    const frameKey = navigationKey({ tabId, frameId });
    if (!usernameDocuments.has(frameKey)) rememberUsernameDocument(frameKey, documentId);
    setTimeout(() => {
      if (documentGrants.get(documentId) === grant) documentGrants.delete(documentId);
    }, 120_000);
  } else documentGrants.delete(documentId);
  await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    world: 'MAIN', injectImmediately: true, func: observeScriptValues, args: [epoch !== null, saved.revision],
  }).catch(() => undefined);
  return { epoch, revision: saved.revision, reason };
}

async function handleSite(message: SiteRequest, saved: VaultPolicy, sender: chrome.runtime.MessageSender, submitted?: TrackedLogin) {
  if (message.type === 'site-status') {
    const status = await monitorDocument(saved, sender);
    const traceUntil = loginTraceUntil(sender.tab?.id);
    if (!traceUntil) return status;
    recordLoginTrace(sender.tab?.id, status.epoch ? 'page-monitor-ready' : 'page-monitor-unavailable');
    if (!status.epoch && status.reason) recordLoginTrace(sender.tab?.id, status.reason);
    return { ...status, traceUntil };
  }
  const target = documentTarget(sender, message.type === 'site-submit');
  if (!target) return null;
  if (message.type === 'site-submit' || message.type === 'site-input') {
    if (!submitted || !await validSubmitter(saved, submitted, true) ||
        (submitted.input && !await siteAccess(saved, submitted.source))) {
      if (!submitted?.input) recordLoginTrace(target.tabId, 'submission-site-rejected');
      return false;
    }
    const previous = await trackedLogin(target.tabId);
    if ((previous?.submittedAt ?? 0) > submitted.submittedAt || Date.now() >= loginExpiresAt(submitted)) return false;
    if (submitted.source.frameId) {
      const frames = await chrome.webNavigation.getAllFrames({ tabId: target.tabId }).catch(() => null);
      if (frames?.some((frame) => frame.documentId === submitted.source.documentId)) {
        submitted.siblingFrameIds = frames.filter((frame) => frame.parentFrameId === submitted.source.parentFrameId)
          .map((frame) => frame.frameId);
        submitted.uniqueSourceOrigin = frames.filter((frame) => frame.documentLifecycle === 'active' &&
          secureOrigin(frame.url) === submitted.source.origin).length === 1;
      } else if (previous?.source.documentId === submitted.source.documentId) {
        submitted.siblingFrameIds = previous.siblingFrameIds;
        submitted.uniqueSourceOrigin = previous.uniqueSourceOrigin;
      }
    }
    const stepAccount = submitted.usernameStep
      ? await previousUsername(saved, submitted.source) : undefined;
    if (stepAccount && submitted.signature) submitted.signature.accountHash = textFingerprint(stepAccount);
    if (submitted.paypalDeveloper || submitted.paypalAccount) {
      submitted.paypalAccountHash = paypalAccountFingerprint(stepAccount ?? message.credentials.account);
    }
    const staged = await vault<boolean>({ type: 'submission-stage', target: submitted.source, epoch: submitted.epoch, stepAccount,
      submission: { id: message.id, submittedAt: message.submittedAt, credentials: message.credentials, usernameStep: submitted.usernameStep,
        generatedId: typeof message.generatedId === 'string' && message.generatedId.length === 36 ? message.generatedId : undefined,
        filledItemId: typeof message.filledItemId === 'string' && message.filledItemId.length === 36 ? message.filledItemId : undefined,
        actions: submitted.actions, input: submitted.input, currentPassword: message.currentPassword,
        newPasswordOnly: message.newPasswordOnly === true,
        onlyForFallback: submitted.onlyForFallback } }, saved.binding).catch((error: unknown) => {
      if (!submitted.input) recordLoginTrace(target.tabId, 'submission-storage-failed');
      throw error;
    });
    if (!staged) {
      if (!submitted.input) recordLoginTrace(target.tabId, 'submission-storage-rejected');
      return false;
    }
    submitted.staged = true;
    if (!await trackLogin(submitted, message.previousInputId)) {
      await vault({ type: 'pending-dismiss', tabId: target.tabId, submissionId: submitted.id }, saved.binding);
      return false;
    }
    if (previous) withdrawSavePrompt(previous);
    expireLogin(submitted);
    if (!submitted.input) recordLoginTrace(target.tabId, 'submission-staged');
    // A fast fetch can reach webRequest while the vault is still staging this submission.
    for (const [id, request] of pendingAjaxRequests) bindAjaxRequest(submitted, id, request);
    if (submitted.ajaxRequests?.length) await applyAjaxOutcome(submitted);
    if (submitted.completed) void inspectNavigation(submitted).catch(() => undefined);
    if (submitted.frameExitReported) {
      void inspectFrameExit(saved, submitted).catch(() => undefined);
    }
    return true;
  }
  if (message.type === 'site-frame-exit' || message.type === 'site-pending' || message.type === 'site-verification-progress') {
    await submissionQueue.get(target.tabId)?.catch(() => undefined);
  }
  const login = await trackedLogin(target.tabId);
  const access = await siteAccess(saved, target);
  const epoch = access?.epoch ?? null;
  if (!epoch || !sameSiteEpoch(epoch, message.epoch)) return null;
  const authorized = { ...access!.document, epoch };
  switch (message.type) {
    case 'site-verification-progress': {
      if (!login?.requestSucceeded || login.id !== message.submissionId || login.destination || login.result ||
          login.source.documentId !== target.documentId || login.source.origin !== target.origin ||
          login.source.frameId !== target.frameId || !sameSiteEpoch(login.epoch, epoch)) return null;
      await noteSubmissionProgress(saved, login);
      return login.progressDeadline ?? null;
    }
    case 'site-frame-exit': {
      if (login) await inspectFrameExit(saved, login, authorized);
      return null;
    }
    case 'site-pending': {
      if (!message.manual) {
        if (login && login.id === message.submissionId && login.source.documentId === target.documentId) {
          if (message.outcome === 'submitted' && ordinaryPasswordSubmission(login, true) && !login.navigationOnly &&
              !login.destination && !login.result && !login.attempt && (login.saveOfferRequestSucceeded || login.sourceRouteChanged)) {
            login.saveOfferDocumentId = target.documentId;
            await rememberLogin(login);
            await inspectSaveOffer(saved, login);
          } else if (message.outcome === 'authenticated') await confirmLogin(saved, login, authorized);
        }
        return null;
      }
      if (!manualPendingInSource(login) || login.source.documentId !== target.documentId) return null;
      const hintId = await vault<string | null>({ type: 'hint-pending', target: authorized, epoch, manual: true,
        outcome: message.outcome, submissionId: login.id }, saved.binding, authorized);
      if (hintId && await trackedLogin(target.tabId) === login && manualPendingInSource(login)) {
        await presentManualSaveHint(saved, login, hintId);
      }
      return null;
    }
    case 'site-prepare-accounts':
      return vault({ type: 'prepare-accounts', origin: target.origin, epoch }, saved.binding, authorized);
    case 'site-auto-fill': {
      const { requestId, account } = message;
      if (!access?.sameOriginAncestors || sender.tab?.incognito ||
          typeof requestId !== 'string' || requestId.length !== 36 ||
          (account !== undefined && (typeof account !== 'string' || account.length > 4096))) return false;
      const formTarget = { ...authorized, formId: message.formId };
      await verifyTarget(formTarget, true, undefined, requestId);
      const accounts = await vault<AutomaticFillChoice[]>({
        type: 'auto-fill-accounts', origin: target.origin, epoch,
      }, saved.binding, authorized);
      const preferred = account ? accounts.find((entry) => entry.account === account) : accounts[0];
      return !!preferred && await fill(saved, formTarget, preferred.id, epoch, undefined, false, {
        id: requestId, recordVersion: preferred.recordVersion,
      });
    }
    case 'site-focus': {
      const formTarget = { ...authorized, formId: message.formId };
      await verifyTarget(formTarget);
      return vault({ type: 'hint-create', target: formTarget, epoch, focusId: message.focusId, generate: message.generate === true },
        saved.binding, authorized);
    }
    case 'site-fill-check': {
      const grant = activeFills.get(message.grantId);
      if (!grant || grant.authorization !== authorizationRev || grant.expiresAt <= Date.now() ||
          grant.target.tabId !== target.tabId || grant.target.documentId !== target.documentId ||
          grant.target.origin !== target.origin) return false;
      await verifyTarget(grant.target, true, grant.hintId, grant.automatic, grant.field);
      if (grant.field) await verifyToolbarFocus(saved, grant.target);
      if (grant.automatic) await verifyFillSite(await verifyBinding(saved.binding), grant.target, epoch, true);
      const state = await vault<{ expiresAt: number }>({ type: 'check-connection' }, saved.binding, authorized);
      return state.expiresAt === grant.expiresAt && grant.expiresAt > Date.now() &&
        grant.authorization === authorizationRev && activeFills.get(message.grantId) === grant;
    }
    case 'site-close': return vault({ type: 'site-close', target, hintId: message.hintId }, saved.binding, authorized);
    default: return null;
  }
}

async function openVaultApp(saved: VaultPolicy, hint?: { id: string; sender: chrome.runtime.MessageSender }) {
  const { binding } = saved;
  if (!binding?.bindingId) throw new Error('请先连接密匣');
  const expected = authorizationRev;
  await verifyBinding(binding);
  const launch = await vault<string>({ type: 'prepare-app-launch' }, binding);
  const origin = passwordManagementUrl(binding);
  const url = origin === binding.appOrigin ? origin : checkedAppCallback(launch, origin);
  const current = await verifyBinding(binding);
  if (hint) await resolveHint(current, hint.id, hint.sender);
  if (current.revision !== saved.revision || expected !== authorizationRev) throw new Error('密匣绑定已变化，请重新操作');
  await chrome.tabs.create({ url }).catch(() => { throw new Error('无法打开密匣，请重试'); });
}

async function handleHint(message: Extract<ExtensionRequest, { type: `hint-${string}` }>, saved: VaultPolicy, sender: chrome.runtime.MessageSender) {
  const { hintId } = message;
  const { target, epoch, save, submissionId, browser } = await resolveHint(saved, hintId, sender, message.type === 'hint-view');
  switch (message.type) {
    case 'hint-view': {
      const view = await vault<HintView>({ type: 'hint-view', hintId }, saved.binding);
      await resolveHint(await profile(), hintId, sender, true);
      if (view.kind === 'save') {
        const login = await trackedLogin(target.tabId);
        if (!login || login.id !== submissionId || promptHintId(login) !== hintId) throw new Error('提示已失效');
        const autoNew = savePromptPreparations.get(login)?.autoNew ?? login.autoNewPresented;
        if (browser && view.action === 'new' && !view.result) view.trackDismissal = login.hintId === hintId && autoNew === true;
        view.presentationExpiresAt = loginExpiresAt(login);
      }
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
    case 'hint-manage': {
      if (save) throw new Error('当前提示用于保存');
      await openVaultApp(saved, { id: hintId, sender });
      await notify(target, { type: 'hint-close', hintId }).catch(() => undefined);
      await vault({ type: 'site-close', target, hintId }, saved.binding).catch(() => undefined);
      return null;
    }
    case 'hint-unlock':
      if (!save) throw new Error('请先选择账号');
      return openUnlock(target, hintId, sender, undefined, true);
    case 'hint-fill':
      if (save) throw new Error('当前提示用于保存');
      if (!await fill(saved, target, message.itemId, epoch, hintId)) {
        const current = await resolveHint(await verifyBinding(saved.binding), hintId, sender);
        if (current.selectedItemId !== message.itemId) throw new Error('账号选择已变化，请重新操作');
        return openUnlock(target, hintId, sender, message.itemId);
      }
      await notify(target, { type: 'hint-close', hintId }).catch(() => undefined);
      return vault({ type: 'hint-dismiss', hintId }, saved.binding);
    case 'hint-generate': {
      if (save) throw new Error('此提示用于保存已有密码');
      const fields = await notify<{ length: number; account: string } | null>(target,
        { type: 'generation-target', formId: target.formId, hintId });
      if (!fields) throw new Error('当前字段无法生成密码');
      const draft = await vault<{ id: string; password: string }>({ type: 'hint-generate', hintId, ...fields }, saved.binding,
        { ...target, epoch });
      try {
        const current = await verifyBinding(saved.binding);
        await verifySite(current, target, epoch);
        if (!await notify<boolean>(target, { type: 'generation-fill', formId: target.formId, hintId,
          generatedId: draft.id, password: draft.password })) throw new Error('新密码字段已变化，请重新操作');
      } catch (error) {
        await vault({ type: 'generation-cancel', generatedId: draft.id }, saved.binding).catch(() => undefined);
        throw error;
      }
      await notify(target, { type: 'hint-close', hintId }).catch(() => undefined);
      return vault({ type: 'hint-dismiss', hintId }, saved.binding);
    }
    case 'hint-save': {
      if (!save) throw new Error('当前没有待保存的登录信息');
      const owner = activeLogin(target.tabId);
      if (!owner || owner.id !== submissionId || promptHintId(owner) !== hintId || saveConfirmations.has(owner)) {
        throw new Error('保存提示已失效或正在保存');
      }
      saveConfirmations.set(owner, { hintId, sender });
      const result = await vault<SaveResult>({ type: 'hint-save', hintId, mode: message.mode, itemId: message.itemId }, saved.binding)
        .finally(() => saveConfirmations.delete(owner));
      if (result.state === 'saved' && submissionId) {
        if (message.mode === 'new') {
          const view = await vault<HintView>({ type: 'hint-view', hintId }, saved.binding).catch(() => undefined);
          if (view?.kind === 'save' && view.action === 'new' && view.result?.state === 'saved') {
            await clearSavePromptDismissals(epoch, view.account).catch(() => undefined);
          }
        }
        if (message.mode === 'update' && message.itemId) await markAccountUsed(epoch, message.itemId);
        const login = await trackedLogin(target.tabId);
        if (login?.id === submissionId) clearPreviousUsernames(login.source, login.epoch);
        if (!browser) await notify(target, { type: 'mark-saved', submissionId, hintId }).catch(() => undefined);
        if (login?.id === submissionId && (browser ? login.hintId : login.manualSaveHintId) === hintId) {
          await discardLogin(login, saved, hintId).catch(() => undefined);
        }
      }
      return result;
    }
    case 'hint-dismiss': {
      const login = save ? await trackedLogin(target.tabId) : undefined;
      if (save && (message.reason === 'never' || (message.reason === 'ignore' && login?.autoNewPresented))) {
        const view = await vault<HintView>({ type: 'hint-view', hintId }, saved.binding);
        if (view.kind === 'save' && view.action === 'new' && !view.result) {
          await recordSavePromptDismissal(epoch, hintId, view.account, message.reason);
        }
      }
      await vault({ type: 'hint-dismiss', hintId }, saved.binding);
      if (login && login.id === submissionId) await discardLogin(login, saved);
      return null;
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  const sender = port.sender;
  const hintId = port.name.slice('save-prompt:'.length);
  if (!port.name.startsWith('save-prompt:') || !hintId || !sender || uiPath(sender) !== 'hint') return;
  let countDismissal: (() => Promise<void>) | undefined;
  let closed = false;
  port.onDisconnect.addListener(() => {
    closed = true;
    void countDismissal?.().catch(() => undefined);
  });
  void (async () => {
    const saved = await profile();
    const hint = await resolveHint(saved, hintId, sender);
    if (!hint.browser || !hint.save) return;
    const login = await trackedLogin(hint.target.tabId);
    if (login?.hintId !== hintId || !login.autoNewPresented) return;
    countDismissal = async () => {
      if (await trackedLogin(hint.target.tabId) !== login || login.hintId !== hintId) return;
      const current = await profile();
      if (!sameSiteEpoch(hint.epoch, siteEpoch(current, hint.target.origin))) return;
      const view = await vault<HintView>({ type: 'hint-view', hintId }, current.binding);
      if (view.kind === 'save' && view.action === 'new' && !view.result &&
          await trackedLogin(hint.target.tabId) === login && login.hintId === hintId && login.autoNewPresented) {
        await recordSavePromptDismissal(hint.epoch, hintId, view.account, 'ignore');
      }
    };
    if (closed) await countDismissal();
  })().catch(() => undefined);
});

async function broadcastSiteCommand(message: PageCommand) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(({ id, url }) => {
    if (id !== undefined && (!url || secureOrigin(url))) {
      return chrome.tabs.sendMessage(id, message).catch(() => undefined);
    }
  }));
}

async function reattachOpenTabs() {
  for (const { id } of await chrome.tabs.query({ url: 'https://*/*', discarded: false })) {
    if (id !== undefined) void injectCurrent(id).catch(() => undefined);
  }
}

async function storePolicy(saved: VaultPolicy, binding: Binding | null) {
  authorizationRev++;
  usernameSteps.clear();
  usernameDocuments.clear();
  usernameArrivals.clear();
  documentGrants.clear();
  await chrome.storage.local.set({ revision: saved.revision + 1, binding } satisfies VaultPolicy);
  for (const tabId of await loginTabs()) {
    const login = await trackedLogin(tabId) ?? await forgetExpiredLogin(tabId);
    if (login && login.epoch.revision <= saved.revision) {
      await forgetLogin(tabId, login);
      withdrawSavePrompt(login);
    }
    await restoreToolbar(tabId, login?.hintId).catch(() => undefined);
  }
  void vault({ type: 'policy-sync' }, binding).catch(() => undefined);
  void broadcastSiteCommand({ type: 'site-monitor' }).catch(() => undefined);
}

async function resetLoginSession(bindingId: string | undefined, cutoff: number) {
  if (!bindingId) return;
  // A vault lock does not change site permissions, so the content scripts can outlive this session.
  await broadcastSiteCommand({ type: 'site-clear-autofill', bindingId }).catch(() => undefined);
  for (const tabId of await loginTabs()) {
    const login = await trackedLogin(tabId);
    if (!login || (!promptHintId(login) && !savePromptPreparations.has(login)) ||
        login.epoch.bindingId !== bindingId || login.submittedAt > cutoff || !await forgetLogin(tabId, login)) continue;
    withdrawSavePrompt(login);
    await restoreToolbar(tabId, login.hintId).catch(() => undefined);
  }
}

async function unregisterLegacyScripts() {
  const scripts = await chrome.scripting.getRegisteredContentScripts();
  const ids = scripts.map(({ id }) => id).filter((id) => /^site-[a-f0-9]{64}$/u.test(id));
  if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
}

async function handle(message: ExtensionRequest & { panelToken?: string }, sender: chrome.runtime.MessageSender): Promise<unknown> {
  const requestAuthorization = authorizationRev;
  let submitted: TrackedLogin | undefined;
  if (message.type === 'login-hint-started' || message.type === 'login-hint-rendered') {
    if (typeof message.hintId === 'string' && topHintSender(sender, message.hintId)) {
      await traceHint(message.hintId, message.type === 'login-hint-started' ? 'popup-view-started' : 'popup-rendered');
    }
    return null;
  }
  if (message.type === 'site-login-trace') {
    if (documentTarget(sender, true) && loginPageTraceCodes.includes(message.code)) recordLoginTrace(sender.tab?.id, message.code);
    return null;
  }
  if (message.type === 'site-script-reload') {
    const source = documentTarget(sender, true);
    const observedAt = Date.now();
    if (!source || typeof message.observationId !== 'string' || message.observationId.length !== 36 ||
        !Number.isFinite(message.activationAt) || message.activationAt < 0 || message.activationAt > observedAt ||
        !/^[a-zA-Z0-9+/]{43}=$/u.test(message.fingerprint) ||
        navigationFingerprint(sender.url ?? '') !== message.fingerprint) return false;
    const key = `${source.documentId}:${message.observationId}`;
    if (message.aborted) {
      abortedReloads.add(key);
      setTimeout(() => abortedReloads.delete(key), reloadEvidenceLifetime);
      if (reloadReports.get(source.documentId)?.observationId === message.observationId) reloadReports.delete(source.documentId);
      recordLoginTrace(source.tabId, 'renderer-reload-aborted');
      return true;
    }
    if (!documentGrants.has(source.documentId) && !await siteAccess(await profile(), source)) return false;
    if (abortedReloads.has(key) || Date.now() - observedAt >= reloadEvidenceLifetime) return false;
    const report = { source, observationId: message.observationId, fingerprint: message.fingerprint,
      submissionId: message.submissionId, observedAt, activationAt: message.activationAt };
    reloadReports.set(source.documentId, report);
    recordLoginTrace(source.tabId, 'renderer-reload-observed');
    recordLoginTrace(source.tabId, source.frameId === 0 ? 'renderer-reload-observed-in-top' : 'renderer-reload-observed-in-frame');
    setTimeout(() => {
      if (reloadReports.get(source.documentId) === report) reloadReports.delete(source.documentId);
    }, reloadEvidenceLifetime);
    return true;
  }
  if (message.type === 'site-script-navigation' || message.type === 'site-script-navigation-aborted') {
    const observedAt = message.type === 'site-script-navigation' ? message.observedAt ?? Date.now() : Date.now();
    const source = documentTarget(sender, true);
    const observationId = message.observationId;
    if (!source || typeof observationId !== 'string' || observationId.length !== 36 ||
        !Number.isFinite(observedAt) || observedAt > Date.now() || Date.now() - observedAt >= HINT_TTL) return false;
    const key = `${source.documentId}:${observationId}`;
    if (message.type === 'site-script-navigation-aborted') {
      if (message.paypalCodeInvalidated !== undefined) {
        if (message.paypalCodeInvalidated !== true || source.frameId !== 0 ||
            !isPayPalManualVerification(navigationAddress(sender.url ?? ''))) return false;
        const paired = settledNavigationReports.get(key);
        settleNavigationReport(key, null);
        if (navigationReports.get(source.documentId)?.observationId === observationId) navigationReports.delete(source.documentId);
        if (!paired || await trackedLogin(source.tabId) !== paired || paired.paypalVerifiedReturn?.observationId !== observationId ||
            paired.paypalVerifiedReturn.sourceDocumentId !== source.documentId) return true;
        const hintId = paired.hintId;
        paired.paypalVerifiedReturn = undefined;
        paired.paypalManualOnly = true;
        paired.result = undefined;
        paired.hintId = undefined;
        paired.presented = false;
        paired.autoPresented = undefined;
        paired.autoNewPresented = undefined;
        submissionConfirmations.delete(paired);
        if (hintId) {
          withdrawSavePrompt(paired, hintId);
          await restoreToolbar(source.tabId, hintId).catch(() => undefined);
        }
        await rememberLogin(paired).catch(() => undefined);
        return true;
      }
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
        (message.challenge !== undefined && (message.challenge !== true ||
          (message.submissionId !== undefined && !message.paypalVerificationReturn))) ||
        (message.nativeQuery !== undefined && (message.nativeQuery !== true || !message.challenge)) ||
        (message.paypalVerificationReturn !== undefined &&
          (message.paypalVerificationReturn !== true || !message.challenge || message.nativeQuery || source.frameId !== 0 ||
            !isPayPalAuthenticationPage(navigationAddress(sender.url ?? '')) ||
            (!isPayPalDeveloperDashboard(message.address) && !isPayPalAccountDashboard(message.address) &&
              !(message.submissionId && isPayPalAuthenticationPage(message.address))))) ||
        navigationAddress(message.address) !== message.address) return false;
    let paypalCodeSubmissionId: string | undefined;
    if (message.paypalCodeSubmit !== undefined) {
      if (message.paypalCodeSubmit !== true || !message.challenge || message.nativeQuery || source.frameId !== 0 || message.submissionId !== undefined ||
          (!isPayPalManualVerification(message.address) && !isPayPalAccountDashboard(message.address))) return false;
      const login = await trackedLogin(source.tabId);
      const current = paypalManualDestination(login);
      const address = navigationAddress(sender.url ?? '');
      if (!login || login.result || !current || current.documentId !== source.documentId || current.origin !== source.origin ||
          !isPayPalManualVerification(address) || login.destinationLocation?.address !== address) return false;
      paypalCodeSubmissionId = login.id;
    }
    if (message.parentPost !== undefined) {
      if (source.frameId !== 0 || message.submissionId !== undefined || message.challenge ||
          secureOrigin(message.address) !== source.origin || typeof message.parentPost?.childEntry !== 'string' ||
          message.parentPost.childEntry.length !== 36 || !Number.isFinite(message.parentPost.activationAt)) return false;
      const widget = message.parentPost.widget;
      if (widget && (!Number.isFinite(widget.submittedAt) || widget.submittedAt > observedAt ||
          observedAt - widget.submittedAt >= HINT_TTL || widget.submittedAt <= message.parentPost.activationAt ||
          !widget.epoch || !sameSiteEpoch(widget.epoch, documentGrants.get(source.documentId)?.epoch ?? null))) {
        recordLoginTrace(source.tabId, 'login-callback-rejected');
        return false;
      }
    } else if (message.submissionId === undefined) {
      const login = await trackedLogin(source.tabId);
      if (!login || login.result || (source.frameId !== login.source.frameId &&
          !(source.frameId === 0 && source.documentId === login.source.topDocumentId))) return false;
    } else if (typeof message.submissionId !== 'string' || message.submissionId.length !== 36) {
      return false;
    }
    const reportLifetime = message.submissionId && !message.challenge ? HINT_TTL : 10_000;
    if (settledNavigationReports.has(key) || Date.now() - observedAt >= reportLifetime) return false;
    const report: NavigationReport = { source, observationId, address: message.address,
      fingerprint: message.fingerprint, submissionId: message.submissionId, parentPost: message.parentPost,
      challenge: message.challenge, nativeQuery: message.nativeQuery, paypalVerificationReturn: message.paypalVerificationReturn,
      paypalCodeSubmit: message.paypalCodeSubmit, paypalCodeSubmissionId, observedAt };
    if ((navigationReports.get(source.documentId)?.observedAt ?? 0) > observedAt) return false;
    navigationReports.set(source.documentId, report);
    recordLoginTrace(source.tabId, 'navigation-observed');
    setTimeout(() => {
      if (navigationReports.get(source.documentId) === report) navigationReports.delete(source.documentId);
    }, Math.max(0, observedAt + reportLifetime - Date.now()));
    return true;
  }
  if (message.type === 'site-save-offer-state') {
    const source = documentTarget(sender);
    const login = source && await trackedLogin(source.tabId);
    if (!source || !login || login.id !== message.submissionId) return false;
    const target = saveOfferTarget(login);
    if (target?.documentId !== source.documentId || target.origin !== source.origin || source.frameId !== 0) return false;
    if (message.state === 'failed') {
      recordLoginTrace(source.tabId, 'save-offer-failed');
      await discardLogin(login);
    }
    else if (message.state === 'retry' || message.state === 'waiting') {
      login.saveOfferUsed ||= !!login.saveOfferLocation;
      await withdrawSaveOffer(login);
    } else if (message.state === 'ready') await inspectSaveOffer(await profile(), login);
    return null;
  }
  if (message.type === 'site-result-changed' || message.type === 'site-result-interrupted') {
    const source = documentTarget(sender, message.type === 'site-result-interrupted');
    const login = source && await trackedLogin(source.tabId);
    if (!source || !login || (message.resultSubmissionId !== undefined && message.resultSubmissionId !== login.id)) return false;
    const review = saveOfferReviewTarget(login);
    if (review?.documentId === source.documentId && source.frameId === 0 && review.origin === source.origin &&
        (message.submissionId === undefined || message.submissionId === login.id)) {
      if (message.type === 'site-result-interrupted') {
        if (message.reason === 'cancelled') {
          recordLoginTrace(source.tabId, 'save-offer-cancelled');
          await discardLogin(login);
        } else {
          recordLoginTrace(source.tabId, login.attempt ? 'save-offer-interruption-deferred' : 'save-offer-interruption-rechecked');
          await rememberSoftSaveOfferInterruption(login);
          if (!login.attempt) {
            if (message.paypalManualInteraction === true && login.destination === review &&
                navigationAddress(sender.url ?? '') === login.destinationLocation?.address) await keepPayPalManualDraft(login, review);
            await reviewSaveOfferInterruption(await profile(), login, review);
          }
        }
        return null;
      }
      if (login.saveOfferLocation || login.saveOfferUsed) return null;
    }
    const frameExit = message.submissionId === login.id && login.frameExit && !login.destination &&
      frameExitWitness(login, source);
    const verifiedSourceExit = message.type === 'site-result-interrupted' && message.paypalManualInteraction === undefined &&
      message.submissionId === undefined && source.frameId === 0 && source.origin === login.source.origin &&
      login.paypalVerifiedReturn?.sourceDocumentId === source.documentId && isPayPalManualVerification(navigationAddress(sender.url ?? ''));
    if (!frameExit && !verifiedSourceExit && (message.submissionId !== undefined || (login.destination?.documentId !== source.documentId &&
        (message.type !== 'site-result-interrupted' || login.declaredReturnFromDocumentId !== source.documentId)))) return false;
    if (message.type === 'site-result-interrupted') {
      recordLoginTrace(login.source.tabId, 'result-interrupted');
      if (message.paypalManualInteraction === true && login.destination && source.documentId === login.destination.documentId &&
          navigationAddress(sender.url ?? '') === login.destinationLocation?.address) {
        const destination = login.destination;
        if (await keepPayPalManualDraft(login, destination) ||
            await trackedLogin(source.tabId) !== login || login.destination !== destination) return null;
      }
      await discardLogin(login);
    }
    else if (frameExit) await inspectFrameExit(await profile(), login, source);
    else await inspectNavigation(login);
    return null;
  }
  if (message.type === 'site-username') {
    const source = documentTarget(sender, true);
    if (!source) return false;
    const grant = documentGrants.get(source.documentId) ?? await siteAccess(await profile(), source).then((access) =>
      access && { source: access.document, epoch: access.epoch });
    const account = typeof message.account === 'string' ? message.account.trim() : '';
    const address = message.action && navigationAddress(message.action);
    const fieldId = typeof message.fieldId === 'string' && message.fieldId.length <= 64 ? message.fieldId : '';
    const observedAt = message.observedAt ?? Date.now();
    const saved = await profile();
    if (!grant || grant.source.tabId !== source.tabId || grant.source.origin !== source.origin ||
        !sameSiteEpoch(grant.epoch, message.epoch) || (!!account && !validPreviousUsername(account)) ||
        !sameSiteEpoch(grant.epoch, siteEpoch(saved, source.origin)) ||
        !Number.isFinite(observedAt) || observedAt > Date.now() || Date.now() - observedAt > USERNAME_TTL ||
        (address ? !passwordOriginMatch(source.origin, secureOrigin(address)) : !message.edited)) return false;
    const steps = usernameSteps.get(source.tabId) ?? new Map<string, UsernameStep>();
    const key = `${source.documentId}:${fieldId}`;
    steps.delete(key);
    if (!account) {
      if (!steps.size) usernameSteps.delete(source.tabId);
      await reconcileSubmissionUsername(saved, source.tabId).catch(() => undefined);
      return false;
    }
    const step: UsernameStep = { account, source: grant.source, epoch: grant.epoch, address, edited: message.edited,
      continuation: message.marked && message.edited ? message.continuation : undefined,
      marked: message.marked === true, observedAt, expiresAt: observedAt + USERNAME_TTL };
    const frameKey = navigationKey({ tabId: source.tabId, frameId: source.frameId ?? 0 });
    const document = usernameDocuments.get(frameKey);
    if (document?.id !== source.documentId || step.continuation === 'top' || step.continuation === 'parent') {
      const arrivals = usernameArrivals.get(source.tabId);
      for (const navigation of arrivals?.values() ?? []) {
        step.next = usernameDestination(step, navigation);
        if (step.next) break;
      }
      if (!step.next && document?.id !== source.documentId) {
        if (document || sender.documentLifecycle === 'pending_deletion') return false;
        rememberUsernameDocument(frameKey, source.documentId);
      }
    } else if (document.expiresAt < step.expiresAt) {
      rememberUsernameDocument(frameKey, source.documentId);
    }
    if (steps.size >= 32) {
      const oldest = steps.keys().next().value;
      if (oldest !== undefined) steps.delete(oldest);
    }
    steps.set(key, step);
    usernameSteps.set(source.tabId, steps);
    setTimeout(() => {
      if (usernameSteps.get(source.tabId) !== steps || steps.get(key) !== step) return;
      steps.delete(key);
      if (!steps.size) usernameSteps.delete(source.tabId);
    }, Math.max(0, step.expiresAt - Date.now() + 1));
    if (step.next || step.continuation) await reconcileSubmissionUsername(saved, source.tabId).catch(() => undefined);
    return true;
  }
  if (message.type === 'site-native-top' || message.type === 'site-native-action') {
    const source = documentTarget(sender, true);
    const top = message.type === 'site-native-top';
    if (!source || (top && !source.frameId) || typeof message.action !== 'string' || message.action.length > 4096 ||
        navigationAddress(message.action) !== message.action || !Number.isFinite(message.observedAt) ||
        message.observedAt > Date.now() || Date.now() - message.observedAt > 2500) return false;
    const login = await trackedLogin(source.tabId);
    if (!login || login.input || login.destination || login.result ||
        login.id !== message.submissionId || login.source.formId !== message.formId ||
        login.source.frameId !== source.frameId || login.source.documentId !== source.documentId ||
        login.source.origin !== source.origin || !sameSiteEpoch(login.epoch, message.epoch) ||
        message.observedAt < Math.floor(login.submittedAt)) return false;
    if (top) {
      login.topSubmissionAt = message.observedAt;
      login.topSubmissionAction = message.action;
    }
    if (!login.actions.includes(message.action)) login.actions = [...login.actions.slice(-4), message.action];
    if (top && matchesTopSubmission(login, failedTopStarts.get(source.tabId))) {
      await discardLogin(login);
      return false;
    }
    await rememberLogin(login).catch(() => undefined);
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
        message.submittedAt > Date.now() + 1000 || !validLoginCredentials(message.credentials, message.currentPassword)) {
      if (message.type === 'site-submit') recordLoginTrace(sender.tab?.id, 'submission-document-rejected');
      return false;
    }
    const currentPolicy = await profile();
    if (!sameSiteEpoch(message.epoch, siteEpoch(currentPolicy, source.origin)) ||
        !currentPolicy.binding || !await hasOrigin(currentPolicy.binding.appOrigin) || !await hasOrigin(source.origin)) return false;
    let frameAncestors: TrackedLogin['frameAncestors'];
    if (source.frameId) {
      const grant = message.type === 'site-submit' ? documentGrants.get(source.documentId) : undefined;
      const access = grant?.source.origin === source.origin && grant.source.tabId === source.tabId
        ? { document: grant.source, epoch: grant.epoch, frameAncestors: grant.frameAncestors }
        : await siteAccess(currentPolicy, source);
      if (!access || !sameSiteEpoch(access.epoch, message.epoch)) {
        if (message.type === 'site-submit') recordLoginTrace(source.tabId, 'submission-frame-rejected');
        return false;
      }
      source = access.document;
      frameAncestors = access.frameAncestors;
    }
    const actions = Array.isArray(message.actions) ? message.actions.slice(0, 5).filter((address) =>
      typeof address === 'string' && navigationAddress(address) === address) : [];
    submitted = { source: { ...source, formId: message.formId }, frameAncestors, epoch: message.epoch, id: message.id,
      submittedAt: message.submittedAt, actions, staged: false, input: message.type === 'site-input',
      signature: message.signature, onlyForFallback: message.onlyForFallback === true,
      scriptSubmit: message.type === 'site-submit' && message.scriptSubmit === true,
      widgetSubmission: message.type === 'site-submit' && message.widgetSubmission === true,
      unmarkedLogin: message.unmarkedLogin === true,
      childEntry: message.type === 'site-submit' && source.parentFrameId === 0 && source.topOrigin === source.origin &&
        typeof message.childEntry === 'string' && message.childEntry.length === 36 && !message.signature?.formMethod &&
        !message.signature?.changePassword && !!message.signature?.passwordId ? message.childEntry : undefined,
      sourceAddress: navigationAddress(sender.url ?? ''),
      accountHashBeforeStep: message.signature?.accountHash,
      usernameStep: message.usernameStep === 'marked' && !message.credentials.account.trim() ? 'marked' : undefined,
      navigationOnly: message.navigationOnly === true,
      generatedPassword: typeof message.generatedId === 'string' && message.generatedId.length === 36 };
    if (source.frameId === 0 && message.currentPassword === undefined) {
      if (isPayPalDeveloperLogin(sender.url)) {
        submitted.paypalDeveloper = true;
        submitted.requireAuthentication = true;
      } else if (!message.newPasswordOnly && !message.signature?.changePassword && isPayPalAccountLogin(sender.url)) {
        submitted.paypalAccount = true;
        submitted.requireAuthentication = true;
      } else if (!submitted.input) {
        submitted.declaredAuth = readDeclaredAuth(sender.url);
      }
    }
  }
  const saved = await profile();
  const { binding } = saved;
  if (message.type === 'site-status' || message.type === 'site-prepare-accounts' || message.type === 'site-auto-fill' ||
      message.type === 'site-focus' || message.type === 'site-fill-check' ||
      message.type === 'site-submit' || message.type === 'site-input' || message.type === 'site-pending' ||
      message.type === 'site-frame-exit' || message.type === 'site-verification-progress' ||
      message.type === 'site-close') return handleSite(message, saved, sender, submitted);
  if (message.type === 'hint-view' || message.type === 'hint-manage' || message.type === 'hint-unlock' || message.type === 'hint-fill' ||
      message.type === 'hint-generate' ||
      message.type === 'hint-save' || message.type === 'hint-edit' || message.type === 'hint-dismiss') {
    if (uiPath(sender) !== 'hint') throw new Error('无权处理站点提示');
    return handleHint(message, saved, sender).catch((error: unknown) => {
      if (message.type === 'hint-view') void traceHint(message.hintId, 'popup-view-failed').catch(() => undefined);
      throw error;
    });
  }
  if (uiPath(sender) !== 'popup') throw new Error('请从扩展弹窗操作');
  if (sender.frameId && sender.frameId !== 0) throw new Error('请从扩展弹窗操作');
  const toolbar = sender.url === chrome.runtime.getURL('popup.html');
  // Only tabless toolbar popups can use a token. Offscreen checks that its port is still live.
  const token = !sender.tab && typeof message.panelToken === 'string' && message.panelToken.startsWith('popup:')
    ? message.panelToken : undefined;
  const panelId = toolbar ? sender.documentId ?? token : undefined;

  switch (message.type) {
    case 'prepare-panel':
      if (!toolbar || (sender.tab && !sender.documentId)) throw new Error('请从扩展工具栏打开密匣');
      await ensureOffscreen();
      return null;
    case 'open-app':
      if (!binding?.bindingId || message.bindingId !== binding.bindingId) throw new Error('密匣绑定已变化，请重新操作');
      await openVaultApp(saved);
      return null;
    case 'state': {
      let toolbarTarget: PopupState['toolbarTarget'];
      const tab = binding ? await activeTab() : undefined;
      if (message.captureTarget && tab) {
        const origin = secureOrigin(tab?.url);
        if (tab?.id !== undefined && origin) {
          const root = (await siteAccess(saved, { tabId: tab.id, origin }))?.document;
          if (root) toolbarTarget = await focusedToolbarDocument(saved, root);
        }
      }
      const state = binding && await hasOrigin(binding.appOrigin)
        ? await vault<{ expiresAt: number; pendingTab?: { tabId: number; origin: string } }>({ type: 'state', tabId: tab?.id }, binding, undefined, panelId)
          .catch(() => ({ expiresAt: 0, pendingTab: undefined }))
        : { expiresAt: 0, pendingTab: undefined };
      const tracked = state.pendingTab && await trackedLogin(state.pendingTab.tabId);
      const pendingTarget = manualPendingTarget(tracked);
      const pendingSite = state.pendingTab && pendingTarget && await siteAccess(saved, pendingTarget) ?
        state.pendingTab.origin : undefined;
      let toolbarAccounts: string[] | undefined;
      const toolbarEpoch = toolbarTarget && siteEpoch(saved, toolbarTarget.origin);
      if (state.expiresAt && toolbarTarget && toolbarEpoch) {
        toolbarAccounts = await vault<string[]>({ type: 'toolbar-accounts', origin: toolbarTarget.origin,
          epoch: toolbarEpoch }, binding, { ...toolbarTarget, epoch: toolbarEpoch }, panelId)
          .catch(() => undefined);
      }
      return { binding, toolbarTarget, toolbarAccounts, expiresAt: state.expiresAt, pendingSite } satisfies PopupState;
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
    case 'lock': {
      authorizationRev++;
      const cutoff = Date.now();
      try {
        return await vault({ type: 'lock' }, binding);
      } finally {
        await resetLoginSession(binding?.bindingId, cutoff).catch(() => undefined);
      }
    }
    case 'unlock': {
      const resume = message.hintId ? await resolveHint(saved, message.hintId) : null;
      if ((resume && !resume.save && (!message.fillId || message.fillId !== resume.selectedItemId)) ||
          (message.fillId && (!resume || resume.save))) throw new Error('账号选择已变化，请重新操作');
      await verifyBinding(binding);
      if (requestAuthorization !== authorizationRev) throw new Error('密匣授权状态已变化，请重新解锁');
      const state = await vault({ type: 'unlock', password: message.password, duration: message.duration }, binding, undefined, panelId);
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
        } else {
          const login = await trackedLogin(resume.target.tabId);
          if (!login || (resume.browser ? login.hintId : login.manualSaveHintId) !== message.hintId) {
            throw new Error('原提示已关闭，请重新操作');
          }
          const view = await vault<HintView>({ type: 'hint-view', hintId: message.hintId }, binding);
          if (view.kind === 'save' && view.action === 'none') {
            await discardLogin(login, saved);
            return state;
          }
          const tab = await chrome.tabs.get(login.source.tabId);
          await chrome.windows.update(tab.windowId, { focused: true });
          if (resume.browser) await presentBrowserHint(saved, login, login.autoPresented === false || !!login.saveOfferLocation, true);
          else await presentSavePrompt(saved, login, message.hintId, true, undefined, true);
        }
      }
      return state;
    }
    case 'check-connection':
    case 'items':
    case 'detail': {
      await verifyBinding(binding);
      const value = await vault(message, binding, undefined, panelId);
      await verifyBinding(binding);
      if (requestAuthorization !== authorizationRev) throw new Error('密匣授权状态已变化');
      return value;
    }
    case 'toolbar-field':
    case 'toolbar-fill': {
      const manual = message.type === 'toolbar-fill' ? message.manual : undefined;
      const field = message.type === 'toolbar-field' ? message.field : manual?.field;
      if ((field !== undefined && field !== 'account' && field !== 'password') ||
          (manual && (!manual.formId || !manual.recordVersion || !secureOrigin(manual.sourceOrigin)))) {
        throw new Error('请确认要填充的字段和密码条目来源');
      }
      const tab = await activeTab();
      const { tabId, documentId, origin, topOrigin } = message.target;
      const access = tab?.id === tabId && secureOrigin(tab.url) === (topOrigin ?? origin) ? await siteAccess(saved, message.target) : null;
      if (!access) {
        throw new Error('原登录页面已变化，请重新打开扩展');
      }
      if (field) await verifyToolbarFocus(saved, access.document);
      await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, files: ['content.js'] }).catch(() => {
        throw new Error('原登录页面已变化，请重新打开扩展');
      });
      const target = { ...access.document, formId: '' };
      const formId = manual?.formId ?? await notify<string | null>(target, { type: 'form-target', field });
      if (!formId) throw new Error('无法确认登录表单，请先聚焦用户名或密码框');
      if (requestAuthorization !== authorizationRev) throw new Error('密匣授权状态已变化，请重新填充');
      if (message.type === 'toolbar-field') return { ...target, formId };
      return fill(saved, { ...target, formId }, message.itemId, access.epoch, undefined, false, undefined, manual);
    }
    case 'open-pending': {
      const active = await activeTab();
      if (active?.id === undefined) throw new Error('没有当前登录页面');
      const state = await vault<{ pendingTab?: { tabId: number; origin: string } }>({ type: 'state', tabId: active.id }, binding);
      const next = state.pendingTab;
      const login = next && await trackedLogin(next.tabId);
      const target = manualPendingTarget(login);
      if (!next || !login || !target || !await siteAccess(saved, target)) {
        throw new Error('没有可保存的登录信息');
      }
      const tab = await chrome.tabs.get(next.tabId);
      if (secureOrigin(tab.url) !== (target.frameId ? target.topOrigin : target.origin)) throw new Error('登录页面已变化');
      await chrome.tabs.update(next.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      if (login.result && login.hintId) await presentBrowserHint(saved, login, true);
      else if (target === paypalManualDestination(login)) {
        if (login.result || paypalManualOpenings.has(login)) throw new Error('正在准备保存提示，请重新打开密匣');
        paypalManualOpenings.add(login);
        let mounted = false;
        try {
          await verifySite(await verifyBinding(binding), target, login.epoch);
          if (!await paypalManualLocation(login, target)) throw new Error('待保存登录已失效');
          const hintId = await vault<string | null>({ type: 'hint-pending', target, epoch: login.epoch,
            manual: true, submissionId: login.id }, binding);
          if (!hintId) throw new Error('没有可保存的登录信息');
          if (!await paypalManualLocation(login, target)) throw new Error('当前页面尚未准备好，请重新打开密匣');
          if (await trackedLogin(target.tabId) !== login || login.destination !== target) {
            throw new Error('待保存登录已失效');
          }
          await presentManualSaveHint(saved, login, hintId);
          mounted = promptHintId(login) === hintId;
          if (mounted) {
            login.paypalManualHintId = hintId;
            await rememberLogin(login).catch(() => undefined);
          }
        } finally {
          paypalManualOpenings.delete(login);
          if (!mounted && currentPayPalVerifiedReturn(login) && !login.result) void inspectNavigation(login).catch(() => undefined);
        }
      } else if (target === login.destination) await confirmLogin(saved, login, target, true);
      else await notify(login.source, { type: 'pending-open', manual: true });
      return null;
    }
  }
}

function manualPendingTarget(login: TrackedLogin | undefined): Omit<Target, 'formId'> | undefined {
  if (login?.hintId && login.result) return login.result;
  if (login?.unmarkedLogin) return;
  if (login && !login.attempt && !login.result) {
    const paypal = paypalManualDestination(login);
    if (paypal) return paypal;
  }
  if (login?.staged && login.onlyForFallback && login.completed && !login.result && login.destination) return login.destination;
  return manualPendingInSource(login) ? login.source : undefined;
}

async function manualSaveAvailable(target: Target, submissionId?: string) {
  const login = await trackedLogin(target.tabId);
  if (!login || login.id !== submissionId) return false;
  if (manualPendingInSource(login) && login.source.documentId === target.documentId) return true;
  return !!await paypalManualLocation(login, target);
}

async function presentManualSaveHint(saved: VaultPolicy, login: TrackedLogin, hintId: string) {
  if (await trackedLogin(login.source.tabId) !== login || login.result) throw new Error('待保存登录已失效');
  login.manualSaveHintId = hintId;
  await presentSavePrompt(saved, login, hintId, true);
}

async function checkSavePromptCandidate(saved: VaultPolicy, login: TrackedLogin, hintId: string, known?: HintTarget, active = true) {
  if (login.result && login.hintId === hintId) return checkBrowserResult(saved, login, active);
  const hint = known ?? await vault<HintTarget>({ type: 'hint-target', hintId }, saved.binding);
  if (hint.browser || !hint.save || hint.submissionId !== login.id || hint.target.tabId !== login.source.tabId ||
      login.result || login.manualSaveHintId !== hintId ||
      !await manualSaveAvailable(hint.target, hint.submissionId)) throw new Error('待保存登录已失效');
  await verifySite(saved, hint.target, hint.epoch);
  await verifyTarget(hint.target, false);
  const tab = await chrome.tabs.get(hint.target.tabId);
  if (!tab.active || await trackedLogin(hint.target.tabId) !== login || login.result || login.manualSaveHintId !== hintId) {
    throw new Error('待保存登录页面已变化');
  }
  return tab;
}

async function paypalManualLocation(login: TrackedLogin, target: Omit<Target, 'formId'>) {
  const paypal = paypalManualDestination(login);
  const expected = login.destinationLocation;
  if (!paypal || !expected || paypal.documentId !== target.documentId || paypal.origin !== target.origin || login.attempt) return;
  const tab = await chrome.tabs.get(target.tabId);
  const actual = await resultLocation(tab.url ?? '');
  const fingerprint = navigationFingerprint(tab.url ?? '');
  if (!tab.active || !fingerprint || !actual || actual.parameters.length !== expected.parameters.length || !onlyRemovedQuery(expected, actual)) return;
  if (await notify<boolean>({ ...target, formId: '' }, { type: 'paypal-manual-check',
    fingerprint, epoch: login.epoch }).catch(() => false) && await trackedLogin(target.tabId) === login &&
    paypalManualDestination(login) === paypal && login.destinationLocation === expected && !login.attempt) return fingerprint;
}

async function writePermission(message: WritePermission) {
  const expected = authorizationRev;
  const current = await verifyBinding(message.binding);
  const login = await trackedLogin(message.target.tabId);
  if (!login || login.id !== message.submissionId) throw new Error('待保存登录已失效');
  if (message.browser) {
    if (login.source.documentId !== message.target.documentId ||
        !sameSiteEpoch(message.epoch, login.epoch)) throw new Error('待保存登录已失效');
    if (message.saveOfferHintId !== (login.saveOfferLocation ? login.hintId : undefined) ||
        (login.saveOfferLocation && (!login.hintId || message.automatic))) throw new Error('待保存提示已变化，请重新操作');
    if (message.automatic && (await savePromptPreference(login.epoch)).blocked) throw new Error('此站点已停用密码保存');
    await checkBrowserResult(current, login, !message.automatic, message.automatic);
    if (message.automatic && login.saveOfferRetainedAfterInterruption) throw new Error('待保存的登录需要手动确认');
  } else {
    await verifyTarget(message.target, false);
    await verifySite(current, message.target, message.epoch);
    if (!await manualSaveAvailable(message.target, message.submissionId)) throw new Error('待保存登录已失效');
  }
  // The vault is waiting for this reply. Recheck the initiating UI without sending another vault request.
  if (!message.automatic) {
    const confirmation = saveConfirmations.get(login);
    if (!confirmation || confirmation.hintId !== (message.browser ? login.hintId : login.manualSaveHintId)) {
      throw new Error('原保存提示已失效');
    }
    const { hintId, sender } = confirmation;
    if (login.savePanel) {
      await verifyPanelSender(login, hintId, sender, await chrome.tabs.get(message.target.tabId));
    } else {
      const popup = login.savePromptWindow;
      if (!popup || popup.hintId !== hintId || !topHintSender(sender, hintId) || popup.id !== sender.tab?.windowId ||
          !await ownedSavePromptWindow(popup.id, hintId) || popup !== login.savePromptWindow) throw new Error('原保存提示已失效');
    }
    if (activeLogin(message.target.tabId) !== login || saveConfirmations.get(login) !== confirmation) throw new Error('原保存提示已失效');
  }
  if (login.unmarkedLogin && !login.destination && !successfulLoginRequest(login)) throw new Error('待保存登录已失效');
  if (expected !== authorizationRev) throw new Error('密匣授权状态已变化');
  return true;
}

let profileUpdates = Promise.resolve<unknown>(undefined);

function updateProfile<T>(action: () => Promise<T>) {
  const next = profileUpdates.then(action);
  profileUpdates = next.catch(() => undefined);
  return next;
}

function orderSubmission(tabId: number, action: () => Promise<unknown>) {
  const previous = submissionQueue.get(tabId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(action);
  submissionQueue.set(tabId, next);
  const release = () => {
    if (submissionQueue.get(tabId) === next) submissionQueue.delete(tabId);
  };
  void next.then(release, release);
  return next;
}

chrome.runtime.onMessage.addListener((message: ExtensionRequest | WritePermission | AccountUseTimes | VaultSessionReset, sender, respond) => {
  if (!message || sender.id !== chrome.runtime.id) return false;
  let action: Promise<unknown>;
  if ('channel' in message) {
    if (sender.url !== offscreenUrl || sender.tab) return false;
    if (message.channel === 'write-permission') action = writePermission(message);
    else if (message.channel === 'vault-session-reset') {
      authorizationRev++;
      action = resetLoginSession(message.bindingId, Date.now());
    } else if (message.channel === 'account-use-times' && Array.isArray(message.keys)) {
      action = chrome.storage.local.get(message.keys.filter((key) => typeof key === 'string' && key.startsWith('account-used:')));
    } else return false;
  } else {
    if (typeof message.type !== 'string') return false;
    const tabId = sender.tab?.id;
    if (tabId !== undefined && (message.type === 'site-input' || message.type === 'site-submit' ||
        message.type === 'site-native-top' || message.type === 'site-native-action' || message.type === 'site-failed' ||
        message.type === 'site-username')) {
      action = orderSubmission(tabId, () => handle(message, sender));
    } else {
      action = message.type === 'unbind' ? updateProfile(() => handle(message, sender)) : handle(message, sender);
    }
  }
  void action.then(
    (value) => respond({ value } satisfies Result<unknown>),
    (error: unknown) => respond({ error: error instanceof Error ? error.message : '操作失败，请重试' }),
  );
  return true;
});

const navigationQueue = new Map<number, Promise<void>>();
const navigationStarts = new Map<string, NavigationStart[]>();
const failedTopStarts = new Map<number, NavigationStart>();
const topRequests = new Map<number, { requestId: string; fingerprint: string; observedAt: number; origin: string;
  callbackFingerprint?: string; callbackSucceeded?: boolean;
  documentId?: string; method: string; redirectFingerprint?: string | null; redirectSucceeded?: boolean }[]>();
type AjaxStart = { documentId: string; tabId: number; frameId: number; origin: string; startedAt: number;
  localPost: boolean;
  method?: 'GET' | 'POST'; fingerprint?: string; submissionId?: string; outcome: RequestOutcome;
  parentPost?: { address?: string; fingerprint?: string } };
const pendingAjaxRequests = new Map<string, AjaxStart>();
const parentPostResults = new Map<string, { tabId: number; origin: string; posts: { startedAt: number; completedAt: number }[];
  timer: ReturnType<typeof setTimeout> }>();
const documentResponses = new Map<string, number>();

function navigationKey(event: { tabId: number; frameId: number }) {
  return `${event.tabId}:${event.frameId}`;
}

function rememberNavigationStarts(key: string, starts: NavigationStart[]) {
  if (starts.length) navigationStarts.set(key, starts);
  else navigationStarts.delete(key);
}

function matchesTopSubmission(login: TrackedLogin, start?: NavigationStart) {
  if (!login.source.frameId || login.destination || login.topSubmissionAt === undefined ||
      !start?.address || !start.fingerprint || login.topSubmissionAction !== start.address ||
      start.observedAt < login.topSubmissionAt || start.observedAt - login.topSubmissionAt > 2500) return false;
  const requests = (topRequests.get(login.source.tabId) ?? []).filter((request) =>
    request.fingerprint === start.fingerprint && Math.abs(request.observedAt - start.observedAt) <= 1000);
  return requests.length > 0 && requests.every((request) => request.origin === login.source.origin &&
    (request.documentId === login.source.documentId || (!request.documentId && login.uniqueSourceOrigin && login.source.origin !== login.source.topOrigin)));
}

function orderNavigation(tabId: number, handleNavigation: (login: TrackedLogin | undefined) => Promise<void>) {
  const previous = navigationQueue.get(tabId) ?? Promise.resolve();
  const next = previous.then(async () => {
    await submissionQueue.get(tabId)?.catch(() => undefined);
    await handleNavigation(await trackedLogin(tabId));
  }).catch(() => undefined);
  navigationQueue.set(tabId, next);
  void next.then(() => {
    if (navigationQueue.get(tabId) === next) navigationQueue.delete(tabId);
  });
}

const requestFilter: chrome.webRequest.RequestFilter = { urls: ['https://*/*'], types: ['xmlhttprequest', 'main_frame', 'sub_frame'] };
const ajaxFilter: chrome.webRequest.RequestFilter = { urls: requestFilter.urls, types: ['xmlhttprequest'] };
const topRequestFilter: chrome.webRequest.RequestFilter = { urls: requestFilter.urls, types: ['main_frame'] };

chrome.webRequest.onBeforeRequest.addListener((event) => {
  const origin = secureOrigin(event.initiator);
  if (!origin || event.tabId < 0 || !event.documentId ||
      (event.documentLifecycle && event.documentLifecycle !== 'active') || pendingAjaxRequests.has(event.requestId)) return;
  if (pendingAjaxRequests.size >= 1024) {
    const oldest = pendingAjaxRequests.keys().next().value;
    if (oldest !== undefined) pendingAjaxRequests.delete(oldest);
  }
  const localPost = event.method === 'POST' && secureOrigin(event.url) === origin;
  const parentPost = event.frameId === 0 && localPost
    ? { address: navigationAddress(event.url), fingerprint: navigationFingerprint(event.url) } : undefined;
  const request: AjaxStart = { tabId: event.tabId, frameId: event.frameId, documentId: event.documentId,
    origin, startedAt: event.timeStamp, method: event.method === 'GET' || event.method === 'POST' ? event.method : undefined,
    fingerprint: navigationFingerprint(event.url), outcome: 'pending', parentPost, localPost };
  pendingAjaxRequests.set(event.requestId, request);
  // Dispatch the session write from the browser callback. A worker can stop
  // before queued navigation work gets a chance to persist this request ID.
  const active = !submissionQueue.has(event.tabId) && activeLogin(event.tabId);
  if (active && bindAjaxRequest(active, event.requestId, request)) {
    void rememberAjaxStart(active).catch(() => undefined);
    return;
  }
  orderNavigation(event.tabId, async (login) => {
    if (login && bindAjaxRequest(login, event.requestId, request)) await rememberAjaxStart(login);
  });
}, ajaxFilter);

chrome.webRequest.onBeforeRedirect.addListener((event) => {
  const request = pendingAjaxRequests.get(event.requestId);
  if (secureOrigin(event.redirectUrl) === secureOrigin(event.initiator)) return;
  if (request) {
    request.parentPost = undefined;
    request.localPost = false;
  }
  orderNavigation(event.tabId, async (login) => {
    const entry = login?.ajaxRequests?.find(({ id }) => id === event.requestId);
    if (login && entry && (entry.saveOfferPost || entry.localPost)) {
      entry.localPost = false;
      entry.saveOfferPost = false;
      await rememberLogin(login);
    }
  });
}, ajaxFilter);

chrome.webRequest.onErrorOccurred.addListener((event) => {
  if (event.type === 'xmlhttprequest') completeAjaxRequest(event, 'failure');
  if (event.type === 'main_frame') {
    const request = topRequests.get(event.tabId)?.find((entry) => entry.requestId === event.requestId);
    if (request) {
      request.redirectSucceeded = false;
      request.callbackFingerprint = undefined;
    }
  }
}, requestFilter);

chrome.webRequest.onBeforeRequest.addListener((event) => {
  const origin = secureOrigin(event.initiator);
  const fingerprint = navigationFingerprint(event.url);
  if (event.tabId < 0 || !origin || !fingerprint) return;
  const observedAt = Date.now();
  const recent = (topRequests.get(event.tabId) ?? []).filter((request) => observedAt - request.observedAt < 10_000);
  if (recent.some((request) => request.requestId === event.requestId)) return;
  const requests = [...recent, { requestId: event.requestId, fingerprint, observedAt, origin, documentId: event.documentId,
    callbackFingerprint: event.method === 'POST' && secureOrigin(event.url) === origin ? fingerprint : undefined,
    method: event.method }].slice(-12);
  topRequests.set(event.tabId, requests);
  setTimeout(() => {
    if (topRequests.get(event.tabId) === requests) topRequests.delete(event.tabId);
  }, 10_000);
}, topRequestFilter);

chrome.webRequest.onBeforeRedirect.addListener((event) => {
  const request = topRequests.get(event.tabId)?.find((entry) => entry.requestId === event.requestId);
  if (!request) return;
  if (request.callbackFingerprint) {
    // Keep the existing same-origin redirect policy for every other flow.
    request.callbackSucceeded = false;
    request.callbackFingerprint = request.callbackFingerprint === navigationFingerprint(event.url) &&
      passwordOriginMatch(request.origin, secureOrigin(event.redirectUrl)) ? navigationFingerprint(event.redirectUrl) : undefined;
  }
  if (request.redirectFingerprint === null) return;
  const from = request.redirectFingerprint ?? request.fingerprint;
  request.redirectSucceeded = false;
  request.redirectFingerprint = navigationFingerprint(event.url) === from &&
    secureOrigin(event.url) === request.origin && secureOrigin(event.redirectUrl) === request.origin
    ? navigationFingerprint(event.redirectUrl) ?? null : null;
}, topRequestFilter);

chrome.webRequest.onHeadersReceived.addListener((event) => {
  const request = topRequests.get(event.tabId)?.find((entry) => entry.requestId === event.requestId);
  if (request?.callbackFingerprint && request.callbackFingerprint === navigationFingerprint(event.url)) {
    request.callbackSucceeded = event.statusCode >= 200 && event.statusCode < 300;
  }
  if (request?.redirectFingerprint && request.redirectFingerprint === navigationFingerprint(event.url)) {
    request.redirectSucceeded = event.statusCode >= 200 && event.statusCode < 300;
  }
}, topRequestFilter);

function bindAjaxRequest(login: TrackedLogin, id: string, request: AjaxStart) {
  const source = login.source;
  if (login.onlyForFallback || login.navigationOnly || (login.result && !login.unmarkedLogin) || login.destination ||
      source.tabId !== request.tabId || source.frameId !== request.frameId || source.documentId !== request.documentId ||
      source.origin !== request.origin || request.startedAt < Math.floor(login.submittedAt) ||
      (request.submissionId && request.submissionId !== login.id)) return false;
  const entries = login.ajaxRequests ??= [];
  if (entries.some((entry) => entry.id === id)) return false;
  request.submissionId = login.id;
  if (entries.length >= 32) {
    login.ajaxOverflow = true;
    return true;
  }
  entries.push({ id, startedAt: request.startedAt, method: request.method, localPost: request.localPost,
    matchesAction: !!request.fingerprint && request.fingerprint === login.signature?.actionFingerprint,
    saveOfferPost: !!request.parentPost && matchesSaveOfferPost(login, { ...request.parentPost, startedAt: request.startedAt }),
    outcome: request.outcome });
  return true;
}

// Recompute against the live set, including requests that started while
// the result or the user's confirmation was being checked.
function successfulLoginRequest(login: TrackedLogin) {
  if (login.ajaxOverflow || !login.ajaxRequests?.length || login.input || login.navigationOnly) return false;
  const method = login.signature?.formMethod;
  if (login.signature?.actionFingerprint) {
    const matched = login.ajaxRequests.filter((request) => method && request.method === method && request.matchesAction);
    return matched.length === 1 && matched[0].outcome === 'success';
  }
  if (method === 'GET' && !login.signature?.implicitMethod) return false;
  const writes = login.ajaxRequests.filter((request) => request.method !== 'GET');
  return writes.length === 1 && !!writes[0].localPost && writes[0].outcome === 'success';
}

async function rememberAjaxStart(login: TrackedLogin) {
  if (login.unmarkedLogin && login.requestSucceeded && !successfulLoginRequest(login)) {
    login.requestSucceeded = false;
    if (login.result) return discardLogin(login);
  }
  await rememberLogin(login);
}

async function applyAjaxOutcome(login: TrackedLogin) {
  await rememberLogin(login);
  if (login.ajaxOverflow || login.destination || login.result || !login.ajaxRequests?.length) return;
  const method = login.signature?.formMethod;
  const matched = login.ajaxRequests.filter((request) => method && request.method === method && request.matchesAction);
  if (!login.input && matched.some((request) => request.outcome === 'failure')) {
    await discardLogin(login);
    return;
  }
  // A submitted form without an action often posts via fetch while loading
  // unrelated resources. An input draft alone cannot distinguish a login
  // from a background POST. Keep ambiguous writes and old entries together.
  const submittedPost = !login.input && !login.navigationOnly && !login.signature?.actionFingerprint &&
    (method !== 'GET' || login.signature?.implicitMethod) &&
    login.ajaxRequests.every((entry) => entry.method === 'GET' || entry.localPost);
  const posts = submittedPost ? login.ajaxRequests.filter((entry) => entry.localPost) : [];
  const candidates = matched.length ? matched : posts.length ? posts : login.ajaxRequests;
  if (login.unmarkedLogin && !successfulLoginRequest(login)) return;
  if (!candidates.every((request) => request.outcome === 'success')) return;
  const saveOffer = ordinaryPasswordSubmission(login, true) &&
    ((!login.paypalAccount && login.source.origin !== 'https://accounts.google.com') ||
      candidates.some((request) => request.saveOfferPost)) || undefined;
  if (login.requestSucceeded && (!saveOffer || login.saveOfferRequestSucceeded)) return;
  const saved = await profile();
  if (!await validSubmitter(saved, login) || await trackedLogin(login.source.tabId) !== login || login.result || login.destination) return;
  if (login.unmarkedLogin && !successfulLoginRequest(login)) return;
  const firstCompletion = !login.requestSucceeded;
  login.saveOfferRequestSucceeded ||= saveOffer;
  login.requestSucceeded = true;
  await rememberLogin(login);
  void notify(login.source, { type: 'site-request-completed', submissionId: login.id, saveOffer }).catch(() => undefined);
  if (firstCompletion) void inspectFrameExit(saved, login).catch(() => undefined);
}

function completeAjaxRequest(event: chrome.webRequest.WebRequestDetails, outcome: RequestOutcome) {
  const origin = secureOrigin(event.initiator);
  if (!origin || !event.documentId || (event.documentLifecycle && event.documentLifecycle !== 'active')) return;
  const request = pendingAjaxRequests.get(event.requestId);
  if (request) {
    if (request.documentId !== event.documentId || request.tabId !== event.tabId ||
        request.frameId !== event.frameId || request.origin !== origin) return;
    request.outcome = outcome;
    if (secureOrigin(event.url) !== origin || event.method !== 'POST') {
      request.parentPost = undefined;
      request.localPost = false;
    }
    // Retain the start briefly for site-submit messages still being staged.
    setTimeout(() => pendingAjaxRequests.delete(event.requestId), reloadEvidenceLifetime);
  }
  orderNavigation(event.tabId, async (login) => {
    if (!login || login.source.documentId !== event.documentId || login.source.frameId !== event.frameId ||
        login.source.origin !== origin || login.destination || login.result) return;
    if (request) bindAjaxRequest(login, event.requestId, request);
    // After service-worker restart the active submission owns the only accepted IDs.
    const entry = login.ajaxRequests?.find(({ id }) => id === event.requestId);
    if (!entry) return;
    entry.outcome = outcome;
    if (event.method !== 'POST' || secureOrigin(event.url) !== origin) {
      entry.saveOfferPost = false;
      entry.localPost = false;
    }
    await applyAjaxOutcome(login);
  });
}

function matchesSaveOfferPost(login: TrackedLogin, post: { startedAt: number; address?: string; fingerprint?: string }) {
  return !!post.address && login.actions.includes(post.address) &&
    (!login.signature?.actionFingerprint || login.signature.actionFingerprint === post.fingerprint) &&
    post.startedAt >= Math.floor(login.submittedAt) && post.startedAt - login.submittedAt <= 2500;
}

chrome.webRequest.onCompleted.addListener((event) => {
  const request = pendingAjaxRequests.get(event.requestId);
  if (!event.documentId || event.tabId < 0) return;
  const documentId = event.documentId;
  if (event.type !== 'xmlhttprequest') {
    if (documentResponses.size >= 1024) return;
    documentResponses.set(documentId, event.statusCode);
    setTimeout(() => documentResponses.delete(documentId), 10_000);
    orderNavigation(event.tabId, async (login) => {
      if (login?.destination?.documentId !== documentId) return;
      login.destinationHttpStatus = event.statusCode;
      if (event.statusCode >= 400) {
        if (login.saveOfferReviewDocumentId === documentId) recordLoginTrace(event.tabId, 'save-offer-failed');
        await discardLogin(login);
      } else if (login.completed) await inspectNavigation(login);
      else if (login.saveOfferDocumentId === documentId && login.saveOfferDomReady && event.statusCode >= 200 && event.statusCode < 300) {
        void inspectNavigation(login).catch(() => undefined);
      }
    });
    return;
  }
  const succeeded = event.statusCode >= 200 && event.statusCode < 300;
  completeAjaxRequest(event, succeeded ? 'success' : 'failure');
  if (!succeeded || !request?.parentPost || request.documentId !== documentId || request.tabId !== event.tabId ||
      event.frameId !== 0 || secureOrigin(event.initiator) !== request.origin || secureOrigin(event.url) !== request.origin ||
      event.method !== 'POST' || (event.documentLifecycle && event.documentLifecycle !== 'active')) return;
  const previous = parentPostResults.get(documentId);
  if (!previous && parentPostResults.size >= 1024) {
    const oldest = parentPostResults.keys().next().value;
    if (oldest !== undefined) {
      clearTimeout(parentPostResults.get(oldest)?.timer);
      parentPostResults.delete(oldest);
    }
  }
  clearTimeout(previous?.timer);
  const completedAt = Date.now();
  const recent = previous?.posts.filter((post) => completedAt - post.completedAt <= reloadEvidenceLifetime) ?? [];
  parentPostResults.set(documentId, { tabId: event.tabId, origin: request.origin,
    posts: [...recent.slice(-31), { startedAt: request.startedAt, completedAt }],
    timer: setTimeout(() => parentPostResults.delete(documentId), HINT_TTL) });
}, requestFilter);

function matchingParentPost(login: TrackedLogin, reloadObservedAt: number) {
  const documentId = login.source.topDocumentId;
  const completed = documentId ? parentPostResults.get(documentId) : undefined;
  return completed?.tabId === login.source.tabId && completed.origin === login.source.topOrigin &&
    !!completed.posts.some((post) => post.startedAt >= Math.ceil(login.submittedAt) &&
      post.completedAt >= reloadObservedAt - 1500 && post.completedAt <= reloadObservedAt + rendererMessageGrace);
}

function deferSourceFrameCleanup(login: TrackedLogin, event: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  topStarts: NavigationStart[]) {
  const { source } = login;
  if (event.url !== 'about:blank' || !source.frameId || event.frameId !== source.frameId ||
      !source.parentDocumentId || event.parentDocumentId !== source.parentDocumentId ||
      event.transitionQualifiers.some((qualifier) => qualifier === 'forward_back' || qualifier === 'from_address_bar')) return false;
  if (login.parentReload && login.destination?.frameId === 0) return true;
  if (login.destination || login.result || login.input || login.onlyForFallback ||
      (!login.scriptSubmit && !login.requestSucceeded) || !source.topDocumentId) return false;
  const reload = reloadReports.get(source.topDocumentId);
  if (!reload || reload.source.tabId !== event.tabId || reload.source.frameId !== 0 || reload.source.origin !== source.topOrigin ||
      reload.activationAt >= Math.floor(login.submittedAt) || reload.observedAt < Math.floor(login.submittedAt)) return false;
  const expiresAt = reload.observedAt + reloadEvidenceLifetime;
  if (Date.now() >= expiresAt || !topStarts.some((start) => start.browserTime <= event.timeStamp &&
      start.observedAt >= Math.floor(login.submittedAt) && start.fingerprint === reload.fingerprint &&
      Math.abs(start.observedAt - reload.observedAt) <= 1500)) return false;
  recordLoginTrace(event.tabId, 'navigation-source-cleanup-deferred');
  setTimeout(() => orderNavigation(event.tabId, async (current) => {
    if (current === login && !login.destination && !login.result) await discardLogin(login);
  }), Math.max(0, expiresAt - Date.now()));
  return true;
}

chrome.webNavigation.onBeforeNavigate.addListener((event) => {
  const observedAt = Date.now();
  const key = navigationKey(event);
  const start = {
    address: navigationAddress(event.url), fingerprint: navigationFingerprint(event.url), browserTime: event.timeStamp, observedAt,
  };
  const recent = (navigationStarts.get(key) ?? []).filter((entry) => observedAt - entry.observedAt < 10_000);
  rememberNavigationStarts(key, [...recent.slice(-7), start]);
  setTimeout(() => rememberNavigationStarts(key, (navigationStarts.get(key) ?? []).filter((entry) => entry !== start)), 10_000);
  orderNavigation(event.tabId, async (login) => {
    if (!login || event.frameId !== (login.source.frameId ?? 0) ||
        start.observedAt < Math.floor(login.submittedAt)) return;
    if (login.manualSaveHintId) {
      withdrawSavePrompt(login, login.manualSaveHintId);
      login.manualSaveHintId = undefined;
    }
    if (!login.saveOfferLocation && login.result &&
        (login.declaredPhase !== 'authorized' || login.declaredReturned)) return discardLogin(login);
    const from = login.destination ?? login.source;
    login.attempt = { ...start, from: from.documentId };
    login.completed = false;
    if (login.saveOfferLocation) return withdrawSaveOffer(login);
    login.result = undefined;
    await rememberLogin(login);
  });
});

async function deliverWidgetReminder(tabId: number, documentId: string, origin: string, sourceEpoch: SiteEpoch, expiresAt: number) {
  const target = { tabId, documentId, frameId: 0, origin };
  // A commit can precede both the content script and the signed-in page UI.
  for (const delay of [0, 150, 350, 750, 1500, 2500]) {
    if (Date.now() + delay >= expiresAt) return recordLoginTrace(tabId, 'login-reminder-expired');
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const saved = await profile();
    if (!sameSiteEpoch(sourceEpoch, siteEpoch(saved, sourceEpoch.origin)) ||
        !await hasOrigin(sourceEpoch.origin)) return recordLoginTrace(tabId, 'result-site-unavailable');
    if ((await savePromptPreference(sourceEpoch)).blocked) return recordLoginTrace(tabId, 'save-prompt-suppressed');
    if (await trackedLogin(tabId)) return recordLoginTrace(tabId, 'login-reminder-superseded');
    const access = await siteAccess(saved, target);
    if (!access) return recordLoginTrace(tabId, 'result-site-unavailable');
    if (Date.now() >= expiresAt) return recordLoginTrace(tabId, 'login-reminder-expired');
    const state = await chrome.tabs.sendMessage(tabId, { type: 'widget-manual-reminder', sourceOrigin: sourceEpoch.origin, epoch: access.epoch, expiresAt } satisfies PageCommand,
      { documentId }).catch(() => 'unreachable');
    if (state === 'success') return recordLoginTrace(tabId, 'login-reminder-shown');
    if (state === 'failure') return recordLoginTrace(tabId, 'result-failed');
    recordLoginTrace(tabId, state === 'continue' ? 'result-awaiting-auth-evidence' : 'result-document-unreachable');
    if (state !== 'continue' && state !== 'unreachable') break;
  }
  recordLoginTrace(tabId, 'login-reminder-not-shown');
}

chrome.webNavigation.onCommitted.addListener((event) => {
  const committedAt = Date.now();
  const key = navigationKey(event);
  const starts = navigationStarts.get(key) ?? [];
  const topStarts = event.frameId > 0 ? navigationStarts.get(navigationKey({ tabId: event.tabId, frameId: 0 })) ?? [] : [];
  const committedFingerprint = navigationFingerprint(event.url);
  const committedStart = starts.filter((entry) => entry.browserTime <= event.timeStamp &&
    entry.fingerprint === committedFingerprint).at(-1);
  if (committedStart) rememberNavigationStarts(key, starts.filter((entry) => entry !== committedStart));
  const previous = usernameDocuments.get(key);
  if (!previous && event.parentDocumentId && event.frameId && usernameSteps.has(event.tabId) &&
      (event.transitionType === 'auto_subframe' || event.transitionType === 'manual_subframe') &&
      !event.transitionQualifiers.includes('forward_back')) {
    rememberUsernameArrival(event.tabId, { parentDocumentId: event.parentDocumentId, to: event.documentId,
      origin: secureOrigin(event.url), address: navigationAddress(event.url), observedAt: committedAt,
      startedAt: committedStart?.observedAt, isForm: false, manualSubframe: false, clientRedirect: false });
  }
  if (previous && previous.id !== event.documentId) {
    const prohibited = event.transitionQualifiers.some((value) => value === 'forward_back' || value === 'from_address_bar');
    const isForm = event.transitionType === 'form_submit';
    const manualSubframe = event.frameId !== 0 && event.transitionType === 'manual_subframe';
    const clientRedirect = event.transitionQualifiers.includes('client_redirect');
    const navigation = prohibited || (!isForm && !manualSubframe && !clientRedirect) ? undefined : {
      from: previous.id, to: event.documentId, origin: secureOrigin(event.url), address: navigationAddress(event.url),
      observedAt: committedAt, isForm, manualSubframe, clientRedirect,
    };
    rememberUsernameDocument(key, event.documentId);
    if (navigation?.origin) rememberUsernameArrival(event.tabId, navigation);
    else usernameArrivals.get(event.tabId)?.delete(event.documentId);
    const steps = usernameSteps.get(event.tabId);
    if (steps) {
      for (const [fieldKey, step] of steps) {
        if (step.next) {
          // A submit message can arrive after the destination commits. Never
          // reattach the old account when history restores that document.
          if (step.next === event.documentId && !navigation) steps.delete(fieldKey);
          continue;
        }
        if (step.source.documentId !== previous.id && step.source.parentDocumentId !== previous.id &&
            step.source.topDocumentId !== previous.id) continue;
        const next = usernameDestination(step, navigation);
        if (next) step.next = next;
        else steps.delete(fieldKey);
      }
      if (!steps.size) usernameSteps.delete(event.tabId);
    }
  }
  orderNavigation(event.tabId, async (initialLogin) => {
    let login = initialLogin;
    const origin = secureOrigin(event.url);
    const address = navigationAddress(event.url);
    const serverRedirect = event.transitionQualifiers.includes('server_redirect');
    const browserInitiated = event.transitionQualifiers.some((qualifier) =>
      qualifier === 'from_address_bar' || qualifier === 'forward_back');
    let reloadStart: NavigationStart | undefined;
    let reloadRejection: string | undefined;
    function canMoveParentResult(candidate: TrackedLogin) {
      const { source, result } = candidate;
      const callback = !!candidate.childEntry && event.transitionType === 'form_submit' && !!passwordOriginMatch(source.origin, origin);
      return event.frameId === 0 && !!source.frameId && (callback || origin === source.topOrigin) && !!result &&
        !candidate.destination && !candidate.declaredPhase && (callback || !candidate.presented) && result.tabId === source.tabId &&
        ((result.frameId === 0 && result.documentId === source.topDocumentId && result.origin === source.topOrigin) ||
          (result.frameId === source.frameId && result.documentId === source.documentId && result.origin === source.origin));
    }
    function traceRejection(candidate: TrackedLogin, code: string) {
      let reason = reloadRejection;
      if (!reason && (!origin || !event.documentId)) reason = 'navigation-commit-unavailable';
      if (!reason && event.frameId === 0 && candidate.source.frameId && origin !== candidate.source.topOrigin) {
        reason = 'navigation-top-origin-changed';
      }
      if (!reason && (candidate.destination || candidate.declaredPhase || candidate.result)) reason = 'navigation-with-prior-result';
      if (reason) recordLoginTrace(event.tabId, reason);
      recordLoginTrace(event.tabId, code);
    }
    function declaredKey(candidate: TrackedLogin) {
      const from = candidate.destination ?? candidate.source;
      const fingerprint = (startFor(candidate) ?? candidate.attempt)?.fingerprint;
      return fingerprint && declaredNavigationKey(from.documentId, candidate.destination ? undefined : candidate.id, fingerprint);
    }
    function reportFor(candidate: TrackedLogin) {
      const from = candidate.destination ?? candidate.source;
      const parent = !candidate.destination && event.frameId === 0 && from.frameId !== 0;
      const documentId = parent ? candidate.source.topDocumentId : from.documentId;
      const observed = documentId && navigationReports.get(documentId);
      const directAttempt = observed && !parent && !candidate.destination && !candidate.declaredAuth &&
        !candidate.paypalDeveloper && !candidate.paypalAccount && !observed.challenge && observed.submissionId === candidate.id &&
        observed.observedAt >= Math.floor(candidate.submittedAt) && candidate.attempt?.from === documentId &&
        candidate.attempt.fingerprint === observed.fingerprint;
      return observed && (directAttempt || Date.now() - observed.observedAt < 10_000) &&
        (!observed.paypalCodeSubmit || observed.paypalCodeSubmissionId === candidate.id) &&
        (!observed.paypalVerificationReturn ||
          (candidate.paypalDeveloper && !!candidate.destination && isPayPalDeveloperDashboard(observed.address)) ||
          (candidate.paypalAccount && (isPayPalAccountDashboard(observed.address) ||
            (observed.submissionId === candidate.id && isPayPalAuthenticationPage(observed.address))))) &&
        observed.source.tabId === event.tabId && observed.source.frameId === event.frameId &&
        observed.source.origin === (parent ? candidate.source.topOrigin : from.origin) &&
        observed.submissionId === (parent || candidate.destination ? undefined : candidate.id)
        ? observed : undefined;
    }
    function startFor(candidate: TrackedLogin) {
      const current = starts.filter((entry) => entry.browserTime <= event.timeStamp &&
        entry.observedAt >= Math.floor(candidate.submittedAt) && committedAt - entry.observedAt < 10_000);
      // A slow response can outlive the tab's recent-start cache. Only the original
      // frame's still-pending, document-bound start can stand in for that cache.
      const bound = candidate.attempt;
      if (!starts.length && !candidate.destination && !candidate.declaredAuth && !candidate.paypalDeveloper && !candidate.paypalAccount &&
          event.frameId === (candidate.source.frameId ?? 0) && bound?.from === candidate.source.documentId &&
          bound.browserTime <= event.timeStamp && bound.observedAt >= Math.floor(candidate.submittedAt) && bound.fingerprint &&
          (bound.fingerprint === committedFingerprint || serverRedirect && (bound.fingerprint === reportFor(candidate)?.fingerprint ||
            !!bound.address && candidate.actions.includes(bound.address)))) return bound;
      if (event.transitionQualifiers.includes('server_redirect')) {
        const report = reportFor(candidate);
        const matching = current.filter((entry) => report
          ? entry.fingerprint === report.fingerprint && Math.abs(report.observedAt - entry.observedAt) <= 1000
          : !hasOlderStart(candidate) && !!entry.address && candidate.actions.includes(entry.address));
        if (matching.length) return matching.at(-1);
      }
      return current.filter((entry) => entry.fingerprint === committedFingerprint).at(-1);
    }
    function hasOlderStart(candidate: TrackedLogin) {
      return starts.some((entry) => entry.browserTime <= event.timeStamp &&
        entry.observedAt < Math.floor(candidate.submittedAt) && committedAt - entry.observedAt < 10_000);
    }
    function paypalManualStartFor(candidate: TrackedLogin) {
      const from = paypalManualDestination(candidate);
      if (!from || browserInitiated || !committedFingerprint || event.frameId !== 0 || origin !== from.origin ||
          !isPayPalManualVerification(candidate.destinationLocation?.address) ||
          (!isPayPalManualVerification(address) && !isPayPalAccountDashboard(address)) ||
          !(event.transitionType === 'form_submit' || (event.transitionType === 'link' &&
            event.transitionQualifiers.includes('client_redirect')))) return;
      const requests = topRequests.get(event.tabId) ?? [];
      const matches = starts.filter((start) => start.browserTime <= event.timeStamp &&
        start.observedAt >= Math.max(Math.floor(candidate.submittedAt), candidate.destinationStartedAt ?? 0) &&
        committedAt - start.observedAt < 10_000 && !!start.fingerprint &&
        (isPayPalManualVerification(start.address) || isPayPalAccountDashboard(start.address)) &&
        requests.filter((request) => request.fingerprint === start.fingerprint && request.origin === from.origin &&
          (!request.documentId || request.documentId === from.documentId) && Math.abs(request.observedAt - start.observedAt) <= 1000 &&
          (event.transitionType !== 'form_submit' || request.method === 'POST' || request.method === 'GET') &&
          (serverRedirect ? request.redirectSucceeded && request.redirectFingerprint === committedFingerprint
            : start.fingerprint === committedFingerprint)).length === 1);
      if (matches.length === 1) return matches[0];
    }
    function identifyReload(candidate: TrackedLogin, timelyStart: NavigationStart | undefined, sourceFrame: boolean, parentFrame: boolean) {
      if (candidate.destination || candidate.declaredPhase || (!sourceFrame && !parentFrame)) return;
      const reloadDocument = parentFrame ? candidate.source.topDocumentId : candidate.source.documentId;
      const reload = reloadDocument ? reloadReports.get(reloadDocument) : undefined;
      if (!reload) return 'renderer-reload-report-unavailable';
      if (reload.source.tabId !== event.tabId || (!parentFrame && reload.submissionId !== candidate.id) ||
          reload.observedAt < Math.floor(candidate.submittedAt)) return 'renderer-reload-submission-mismatch';
      if (parentFrame && reload.activationAt >= Math.floor(candidate.submittedAt)) return 'renderer-reload-parent-interacted';
      if (parentFrame && !candidate.requestSucceeded &&
          (candidate.input || (!candidate.scriptSubmit && event.transitionType !== 'reload') ||
            (reload.observedAt - candidate.submittedAt > 10_000 && !(candidate.scriptSubmit && matchingParentPost(candidate, reload.observedAt))))) {
        return 'renderer-reload-submission-unconfirmed';
      }
      // A renderer reload initiated by the callback can commit as a link/client redirect.
      const rendererReload = event.transitionType === 'reload' ||
        (event.transitionType === 'link' && event.transitionQualifiers.includes('client_redirect'));
      if (!rendererReload || browserInitiated) return 'renderer-reload-transition-unmatched';
      const matchesReloadStart = (start: NavigationStart) => start.fingerprint === reload.fingerprint &&
        Math.abs(reload.observedAt - start.observedAt) <= 1500;
      if (event.frameId === 0 && serverRedirect) {
        if (!parentFrame && (candidate.input || origin !== candidate.source.origin || reload.activationAt > candidate.submittedAt)) {
          return 'renderer-reload-submission-unconfirmed';
        }
        const matching = starts.filter((start) => start.browserTime <= event.timeStamp &&
          start.observedAt >= Math.floor(candidate.submittedAt) && matchesReloadStart(start));
        if (matching.length !== 1) return 'renderer-reload-start-unmatched';
        const start = matching[0];
        const redirects = topRequests.get(event.tabId)?.filter((request) => request.origin === reload.source.origin &&
          (!request.documentId || request.documentId === reload.source.documentId) &&
          request.fingerprint === start.fingerprint && Math.abs(request.observedAt - start.observedAt) <= 1000);
        if (redirects?.length !== 1 || !redirects[0].redirectSucceeded ||
            redirects[0].redirectFingerprint !== committedFingerprint) return 'renderer-reload-redirect-unmatched';
        reloadStart = start;
        return;
      }
      if (!timelyStart || !matchesReloadStart(timelyStart)) return 'renderer-reload-start-unmatched';
      if (reload.fingerprint !== committedFingerprint) return 'renderer-reload-address-unmatched';
      reloadStart = timelyStart;
    }
    function parentRequestMatches(report: NavigationReport, start?: NavigationStart) {
      if (event.frameId !== 0 || event.transitionType !== 'form_submit' || browserInitiated ||
          !start || report.fingerprint !== start.fingerprint ||
          Math.abs(report.observedAt - start.observedAt) > 1000 || !committedFingerprint ||
          (!serverRedirect && start.fingerprint !== committedFingerprint)) return false;
      const requests = (topRequests.get(event.tabId) ?? []).filter((request) =>
        request.fingerprint === start.fingerprint && Math.abs(request.observedAt - start.observedAt) <= 1000);
      const request = requests[0];
      return requests.length === 1 && request.origin === report.source.origin &&
        (!request.documentId || request.documentId === report.source.documentId) &&
        request.callbackSucceeded && request.callbackFingerprint === committedFingerprint;
    }
    function parentPostMatches(candidate: TrackedLogin, start?: NavigationStart) {
      const report = reportFor(candidate);
      if (!candidate.childEntry || candidate.destination || candidate.input || candidate.generatedPassword ||
          candidate.onlyForFallback || !report?.parentPost || report.parentPost.childEntry !== candidate.childEntry ||
          report.parentPost.activationAt >= Math.floor(candidate.submittedAt) ||
          report.observedAt < Math.floor(candidate.submittedAt) || candidate.source.origin !== report.source.origin) return false;
      const widget = report.parentPost.widget;
      if (candidate.widgetSubmission || widget) {
        if (!candidate.widgetSubmission || widget?.submissionId !== candidate.id ||
            widget.submittedAt !== Math.floor(candidate.submittedAt) || !sameSiteEpoch(widget.epoch, candidate.epoch) ||
            !origin || !passwordOriginMatch(candidate.source.origin, origin) ||
            (origin !== candidate.source.origin && !serverRedirect) ||
            committedAt - widget.submittedAt >= HINT_TTL) return false;
      }
      return parentRequestMatches(report, start);
    }
    function transitionFor(candidate?: TrackedLogin) {
      reloadStart = undefined;
      reloadRejection = undefined;
      if (!candidate || (candidate.result && !canMoveParentResult(candidate)) || candidate.source.documentId === event.documentId) return;
      if (candidate.paypalDeveloper && !isPayPalDeveloperDashboard(address) &&
          (!isPayPalAuthenticationPage(address) || isPayPalDeveloperDashboard(candidate.destinationLocation?.address))) return;
      if (candidate.paypalAccount && (candidate.input || (!isPayPalAccountDashboard(address) &&
          !(ordinaryPasswordSubmission(candidate) && !candidate.destination && event.frameId === 0 &&
            origin === candidate.source.origin) &&
          (!isPayPalAuthenticationPage(address) || isPayPalAccountDashboard(candidate.destinationLocation?.address))))) return;
      const timelyStart = startFor(candidate);
      if (candidate.widgetSubmission || reportFor(candidate)?.parentPost) {
        return parentPostMatches(candidate, timelyStart) ? 'parent-post' : undefined;
      }
      const sourceFrame = event.frameId === (candidate.source.frameId ?? 0);
      const parentFrame = event.frameId === 0 && !sourceFrame && origin === candidate.source.topOrigin;
      // A gesture in an unowned widget is not a native top submission.
      // Don't promote it (or a plain draft) on unrelated host navigation.
      if (parentFrame && candidate.source.parentFrameId === 0 && candidate.source.origin === origin &&
          !candidate.signature?.formMethod && (candidate.childEntry || candidate.input) && !candidate.requestSucceeded) return;
      reloadRejection = identifyReload(candidate, timelyStart, sourceFrame, parentFrame);
      if (reloadStart) return 'renderer-reload';
      if (candidate.result) return;
      if (starts.length && !timelyStart) return paypalManualStartFor(candidate) ? 'paypal-manual' : undefined;
      if (!sourceFrame) {
        if (event.frameId === 0 && matchesTopSubmission(candidate, timelyStart) &&
            linkedTransition(candidate, event, committedAt, undefined, timelyStart) === 'form') return 'form';
        if (parentFrame && !candidate.destination &&
            linkedTransition(candidate, event, committedAt, reportFor(candidate), timelyStart) === 'script') return 'script';
        return;
      }
      const declared = linkedDeclaredTransition(candidate, event, committedAt, timelyStart);
      const key = declared && declaredKey(candidate);
      if (declared || candidate.declaredPhase) return key && !abortedDeclaredNavigations.has(key) ? declared : undefined;
      return linkedTransition(candidate, event, committedAt, reportFor(candidate), timelyStart) ??
        (paypalManualStartFor(candidate) ? 'paypal-manual' : undefined);
    }
    // This tab's navigation queue may finish an older document after a later login has staged.
    if (login && committedAt < Math.floor(login.submittedAt)) return;
    if (login?.saveOfferLocation && event.frameId === 0 && login.result?.documentId !== event.documentId &&
        committedAt >= Math.floor(login.submittedAt)) {
      await withdrawSaveOffer(login);
      if (await trackedLogin(event.tabId) !== login) return;
    }
    let transition = transitionFor(login);
    if ((!transition || login?.input || login?.destination) && origin && event.documentId &&
        (!login || ((event.frameId === (login.source.frameId ?? 0) || event.frameId === 0) &&
          (!login.result || canMoveParentResult(login)))) &&
        !browserInitiated) {
      // Browser events and renderer messages can reach the worker in either order.
      const wait = committedAt + rendererMessageGrace - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      await submissionQueue.get(event.tabId)?.catch(() => undefined);
      login = await trackedLogin(event.tabId);
      if (login && committedAt < Math.floor(login.submittedAt)) return;
      transition = transitionFor(login);
    }
    if (!login) {
      if (event.frameId === 0 && previous && origin && serverRedirect) {
        const report = navigationReports.get(previous.id);
        const reminder = report?.parentPost?.widget;
        if (report && reminder && reminder.submissionId === undefined && report.source.tabId === event.tabId &&
            passwordOriginMatch(report.source.origin, origin) &&
            committedAt - reminder.submittedAt < HINT_TTL &&
            starts.some((start) => start.browserTime <= event.timeStamp && start.observedAt >= reminder.submittedAt &&
              parentRequestMatches(report, start))) {
          navigationReports.delete(previous.id);
          void deliverWidgetReminder(event.tabId, event.documentId, origin, reminder.epoch, reminder.submittedAt + HINT_TTL)
            .catch(() => recordLoginTrace(event.tabId, 'login-reminder-not-shown'));
          return;
        }
        if (reminder) recordLoginTrace(event.tabId, 'navigation-association-rejected');
      }
      if (event.frameId === 0) recordLoginTrace(event.tabId, 'navigation-without-candidate');
      return;
    }
    if (login.source.documentId === event.documentId) return;
    if (!transition && deferSourceFrameCleanup(login, event, topStarts)) return;
    const olderNavigation = committedStart ? committedStart.observedAt < Math.floor(login.submittedAt) :
      event.transitionQualifiers.includes('server_redirect') && hasOlderStart(login);
    if (!transition && olderNavigation &&
        starts.some((entry) => entry !== committedStart && entry.observedAt >= Math.floor(login.submittedAt))) return;
    if (event.frameId !== (login.source.frameId ?? 0) && !(transition && event.frameId === 0)) {
      if (event.frameId === 0 && login.source.topDocumentId !== event.documentId) {
        traceRejection(login, 'navigation-association-rejected');
        await discardLogin(login);
      }
      return;
    }
    if (!origin || !event.documentId || !transition || (login.result && !canMoveParentResult(login))) {
      traceRejection(login, 'navigation-association-rejected');
      return discardLogin(login);
    }
    const location = await resultLocation(event.url);
    if (await trackedLogin(event.tabId) !== login) return;
    if (login.result && !canMoveParentResult(login)) return;
    transition = transitionFor(login);
    if (!transition) {
      traceRejection(login, 'navigation-association-lost');
      return discardLogin(login);
    }
    const acceptedStart = transition === 'renderer-reload' ? reloadStart :
      transition === 'paypal-manual' ? paypalManualStartFor(login) : startFor(login);
    if (acceptedStart && acceptedStart !== committedStart) {
      rememberNavigationStarts(key, (navigationStarts.get(key) ?? []).filter((entry) => entry !== acceptedStart));
    }
    const report = transition === 'parent-post' || transition === 'script' || (transition === 'form' && (login.destination || login.paypalAccount))
      ? reportFor(login) : undefined;
    if (report) {
      const { documentId } = report.source;
      navigationReports.delete(documentId);
      settleNavigationReport(`${documentId}:${report.observationId}`, login);
    }
    const offerFrom = login.destination ?? login.source;
    const sameOriginReview = !browserInitiated && ordinaryPasswordSubmission(login) && event.frameId === 0 &&
      origin === login.source.origin && offerFrom.origin === origin &&
      (!login.destination || login.saveOfferReviewDocumentId === offerFrom.documentId || login.saveOfferDocumentId === offerFrom.documentId) &&
      (transition === 'form' || (transition === 'script' && !login.navigationOnly));
    const sameOriginOffer = sameOriginReview &&
      (!login.destination || login.saveOfferDocumentId === offerFrom.documentId) && acceptedStart?.address &&
      secureOrigin(acceptedStart.address) === origin && (transition === 'form' || (transition === 'script' && !login.navigationOnly && !!report));
    const submittedForm = login.unmarkedLogin && !login.destination && transition === 'form' &&
      login.signature?.formMethod === 'POST' && !!login.signature.actionFingerprint &&
      login.signature.actionFingerprint === acceptedStart?.fingerprint;
    const matchingRequests = sameOriginOffer && acceptedStart && (serverRedirect || submittedForm) ? (topRequests.get(event.tabId) ?? []).filter((request) =>
      request.fingerprint === acceptedStart.fingerprint && request.origin === origin &&
      (!request.documentId || request.documentId === offerFrom.documentId) &&
      Math.abs(request.observedAt - acceptedStart.observedAt) <= 1000) : [];
    const linkedRedirect = !serverRedirect || (matchingRequests.length === 1 &&
      matchingRequests[0].redirectFingerprint === committedFingerprint);
    login.saveOfferReviewDocumentId = sameOriginReview ? event.documentId : undefined;
    login.saveOfferDocumentId = location && sameOriginOffer && linkedRedirect ? event.documentId : undefined;
    login.verifiedFormPostDocumentId = submittedForm && matchingRequests.length === 1 &&
      matchingRequests[0].method === 'POST' && (!serverRedirect || matchingRequests[0].redirectSucceeded === true) &&
      event.documentId !== login.source.documentId ? login.saveOfferDocumentId : undefined;
    login.saveOfferDomReady = false;
    if (transition === 'declared-service') login.declaredPhase = 'service';
    else if (transition === 'declared-authorized') login.declaredPhase = 'authorized';
    else if (transition === 'declared-return') {
      login.declaredReturned = true;
      login.declaredReturnFromDocumentId = login.destination?.documentId;
    }
    if (transition.startsWith('declared-')) {
      const key = declaredKey(login);
      if (key) (login.declaredNavigationKeys ??= []).push(key);
    }
    login.requireAuthentication ||= transition.startsWith('declared-');
    if (login.paypalAccount) {
      login.paypalAccountRedirect = false;
      login.paypalVerifiedReturn = undefined;
      if (transition === 'paypal-manual' || report?.paypalCodeSubmit) login.paypalManualOnly = true;
      if (transition === 'form' && serverRedirect && event.frameId === 0 && isPayPalAccountDashboard(address) &&
          acceptedStart?.fingerprint && isPayPalAuthenticationPage(acceptedStart.address)) {
        const from = login.destination ?? login.source;
        const requests = topRequests.get(event.tabId)?.filter((request) => request.fingerprint === acceptedStart.fingerprint &&
          request.origin === from.origin && (!request.documentId || request.documentId === from.documentId) &&
          Math.abs(request.observedAt - acceptedStart.observedAt) <= 1000);
        login.paypalAccountRedirect = requests?.length === 1 && requests[0].method === 'POST' &&
          requests[0].redirectFingerprint === committedFingerprint && requests[0].redirectSucceeded === true;
      }
      if (location && report?.paypalCodeSubmit && report.paypalCodeSubmissionId === login.id &&
          acceptedStart?.fingerprint === report.fingerprint && isPayPalManualVerification(login.destinationLocation?.address) &&
          isPayPalAccountDashboard(address) &&
          ((transition === 'form' && login.paypalAccountRedirect) ||
            (transition === 'script' && !serverRedirect && report.paypalVerificationReturn && report.fingerprint === committedFingerprint))) {
        login.paypalVerifiedReturn = { documentId: event.documentId, location,
          sourceDocumentId: report.source.documentId, observationId: report.observationId };
      }
    }
    login.parentPost = transition === 'parent-post';
    login.parentReload = login.parentPost || transition === 'renderer-reload' && event.frameId === 0 && !!login.source.frameId;
    if (login.parentReload) {
      if (login.result) recordLoginTrace(event.tabId, 'parent-reload-result-transferred');
      login.result = undefined;
      login.frameExit = false;
    }
    login.destination = { tabId: event.tabId, documentId: event.documentId, origin, frameId: event.frameId,
      topOrigin: login.source.topOrigin, topDocumentId: login.source.topDocumentId };
    login.destinationStartedAt = acceptedStart?.observedAt ?? committedAt;
    login.destinationLocation = location;
    login.destinationHttpStatus = documentResponses.get(event.documentId);
    recordLoginTrace(event.tabId, transition === 'form' ? 'navigation-form-associated' :
      transition === 'script' ? 'navigation-script-associated' : transition);
    if (sameOriginReview && !login.saveOfferDocumentId) recordLoginTrace(event.tabId, 'save-offer-link-unproven');
    login.completed = false;
    login.attempt = undefined;
    await rememberLogin(login);
  });
});

chrome.webNavigation.onDOMContentLoaded.addListener((event) => {
  if (event.frameId !== 0 || event.documentLifecycle !== 'active') return;
  orderNavigation(event.tabId, async (login) => {
    if (!login || login.attempt || login.completed || login.saveOfferDocumentId !== event.documentId ||
        login.destination?.documentId !== event.documentId || login.destination.origin !== secureOrigin(event.url)) return;
    login.saveOfferDomReady = true;
    login.destinationHttpStatus ??= documentResponses.get(event.documentId);
    await rememberLogin(login);
    recordLoginTrace(event.tabId, 'save-offer-dom-ready');
    void inspectNavigation(login).catch(() => undefined);
  });
});

chrome.webNavigation.onCompleted.addListener((event) => {
  orderNavigation(event.tabId, async (login) => {
    if (!login || (login.declaredPhase && login.attempt)) return;
    if (login.destination?.documentId !== event.documentId) {
      if (login.parentReload && login.completed && event.frameId > 0 &&
          (navigationAddress(event.url) === login.sourceAddress || login.uniqueSourceOrigin && secureOrigin(event.url) === login.source.origin)) {
        void inspectNavigation(login).catch(() => undefined);
      }
      return;
    }
    login.completed = true;
    login.destinationHttpStatus ??= documentResponses.get(event.documentId);
    await rememberLogin(login);
    void inspectNavigation(login).catch(() => undefined);
  });
});

function sameDocumentNavigation(event: chrome.webNavigation.WebNavigationTransitionCallbackDetails, history = false) {
  const observedAt = Date.now();
  orderNavigation(event.tabId, async (login) => {
    const rendererNavigation = !event.transitionQualifiers.includes('forward_back') &&
      !event.transitionQualifiers.includes('from_address_bar');
    const paypalAccountHistory = history && event.frameId === 0 && rendererNavigation &&
      isPayPalAccountDashboard(navigationAddress(event.url));
    if (paypalAccountHistory && (!login || (login.paypalAccount && !login.destination && !login.result))) {
      // The browser can report the history entry before the renderer's submit message reaches us.
      const wait = observedAt + rendererMessageGrace - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      await submissionQueue.get(event.tabId)?.catch(() => undefined);
      login = await trackedLogin(event.tabId);
    }
    if (login && observedAt < Math.floor(login.submittedAt)) return;
    if (login && !rendererNavigation && (login.source.documentId === event.documentId ||
        saveOfferReviewTarget(login)?.documentId === event.documentId)) {
      return discardLogin(login);
    }
    if (login?.saveOfferLocation && login.result?.documentId === event.documentId) {
      const location = rendererNavigation ? await resultLocation(event.url) : undefined;
      if (await trackedLogin(event.tabId) !== login) return;
      if (!location || secureOrigin(event.url) !== login.source.origin) return discardLogin(login);
      if (!sameOfferLocation(login.saveOfferLocation, location)) {
        await withdrawSaveOffer(login);
        if (await trackedLogin(event.tabId) !== login) return;
        if (login.destination?.documentId === event.documentId) login.destinationLocation = location;
        else login.sourceRouteChanged = true;
        await rememberLogin(login);
      }
      return;
    }
    if (login && (login.result?.documentId === event.documentId ||
        ((login.declaredPhase || login.parentPost) && login.destination?.documentId === event.documentId))) {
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
      if (login.manualSaveHintId && !login.destination) {
        withdrawSavePrompt(login, login.manualSaveHintId);
        login.manualSaveHintId = undefined;
      }
      await rememberLogin(login);
    }
    if (login?.source.documentId === event.documentId && rendererNavigation) {
      if (login.paypalAccount && !login.input && !login.destination && paypalAccountHistory) {
        const location = await resultLocation(event.url);
        if (!location || await trackedLogin(event.tabId) !== login || login.destination) return;
        login.destination = login.source;
        login.destinationLocation = location;
        login.completed = true;
        await rememberLogin(login);
        await notify(login.source, { type: 'site-route', submissionId: login.id, url: event.url, history }).catch(() => undefined);
        void inspectNavigation(login).catch(() => undefined);
        return;
      }
      void notify(login.source, { type: 'site-route', submissionId: login.id, url: event.url, history }).catch(() => undefined);
    }
    if (login?.destination?.documentId === event.documentId) {
      const address = navigationAddress(event.url);
      if (login.paypalAccount && (!rendererNavigation ||
          (!isPayPalManualVerification(address) && !isPayPalAccountDashboard(address)))) return discardLogin(login);
      if (login.manualSaveHintId) {
        withdrawSavePrompt(login, login.manualSaveHintId);
        login.manualSaveHintId = undefined;
      }
      const location = await resultLocation(event.url);
      if (login.paypalVerifiedReturn && !onlyRemovedQuery(login.destinationLocation, location)) login.paypalVerifiedReturn = undefined;
      login.destinationLocation = location;
      await rememberLogin(login);
      void inspectNavigation(login).catch(() => undefined);
    }
  });
}
chrome.webNavigation.onHistoryStateUpdated.addListener((event) => sameDocumentNavigation(event, true));
chrome.webNavigation.onReferenceFragmentUpdated.addListener((event) => sameDocumentNavigation(event));

chrome.webNavigation.onErrorOccurred.addListener((event) => {
  const key = navigationKey(event);
  const starts = navigationStarts.get(key) ?? [];
  const fingerprint = navigationFingerprint(event.url);
  const start = starts.find((entry) => entry.browserTime <= event.timeStamp && entry.fingerprint === fingerprint);
  if (!start && (event.frameId !== 0 || !event.documentId)) return;
  if (start) rememberNavigationStarts(key, starts.filter((entry) => entry !== start));
  if (start && event.frameId === 0) {
    failedTopStarts.set(event.tabId, start);
    setTimeout(() => {
      if (failedTopStarts.get(event.tabId) === start) failedTopStarts.delete(event.tabId);
    }, 2500);
  }
  orderNavigation(event.tabId, async (login) => {
    if (login && event.frameId === 0 && !login.attempt && !login.completed && login.destination &&
        event.documentId === login.destination.documentId && secureOrigin(event.url) === login.destination.origin &&
        (event.documentId === login.saveOfferDocumentId || event.documentId === login.saveOfferReviewDocumentId)) {
      recordLoginTrace(event.tabId, 'save-offer-failed');
      await discardLogin(login);
    } else if (login && start && ((login.attempt?.browserTime === start.browserTime && event.frameId === (login.source.frameId ?? 0)) ||
        (event.frameId === 0 && matchesTopSubmission(login, start)))) {
      recordLoginTrace(event.tabId, 'navigation-failed');
      await discardLogin(login);
    }
  });
});

function showActiveLogin(tabId: number) {
  void trackedLogin(tabId).then(async (login) => {
    if (login?.hintId && !login.presented && (!login.saveOfferLocation || login.autoPresented !== false)) {
      await presentBrowserHint(await profile(), login, !login.saveOfferLocation && login.autoPresented === false);
    }
    if (!login) {
      await restoreToolbar(tabId);
      const expired = await forgetExpiredLogin(tabId);
      if (expired) withdrawSavePrompt(expired);
    }
  }).catch(() => undefined);
}

function expireLogin(login: TrackedLogin) {
  const remaining = loginExpiresAt(login) - Date.now();
  if (remaining > 0) setTimeout(() => expireLogin(login), remaining);
  else void discardLogin(login).catch(() => undefined);
}

void loginTabs().then(async (tabs) => {
  for (const tabId of tabs) {
    const login = await trackedLogin(tabId);
    if (login) expireLogin(login);
    else {
      const expired = await forgetExpiredLogin(tabId);
      if (expired) withdrawSavePrompt(expired);
      if (expired) await restoreToolbar(tabId).catch(() => undefined);
    }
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
  usernameArrivals.delete(tabId);
  for (const key of usernameDocuments.keys()) {
    if (key.startsWith(`${tabId}:`)) usernameDocuments.delete(key);
  }
  failedTopStarts.delete(tabId);
  topRequests.delete(tabId);
  void orderSubmission(tabId, async () => {
    const { binding } = await profile();
    const login = await trackedLogin(tabId) ?? await forgetExpiredLogin(tabId);
    await forgetLogin(tabId);
    if (login) withdrawSavePrompt(login);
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

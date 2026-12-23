import { flutterLoginFields, flutterRegion, flutterRegionFields, watchFlutterSemantics } from './flutter-login';
import { activeInput, authenticationVisible, focusedElement, formExited, hasAutocomplete, label, nativeFields, observePasswordTypeChange, oneTimeCode, possibleUsername,
  shadowRootOf, standaloneUsernameInput, unownedControls, unownedFields, unownedRegion, visible, visibleControl, visibleCredentialRegions,
  visibleLoginPasswords, visibleLoginUsernames, visibleText, visibleVerificationInputs } from './login-fields';
import type { CredentialFields, ParseMode } from './login-fields';
import { isPayPalAccountDashboard, isPayPalAccountLogin, isPayPalAuthenticationPage, readDeclaredAuth } from './declared-auth';
import { savePanelUrl } from './save-panel';
import { ask, HINT_TTL, INPUT_TTL, isPayPalDeveloperDashboard, MINIMUM_GENERATED_PASSWORD_LENGTH, navigationAddress, navigationFingerprint,
  loginCandidateState, paypalAccountFingerprint, sameSiteEpoch, textFingerprint, USERNAME_TTL,
  validLoginCredentials, validPreviousUsername } from './protocol';
import type { WidgetAttempt, Credentials, HintQuery, HintState, LoginPageTraceCode, LoginSignature, ManualFillField, NavigationEvidence, PageCommand, ResultInterruption, SaveOfferState, SiteEpoch } from './protocol';

// The same-origin parent can consult the focused frame in the extension's
// isolated world. Never put the marker in DOM attributes or page messages.
const widgetAttempt = Symbol.for('secret-box.widget-attempt');
type WidgetWindow = Window & { [widgetAttempt]?: (form: HTMLFormElement, fingerprint: string) => WidgetAttempt | undefined };

type LoginRegion = 'native' | 'flutter' | 'unowned';
type SuggestionTrigger = 'click' | 'edit' | 'arrow' | 'autofocus';
type InputChange = 'edit' | 'autofill' | 'script' | 'clear';
const maximumSuggestionLength = 1000;
const loginDialogSelector = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], [popover]';
const actionButtonSelector = 'button, input:is([type="button"], [type="submit"], [type="image"]), [role="button"]';
const loginSections = 'section, article, aside, nav, main';
const navigation = (window as Window & { navigation?: EventTarget & { currentEntry: { id: string } | null } }).navigation;
const nodeIdentities = new WeakMap<Node, string>();

interface LoginTarget extends CredentialFields {
  id: string;
  url: string;
  navigationEntry?: string;
  routeRevision: number;
  region: Element | ShadowRoot;
  kind: LoginRegion;
  mode: ParseMode;
}

interface Hint {
  id: string;
  host: HTMLDivElement;
  shadow: ShadowRoot;
  iframe: HTMLIFrameElement;
  epoch: SiteEpoch;
  ready?: boolean;
  heldUntil?: number;
  target?: LoginTarget;
  anchor?: HTMLInputElement;
  query?: HintQuery;
  hasSuggestions?: boolean;
  expiresAt?: number;
}

interface SavePanel {
  id: string;
  host: HTMLDivElement;
  iframe: HTMLIFrameElement;
  height: number;
  timer: number;
  ready: (shown: boolean) => void;
}

interface Submission {
  unmarkedLogin?: boolean;
  previousWidgetFailure?: boolean;
  id: string;
  epoch: SiteEpoch;
  target: LoginTarget;
  staged: Promise<boolean>;
  root: Document | ShadowRoot;
  previousFailures: Map<Element, string>;
  previousOfferFailures?: Map<Element, string>;
  previousPayPalCompletion?: ReadonlySet<string>;
  previousVerification: ReadonlySet<HTMLInputElement>;
  verificationReported?: boolean;
  previousPasswords: ReadonlySet<HTMLInputElement>;
  input: boolean;
  submittedAt: number;
  expiresAt: number;
  activeField: HTMLInputElement;
  requestSucceeded?: boolean;
  pendingRoute?: string;
  sameDocumentNavigation?: boolean;
  autofill?: boolean;
  navigationOnly?: boolean;
  changeCleared?: boolean;
  disappeared: boolean;
  succeeded: boolean;
  confirmationRequested?: boolean;
  generatedPassword?: boolean;
  saveOfferRequested?: boolean;
  saveOfferRequestSucceeded?: boolean;
  saveOfferInterrupted?: boolean;
  customSubmitGesture?: boolean;
  previouslyAuthenticated?: boolean;
}

type UsernameCandidate = { account: string; expiresAt: number; marked?: boolean };

function submissionForm(current: Submission) {
  return current.target.region;
}

function passwordChange(fields: CredentialFields) {
  return !!fields.newPassword && (!!fields.password || !fields.account);
}

function passwordInputs(fields: CredentialFields) {
  return [fields.password, fields.newPassword, fields.confirmation];
}

function submitControl(element: Element | null) {
  return (element instanceof HTMLButtonElement && element.type === 'submit' ||
      element instanceof HTMLInputElement && ['submit', 'image'].includes(element.type)) ? element : null;
}

function scriptLoginLink(element: Element | null): element is HTMLAnchorElement {
  return element instanceof HTMLAnchorElement && /^javascript:/iu.test(element.href) &&
    /^(?:log\s*in|sign\s*in|continue(?: with password)?|weiter|继续使用密码|使用密码继续|登\s*[录錄入])$/iu.test(label(element)) && visibleControl(element);
}

function eventInput(event: Event): HTMLInputElement | null {
  const subject = event.composedPath()[0];
  if (subject instanceof HTMLInputElement) return subject;
  const shadow = subject instanceof Element && shadowRootOf(subject);
  return shadow ? activeInput(shadow) : null;
}

function fieldName(input: HTMLInputElement | null | undefined) {
  return input?.name || input?.id || undefined;
}

function nodeId(node?: Node | null) {
  if (!node) return undefined;
  let id = nodeIdentities.get(node);
  if (!id) {
    id = crypto.randomUUID();
    nodeIdentities.set(node, id);
  }
  return id;
}

function credentialControls(region: Element | ShadowRoot) {
  return region instanceof HTMLFormElement
    ? Array.from(region.elements).filter((field): field is HTMLInputElement => field instanceof HTMLInputElement)
    : unownedControls(region);
}

function matchesSignature(region: Element | ShadowRoot, signature: LoginSignature, reloadedChild = false) {
  const form = region instanceof HTMLFormElement ? region : null;
  if (form?.getAttribute('action') && (signature.actionFingerprint
    ? navigationFingerprint(form.action) === signature.actionFingerprint
    : signature.action && navigationAddress(form.action) === signature.action)) return true;
  const controls = credentialControls(region);
  if (signature.passwordField && signature.accountField &&
      controls.some((field) => fieldName(field) === signature.passwordField) &&
      controls.some((field) => fieldName(field) === signature.accountField)) return true;
  if (reloadedChild && signature.newPasswordField && controls.some((field) =>
    field.type === 'password' && visible(field) && fieldName(field) === signature.newPasswordField) &&
    (!signature.accountField || controls.some((field) => fieldName(field) === signature.accountField))) return true;
  const accountHash = signature.accountHash;
  if (!accountHash) return false;
  return controls.some((field) => !!field.value && field.value.length <= 4096 &&
    textFingerprint(field.value) === accountHash);
}

function sameFormIdentity(region: Element | ShadowRoot, signature: LoginSignature) {
  if (!signature.formId || nodeIdentities.get(region) !== signature.formId ||
      (!signature.accountId && !signature.passwordId)) return false;
  const controls = credentialControls(region);
  return [signature.accountId, signature.passwordId].every((id) =>
    !id || controls.some((field) => nodeIdentities.get(field) === id));
}

function changeFieldsEmpty(region: Element | ShadowRoot, signature: LoginSignature) {
  const names = signature.changePasswordFields;
  if (names) {
    return !credentialControls(region).some((field) => {
      const name = fieldName(field);
      return !!field.value && (name === names.fresh || (!!name && (name === names.current || name === names.confirmation)));
    });
  }
  const fields = region instanceof HTMLFormElement ? nativeFields(region) : unownedFields(region);
  return !!fields?.newPassword && passwordInputs(fields).every((field) => !field?.value);
}

const signedInStatus = /^(?:signed in|logged in|you are (?:signed|logged) in|已登录|您已登录)[.!。！]?$/iu;
const successfulAuthentication = /^(?:login successful|sign[ -]in successful|authentication successful|you (?:are|have) (?:now |successfully )(?:signed|logged) in|you have (?:signed|logged) in successfully|登录成功|已成功登录)[.!。！]?$/iu;
const signedOutStatus = /^(?:(?:you are )?(?:signed out|logged out|not signed in|not logged in)|未登录|您尚未登录|您未登录|已退出登录)[.!。！]?$/iu;
const reportedFailureText = /\b(?:access denied|login failed|sign[ -](?:in|up) failed|registration failed|authentication failed|invalid credentials|incorrect password)\b|登录失败|注册失败|认证失败|访问被拒绝|密码错误/iu;
const loginFailureStatus = new RegExp(`^(?:${reportedFailureText.source})(?=$|[\\s\\p{P}])`, reportedFailureText.flags);
const issueVerificationCode = /^(?:resend(?: code)?|send(?: (?:a new|another))? code|重新发送(?:验证码)?|发送验证码)$/iu;
const verificationFailureStatus = /^(?:(?:incorrect|invalid|expired) (?:verification |security )?code|(?:the )?code (?:you entered )?(?:is (?:incorrect|invalid)|has expired)|verification failed|验证码(?:不正确|无效|错误|已过期))(?:$|[.!。！])/iu;
const oauthErrors = new Set(['invalid_request', 'unauthorized_client', 'access_denied', 'unsupported_response_type',
  'invalid_scope', 'server_error', 'temporarily_unavailable']);

const statusSelector = 'h1, [role="status"], [role="alert"], [aria-live]';
const headingSelector = 'h1, h2, h3, h4, h5, h6, [role="heading"]';
const failureStatusSelector = `${statusSelector}, ${headingSelector}`;

function failureReportText(element: Element) {
  if (element instanceof HTMLTitleElement) return element.textContent?.trim() ?? '';
  if (!visibleControl(element)) return '';
  const text = visibleText(element);
  if (!element.matches(headingSelector)) return text;
  const labelledBy = element.ariaLabelledByElements?.map((label) => label.textContent ?? '').join(' ').trim();
  const name = (labelledBy || element.getAttribute('aria-label') || '').trim().replace(/\s+/gu, ' ');
  if (loginFailureStatus.test(name)) return name;
  // A secondary heading can also introduce help or account settings on a successful page.
  return element.matches(statusSelector) || loginFailureStatus.test(text) ? text : '';
}

function authenticationStatus(pattern: RegExp) {
  return Array.from(document.querySelectorAll(statusSelector)).some((element) =>
    pattern.test(visibleText(element)));
}

function pageReportsAuthentication() {
  return authenticationVisible() || authenticationStatus(successfulAuthentication) || authenticationStatus(signedInStatus);
}

function paypalCompletionLabels() {
  return Array.from(visibleFailures(document, successfulAuthentication).values(), (text) =>
    text.toLowerCase().replace(/[.!。！]$/u, ''));
}

function visibleFailures(root: Document | ShadowRoot, pattern = loginFailureStatus) {
  const selector = pattern === loginFailureStatus ? failureStatusSelector : statusSelector;
  const statuses = Array.from(document.querySelectorAll(selector));
  if (root !== document) statuses.push(...root.querySelectorAll(selector));
  const failures = new Map<Element, string>();
  for (const status of statuses) {
    const text = pattern === loginFailureStatus ? failureReportText(status) : visibleText(status);
    if (pattern.test(text)) failures.set(status, text);
  }
  return failures;
}

function reportsNewFailure(previous: Map<Element, string>, current: Map<Element, string>) {
  for (const [status, text] of previous) {
    if (current.get(status) !== text) previous.delete(status);
  }
  return Array.from(current).some(([status, text]) => previous.get(status) !== text);
}

function reportsLoginFailure(submission: Submission) {
  return reportsNewFailure(submission.previousFailures, visibleFailures(submission.root));
}

function verificationPending(previous?: ReadonlySet<HTMLInputElement>) {
  return visibleVerificationInputs().some((field) => !previous?.has(field));
}

function navigationHttpStatus(httpStatus?: number) {
  const entry = performance.getEntriesByType('navigation')[0];
  return httpStatus ?? (entry && 'responseStatus' in entry ? Number(entry.responseStatus) : 0);
}

function reportedAuthenticationFailure() {
  return Array.from(document.querySelectorAll(`title, ${headingSelector}, [role="alert"]`)).some((element) =>
    reportedFailureText.test(failureReportText(element)));
}

function saveOfferFailures(root: Document | ShadowRoot) {
  const selector = `title, ${failureStatusSelector}`;
  const statuses = Array.from(document.querySelectorAll(selector));
  if (root !== document) statuses.push(...root.querySelectorAll(selector));
  const failures = new Map<Element, string>();
  for (const status of statuses) {
    const value = failureReportText(status);
    if (signedOutStatus.test(value) || loginFailureStatus.test(value) || reportedFailureText.test(value)) failures.set(status, value);
  }
  return failures;
}

function paypalManualExplicitFailure(httpStatus?: number) {
  return navigationHttpStatus(httpStatus) >= 400 || authenticationStatus(signedOutStatus) ||
    authenticationStatus(loginFailureStatus) || reportedAuthenticationFailure();
}

function navigationResult(sameDocumentSuccess = false, signature?: LoginSignature, authenticatedResult?: boolean,
  httpStatus?: number, previousVerification?: ReadonlySet<HTMLInputElement>): NavigationEvidence {
  const url = new URL(location.href);
  if (navigationHttpStatus(httpStatus) >= 400) return { state: 'failure' };
  const declaredFlow = authenticatedResult !== undefined;
  const fragment = new URLSearchParams(url.hash.slice(1));
  const oauthError = url.searchParams.get('error') ?? fragment.get('error');
  if (signature && oauthError && oauthErrors.has(oauthError)) return { state: 'failure' };
  if (declaredFlow && (url.searchParams.has('error') || fragment.has('error') || reportedAuthenticationFailure())) {
    return { state: 'failure' };
  }
  const oauthCallback = declaredFlow && url.searchParams.has('state') &&
    (url.searchParams.has('code') || url.searchParams.has('authorization_code'));
  if (((declaredFlow || signature) && verificationPending(previousVerification)) || (oauthCallback && !authenticatedResult) ||
      (!sameDocumentSuccess && document.readyState !== 'complete')) return { state: 'continue' };
  if (sameDocumentSuccess) return { state: 'success' };
  for (const region of visibleCredentialRegions()) {
    if (signature && !matchesSignature(region, signature)) continue;
    if (signature && sameFormIdentity(region, signature)) return { state: 'continue' };
    if (signature?.changePassword && changeFieldsEmpty(region, signature)) continue;
    return { state: 'failure' };
  }
  return { state: declaredFlow && (!authenticatedResult || visibleLoginPasswords().length > 0) ? 'continue' : 'success' };
}

function expectedQueryValues(actual: URL, expected: URL, name: string) {
  const required = expected.searchParams.getAll(name);
  const received = actual.searchParams.getAll(name);
  return received.length === required.length && required.every((value, index) => value === received[index]);
}

function matchesNavigationDeclaration(declared: string, actual: URL) {
  const address = navigationAddress(declared);
  if (!address || address !== navigationAddress(actual.href)) return false;
  const expected = new URL(declared);
  return (!expected.hash || expected.hash === actual.hash) &&
    [...new Set(expected.searchParams.keys())].every((name) => expectedQueryValues(actual, expected, name));
}

function formAction(form: HTMLFormElement, submitter?: Element | null, declaredOnly = false) {
  if ((submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) &&
      submitter.hasAttribute('formaction')) return submitter.formAction;
  return !declaredOnly || form.hasAttribute('action') ? form.action : undefined;
}

function formMethod(form: HTMLFormElement, submitter?: Element | null) {
  const method = (submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) &&
    submitter.hasAttribute('formmethod') ? submitter.formMethod : form.method;
  return method === 'get' ? 'GET' : method === 'post' ? 'POST' : undefined;
}

function targetsMainFrame(form: HTMLFormElement, submitter?: HTMLElement | null) {
  const destination = (submitter?.getAttribute('formtarget') ?? form.getAttribute('target') ??
    form.ownerDocument.querySelector('base[target]')?.getAttribute('target'))?.toLowerCase();
  return window.top !== window && (destination === '_top' ||
    (destination === '_parent' && window.parent === window.top));
}

function controlForm(element: Element) {
  if (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) return element.form;
  return element.closest('form');
}

function runtimeCall<T>(call: (runtime: typeof chrome.runtime, id: string) => T): T | undefined {
  try {
    const runtime = chrome.runtime;
    const id = runtime?.id;
    if (!id) return;
    return call(runtime, id);
  } catch (error) {
    // A reload can invalidate the context after the ID check, even across frames.
    if (typeof error === 'object' && error !== null && 'message' in error &&
        error.message === 'Extension context invalidated.') return;
    throw error;
  }
}

function panelMounted({ host, iframe }: SavePanel) {
  return host.parentElement === document.documentElement && iframe.isConnected && !!iframe.contentWindow;
}

function panelVisible(panel: SavePanel) {
  const { host, iframe, height } = panel;
  if (!height || document.visibilityState !== 'visible' || !panelMounted(panel)) return false;
  const viewport = document.compatMode === 'BackCompat' ? document.body : document.documentElement;
  const rect = host.getBoundingClientRect();
  if (!viewport || rect.width < 1 || rect.height < 1 ||
      Math.abs(rect.top - 16) > 1 || Math.abs(viewport.clientWidth - rect.right - 16) > 1 ||
      Math.abs(rect.width - Math.min(360, viewport.clientWidth - 32)) > 1 ||
      Math.abs(rect.height - Math.min(height, viewport.clientHeight - 32)) > 1) return false;
  for (const element of [document.documentElement, host, iframe]) {
    const style = getComputedStyle(element);
    if (element.inert || style.visibility !== 'visible' || style.opacity !== '1' ||
        style.filter !== 'none' || style.clipPath !== 'none' || style.maskImage !== 'none') return false;
  }
  // Closed shadow descendants are retargeted to the host in the outer document.
  const frame = iframe.getBoundingClientRect();
  for (const x of [0.1, 0.5, 0.9]) {
    for (const y of [0.1, 0.5, 0.9]) {
      if (document.elementFromPoint(frame.left + x * frame.width, frame.top + y * frame.height) !== host) return false;
    }
  }
  return true;
}

async function checkPanelVisibility(panel: SavePanel) {
  // Some browsers conservatively mark animated elements as obscured.
  await Promise.all(panel.iframe.getAnimations().map((animation) => animation.finished));
  if (!panelVisible(panel)) return false;
  // Hit testing alone misses overlays with pointer-events:none. Take a fresh
  // browser visibility sample for each action, then recheck the live host.
  if (!('trackVisibility' in IntersectionObserver.prototype)) return true;
  const visible = await new Promise<boolean>((resolve) => {
    const options = { trackVisibility: true, delay: 100, threshold: 1 };
    const observer = new IntersectionObserver(([entry]) => {
      finish(entry.intersectionRatio >= 0.999 && 'isVisible' in entry && entry.isVisible === true);
    }, options);
    const timer = setTimeout(() => finish(false), 700);
    function finish(result: boolean) {
      clearTimeout(timer);
      observer.disconnect();
      resolve(result);
    }
    observer.observe(panel.iframe);
  });
  return visible && panelVisible(panel);
}

function attach() {
  const baseURL = runtimeCall((runtime) => {
    const url = runtime.getURL('');
    runtime.onMessage.addListener(onMessage);
    return url;
  });
  if (!baseURL) return;
  const extensionOrigin = baseURL.replace(/\/$/u, '');

  function directLoginFrame() {
    return window.parent !== window && window.top === window.parent && !!window.frameElement &&
      parent.location.origin === location.origin;
  }

  // A same-origin frame can advance before the document's own handler returns.
  const interactionRoot: GlobalEventHandlers = directLoginFrame() ? window : document;

  function traceWidget() {
    if (Date.now() < traceUntil && window.parent !== window) {
      tracePage(directLoginFrame() ? 'login-widget-recognized' : 'login-widget-parent-mismatch');
    }
  }

  type ParentBinding = { form: HTMLFormElement; fingerprint: string; entry: string; expiresAt: number };
  // Only the current interaction owns the callback. A SPA may reuse its region.
  type SplitWidget = { region: Element | ShadowRoot; binding: ParentBinding; password?: HTMLInputElement; step?: typeof widgetStep };
  let splitWidget: SplitWidget | undefined;

  // Bind only an unambiguous same-origin callback. Never inspect its payload.
  function parentBinding(): ParentBinding | undefined {
    if (!directLoginFrame()) return;
    const entry = navigation?.currentEntry?.id;
    const forms = Array.from(parent.document.forms).filter((form) =>
      formMethod(form) === 'POST' && form.action.startsWith(location.origin + '/') &&
      !Array.from(form.elements).some((element) => visibleControl(element)));
    if (!entry || forms.length !== 1) return;
    const fingerprint = navigationFingerprint(forms[0].action);
    if (fingerprint) return { form: forms[0], fingerprint, entry, expiresAt: Date.now() + USERNAME_TTL };
  }

  const widgetWindow = window as WidgetWindow;
  let attemptObserver: MutationObserver | undefined;
  let attemptTimer: number | undefined;
  function clearWidgetAttempt(reason: 'login-attempt-invalidated' | 'login-attempt-expired' | 'login-attempt-consumed' = 'login-attempt-invalidated') {
    if (widgetWindow[widgetAttempt]) tracePage(reason);
    delete widgetWindow[widgetAttempt];
    splitWidget = undefined;
    attemptObserver?.disconnect();
    attemptObserver = undefined;
    clearTimeout(attemptTimer);
    attemptTimer = undefined;
  }

  function widgetFailed() {
    return reportedAuthenticationFailure() || visibleFailures(document).size > 0 ||
      authenticationStatus(signedOutStatus) || authenticationStatus(verificationFailureStatus) ||
      authenticationStatus(/(?:password (?:is |was )?(?:incorrect|invalid|wrong)|wrong password|密码(?:不正确|有误))/iu);
  }

  // A failed attempt owns its password and callback. Only the account step
  // can survive, bound to the same control and the original deadline.
  function prepareWidgetRetry() {
    const widget = splitWidget;
    const step = widget?.step;
    clearWidgetAttempt();
    if (!step || !widget || step.expiresAt <= Date.now() || !step.region.isConnected) return;
    widgetStep = step;
    step.timer = window.setTimeout(clearWidgetStep, step.expiresAt - Date.now());
    splitWidget = widget;
  }

  // The parent consumes the focused widget's gesture before either document unloads.
  // A trusted candidate must also match its exact submission, even on a retry in the same widget.
  function watchWidgetAttempt(attempt: WidgetAttempt, widget: SplitWidget) {
    clearWidgetAttempt();
    splitWidget = widget;
    const { binding } = widget;
    tracePage('login-attempt-created');
    widgetWindow[widgetAttempt] = (form, fingerprint) => {
      const expired = Date.now() - attempt.submittedAt >= HINT_TTL;
      const valid = !expired && directLoginFrame() && binding.entry === navigation?.currentEntry?.id &&
        binding.form === form && binding.fingerprint === fingerprint && sameSiteEpoch(attempt.epoch, monitoring) &&
        (!widget.step || (widget.step.user.value.trim() === widget.step.account &&
          !unownedControls(widget.region).some((field) => field !== widget.step?.user && hasAutocomplete(field, 'username')))) &&
        !widgetFailed() && attempt.submissionId === submission?.id;
      clearWidgetAttempt(expired ? 'login-attempt-expired' : valid ? 'login-attempt-consumed' : 'login-attempt-invalidated');
      if (valid) return attempt;
    };
    attemptTimer = window.setTimeout(() => clearWidgetAttempt('login-attempt-expired'), HINT_TTL);
    if (!attempt.submissionId) {
      attemptObserver = new MutationObserver(() => {
        if (widgetFailed()) clearWidgetAttempt();
      });
      attemptObserver.observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
    }
  }

  let reminded = false;
  function showWidgetReminder(sourceOrigin: string) {
    if (reminded || !document.body) return;
    reminded = true;
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const box = document.createElement('aside');
    box.setAttribute('aria-label', '密匣');
    box.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;max-width:min(320px,80vw);' +
      'background:white;color:#202124;padding:16px;border:1px solid #dadce0;border-radius:12px;' +
      'font:14px/1.6 system-ui;box-shadow:0 6px 24px #0002';
    const text = document.createElement('div');
    text.setAttribute('role', 'status');
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.textContent = '关闭';
    closeButton.style.cssText = 'display:block;margin:10px 0 0 auto;padding:4px 12px;cursor:pointer';
    closeButton.onclick = () => host.remove();
    box.append(text, closeButton);
    root.append(box);
    document.body.append(host);
    text.textContent = '密匣未能核实自动填充的来源。要保存这次登录，请在密匣应用中手动添加 ' + new URL(sourceOrigin).host + ' 的账号和密码。';
    window.addEventListener('pagehide', () => host.remove(), { once: true });
  }

  const authenticationAddress = window.top === window ? navigationAddress(location.href) : undefined;
  const paypalAuthenticationPage = isPayPalAuthenticationPage(authenticationAddress);
  let paypalDashboard: { accountHash?: string; stepUpNeeded: boolean } | undefined;
  if (isPayPalDeveloperDashboard(authenticationAddress)) {
    // The dashboard removes its server data when the client hydrates.
    const observer = new MutationObserver(readDashboardAccount);
    function readDashboardAccount() {
      const data = document.getElementById('server-data');
      const text = data instanceof HTMLScriptElement ? data.textContent : undefined;
      if (!text || text.length > 1_048_576) return;
      try {
        const { user, stepUpNeeded } = JSON.parse(text) as { user?: { email?: unknown }; stepUpNeeded?: unknown };
        paypalDashboard = { accountHash: typeof user?.email === 'string' ? paypalAccountFingerprint(user.email) : undefined,
          stepUpNeeded: stepUpNeeded === true };
        observer.disconnect();
      } catch {
        // The parser can still be adding text to the script element.
      }
    }
    if (document.readyState === 'loading') {
      observer.observe(document, { childList: true, subtree: true, characterData: true });
      document.addEventListener('DOMContentLoaded', () => {
        readDashboardAccount();
        observer.disconnect();
      }, { once: true });
    }
    readDashboardAccount();
  }
  let traceUntil = 0;
  const reportedTraceCodes = new Set<LoginPageTraceCode>();
  function tracePage(code: LoginPageTraceCode) {
    if (Date.now() >= traceUntil || reportedTraceCodes.has(code)) return;
    reportedTraceCodes.add(code);
    void ask({ type: 'site-login-trace', code }).catch(() => undefined);
  }
  function enableTrace(until: number) {
    if (traceUntil !== until) reportedTraceCodes.clear();
    traceUntil = until;
    traceWidget();
  }

  const regions = new WeakMap<Element | ShadowRoot, LoginTarget>();
  const savingRegions = new WeakMap<Element | ShadowRoot, LoginTarget>();
  let userEdited = new WeakSet<HTMLInputElement>();
  let editValues = new WeakMap<HTMLInputElement, string>();
  let filledValues = new WeakMap<HTMLInputElement, string>();
  const savedFills = new WeakMap<Element | ShadowRoot, {
    itemId: string; account: string; password: string; accountField: HTMLInputElement | null; passwordField: HTMLInputElement;
  }>();
  let fillObservations = new WeakMap<HTMLInputElement, 'recorded' | 'ineligible'>();
  type FillStep = 'username' | 'password';
  type NativeFill = {
    field: HTMLInputElement; target: LoginTarget; parent: Element | null; section: Element | null; button?: Element;
    nonce: string; digest: string; expiresAt: number; timer: number;
  };
  const nativeFills = new Map<FillStep, NativeFill>();
  let toolbarTarget: LoginTarget | undefined;
  let toolbarField: { id: string; input: HTMLInputElement; field: ManualFillField; url: string; route: number; expiresAt: number } | undefined;
  const acceptedPasswordFields = new WeakMap<Element | ShadowRoot, HTMLInputElement>();
  let hint: Hint | undefined;
  let savePanel: SavePanel | undefined;
  let submission: Submission | undefined;
  let stagedSubmission: Submission | undefined;
  const stagingSubmissions = new Set<Submission>();
  let submissionRevision = 0;
  let focusing: { target: LoginTarget; input: HTMLInputElement; epoch: SiteEpoch; prefix: string } | undefined;
  let observer: MutationObserver | undefined;
  let fieldObserver: MutationObserver | undefined;
  let fieldListeners: AbortController | undefined;
  let observedRoots = new WeakSet<Node>();
  let tracked: { input: HTMLInputElement; target: LoginTarget | null; empty: boolean; source?: InputChange } | undefined;
  let monitoring: SiteEpoch | null = null;
  let monitorRevision = -1;
  let monitorRequest = 0;
  let stopWatchingFlutter: (() => void) | undefined;
  let gestureForm: HTMLFormElement | undefined;
  let recentFormData: { form: HTMLFormElement } | undefined;
  const nativeSubmissions = new WeakMap<HTMLFormElement, { event: SubmitEvent; attempt: Submission }>();
  let queryRevision = 0;
  let clickRevision = 0;
  let flutterPress: { view: Element; before: HTMLInputElement | null; at: number } | undefined;
  let filling: { hint: Hint; input: HTMLInputElement } | undefined;
  let lastSubmittedAt = 0;
  let routeRevision = 0;
  const usernameFields = new Map<HTMLInputElement, UsernameCandidate>();
  let widgetStep: { region: Element; scope: Element; section: Element | null; user: HTMLInputElement;
    parent: Element | null; type: string; autocomplete: string;
    account: string; marked: boolean; expiresAt: number; timer: number } | undefined;
  const pendingFormResets = new Map<HTMLFormElement, { event: Event; userReset: boolean }>();
  let initialFocusChecked = false;
  let initialSuggestionRequested = false;
  let initialAutofocus: HTMLInputElement | null = null;
  let preparedAccounts = false;
  let accountPreparation: Promise<void> | undefined;
  let storedUsernames = new Set<string>();
  const generatedFields = new WeakMap<HTMLInputElement, { id: string; password: string; route: number }>();
  let automaticallyFilled = new WeakSet<HTMLInputElement>();
  let automaticFill: { id: string; target: LoginTarget; epoch: SiteEpoch; started: boolean; account?: string } | undefined;
  let activation: Event | undefined;
  let activationTrigger: EventTarget | undefined;
  let lastActivationAt = 0;
  let documentInteracted = false;
  let competingResultAction = false;
  let observedResultSubmissionId: string | undefined;
  let widgetResultReadyAt = 0;
  let paypalManualInteraction = false;
  let rejectedSubmissionId: string | undefined;
  let challengeNavigation: { form: HTMLFormElement; action: string; nativeGet: boolean;
    submitted: boolean; paypalCodeSubmit?: true; previousFailures?: Map<Element, string>; until: number } | undefined;
  let sentPayPalCodeNavigation: { observationId: string; form: HTMLFormElement; previousFailures: Map<Element, string> } | undefined;
  let paypalVerificationSeen = false;
  let paypalAccountAwaiting = false;
  let signedOutResultSeen = false;
  let resultCompletionSeen = false;
  let watchedFrameHost = false;
  let frameHostCompletion = false;
  let frameHostCompletionAt = 0;
  let stopResultObservation: (() => void) | undefined;
  let stopSaveOfferObservation: (() => void) | undefined;
  let updateSaveOffer: (() => void) | undefined;
  let lastSaveOffer: { id: string; state: SaveOfferState } | undefined;
  let saveOfferCancelled = false;

  function savingValue(input: HTMLInputElement) {
    if (paypalCodeInput(input)) return '';
    if (input.matches(':autofill')) return input.value;
    return editValues.get(input) ?? (input.value ? filledValues.get(input) ?? input.value : '');
  }

  function hasCurrentEdit(input: HTMLInputElement) {
    return userEdited.has(input) && editValues.get(input) === input.value;
  }

  function verificationCodeInput(input: HTMLInputElement) {
    return oneTimeCode(input) || paypalCodeInput(input);
  }

  function regionFields(region: Element | ShadowRoot, kind: LoginRegion, mode: ParseMode, nativeFill = false): CredentialFields | null {
    if (region instanceof HTMLFormElement && paypalCodeForm(region)) return null;
    const value = mode === 'saving' ? savingValue : undefined;
    const interaction = (field: HTMLInputElement) =>
      hasCurrentEdit(field) ? 'typed' : isAutofilled(field) ? 'filled' : undefined;
    if (kind === 'native') return region instanceof HTMLFormElement ? nativeFields(region, mode, value, interaction, storedUsernames) : null;
    if (kind === 'flutter') return region instanceof Element ? flutterRegionFields(region) : null;
    // Hidden controls can be queried for interaction before the parser requests their value.
    if (nativeFill) return unownedFields(region, mode,
      (field) => verificationCodeInput(field) ? '' : savingValue(field),
      (field) => verificationCodeInput(field) ? undefined : interaction(field), storedUsernames);
    return unownedFields(region, mode, value, interaction, storedUsernames);
  }

  function locate(region: Element | ShadowRoot, kind: LoginRegion, mode: ParseMode = 'filling', nativeFill = false): LoginTarget | null {
    const inputs = regionFields(region, kind, mode, nativeFill);
    if (!inputs) return null;
    const targets = mode === 'saving' ? savingRegions : regions;
    const known = targets.get(region);
    const url = location.href;
    const navigationEntry = navigation?.currentEntry?.id;
    if (known?.account === inputs.account && known.password === inputs.password && known.newPassword === inputs.newPassword &&
        known.confirmation === inputs.confirmation && known.onlyForFallback === inputs.onlyForFallback &&
        known.acceptsWebAuthn === inputs.acceptsWebAuthn && known.kind === kind &&
        known.url === url && known.navigationEntry === navigationEntry && known.routeRevision === routeRevision) return known;
    const target = { region, kind, mode, ...inputs, id: crypto.randomUUID(), url, navigationEntry, routeRevision };
    targets.set(region, target);
    return target;
  }

  function locateInput(input: HTMLInputElement, mode: ParseMode | 'native-fill' = 'filling') {
    const flutter = flutterRegion(input);
    if (!input.form && !flutter && input.closest('flutter-view')) return null;
    const region = input.form ?? flutter ?? unownedRegion(input);
    const target = region && locate(region, input.form ? 'native' : flutter ? 'flutter' : 'unowned',
      mode === 'native-fill' ? 'saving' : mode, mode === 'native-fill');
    return target && [target.account, target.password, target.newPassword, target.confirmation].includes(input) ? target : null;
  }

  function unchanged(target: LoginTarget) {
    if (target.url !== location.href || target.navigationEntry !== navigation?.currentEntry?.id ||
        target.routeRevision !== routeRevision) return false;
    const current = regionFields(target.region, target.kind, target.mode);
    return current?.account === target.account && current.password === target.password &&
      current.newPassword === target.newPassword && current.confirmation === target.confirmation &&
      current.onlyForFallback === target.onlyForFallback && current.acceptsWebAuthn === target.acceptsWebAuthn;
  }

  function isAutofilled(input: HTMLInputElement) {
    return input.matches(':autofill') || filledValues.get(input) === input.value;
  }

  function caretAtEnd(input: HTMLInputElement) {
    return input.selectionEnd === null ||
      (input.selectionStart === input.selectionEnd && input.selectionEnd === input.value.length);
  }

  function closeSavePanel(panel: SavePanel) {
    if (savePanel !== panel) return;
    savePanel = undefined;
    clearTimeout(panel.timer);
    panel.host.remove();
    panel.ready(false);
  }

  async function showSavePanel(hintId: string, panelId: string): Promise<boolean> {
    if (window !== window.top || !document.documentElement || document.visibilityState !== 'visible') return false;
    if (savePanel?.id === panelId) return panelVisible(savePanel);
    if (savePanel) closeSavePanel(savePanel);
    const host = document.createElement('div');
    host.style.cssText = `all:initial!important;position:fixed!important;display:block!important;
      z-index:2147483647!important;top:16px!important;right:16px!important;
      width:min(360px, 100% - 32px)!important;max-height:calc(100% - 32px)!important;
      height:1px!important;visibility:hidden!important;`;
    const shadow = host.attachShadow({ mode: 'closed' });
    const iframe = document.createElement('iframe');
    iframe.title = '密匣保存登录信息';
    iframe.src = savePanelUrl(hintId, panelId);
    iframe.style.cssText = `display:block;width:100%;height:100%;border:0;border-radius:14px;
      background:white;color-scheme:light;box-shadow:0 0 0 1px #1f243014,0 10px 32px #1f243030;`;
    shadow.appendChild(iframe);
    return new Promise<boolean>((ready) => {
      const panel: SavePanel = { id: panelId, host, iframe, height: 0, ready,
        timer: window.setTimeout(() => closeSavePanel(panel), 3000) };
      savePanel = panel;
      document.documentElement.appendChild(host);
    });
  }

  window.addEventListener('message', (event) => {
    const panel = savePanel;
    if (!panel || !event.isTrusted || event.origin !== extensionOrigin ||
        event.source !== panel.iframe.contentWindow) return;
    if (event.data?.type === 'secret-box-panel-close') {
      closeSavePanel(panel);
      return;
    }
    const height = event.data?.height;
    if (event.data?.type !== 'secret-box-panel-size' || !Number.isSafeInteger(height) || height <= 0) return;
    const first = !panel.height;
    panel.height = height;
    panel.host.style.setProperty('height', `${height}px`, 'important');
    if (!first) return;
    panel.host.style.setProperty('visibility', 'visible', 'important');
    if (!panelVisible(panel)) {
      closeSavePanel(panel);
      return;
    }
    clearTimeout(panel.timer);
    panel.ready(true);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      panel.iframe.animate([{ transform: 'translateX(10px)' }, { transform: 'none' }],
        { duration: 160, easing: 'ease-out' });
    }
  }, true);

  function close(release = true) {
    focusing = undefined;
    filling = undefined;
    if (!hint) return;
    const closing = hint;
    hint = undefined;
    closing.host.remove();
    if (release) {
      void ask({ type: 'site-close', hintId: closing.id, epoch: closing.epoch }).catch(() => undefined);
    }
  }

  function ownsFocus(current: Hint) {
    const active = activeInput(document);
    return (current.heldUntil ?? 0) > Date.now() || current.shadow.activeElement === current.iframe ||
      (filling?.hint === current && active === filling.input) ||
      (current.anchor !== undefined && active === current.anchor);
  }

  function hintTarget(formId: string, hintId: string): LoginTarget | undefined {
    const current = hint;
    if (!current || current.id !== hintId || current.target?.id !== formId ||
        (current.expiresAt ?? 0) <= Date.now() || !sameSiteEpoch(current.epoch, monitoring) ||
        !ownsFocus(current) || !unchanged(current.target)) return undefined;
    return current.target;
  }

  function position(current: Hint) {
    if (!current.anchor || !current.target || !unchanged(current.target)) {
      close();
      return;
    }
    const rect = current.anchor.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) {
      close();
      return;
    }
    const width = current.iframe.clientWidth;
    const height = current.iframe.clientHeight;
    current.host.style.setProperty('left', `${Math.max(6, Math.min(rect.left, innerWidth - width - 6))}px`, 'important');
    const top = rect.bottom + height + 8 <= innerHeight ? rect.bottom + 6 : Math.max(6, rect.top - height - 6);
    current.host.style.setProperty('top', `${top}px`, 'important');
  }

  function postHintMessage(current: Hint, message: HintQuery | { type: 'secret-box-focus'; hintId: string; last: boolean } |
    { type: 'secret-box-refresh'; hintId: string }) {
    if (!current.ready) return;
    current.iframe.contentWindow?.postMessage(message, extensionOrigin);
  }

  function sendQuery(current: Hint) {
    if (current.query) postHintMessage(current, current.query);
  }

  function queryHint(current: Hint, prefix: string) {
    if (current.query?.prefix === prefix) return;
    current.query = { type: 'secret-box-query', hintId: current.id, prefix, revision: ++queryRevision };
    current.hasSuggestions = false;
    current.host.style.setProperty('visibility', 'hidden', 'important');
    sendQuery(current);
  }

  function display(id: string, epoch: SiteEpoch, target: LoginTarget, anchor: HTMLInputElement,
    prefix: string, expiresAt: number) {
    if (!document.documentElement || hint?.id === id) return;
    const hintURL = runtimeCall((runtime) => runtime.getURL('hint.html'));
    if (!hintURL) return;
    close();
    const host = document.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;z-index:2147483647!important;display:block!important;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const iframe = document.createElement('iframe');
    iframe.title = '密匣账号列表';
    iframe.src = `${hintURL}#${id}`;
    iframe.style.cssText = `display:block;width:318px;max-width:calc(100vw - 24px);
      height:92px;border:0;border-radius:14px;background:white;box-shadow:0 12px 36px #1f243034;
      color-scheme:light;`;
    host.style.setProperty('visibility', 'hidden', 'important');
    const current: Hint = { id, host, shadow, iframe, epoch, target, anchor, expiresAt };
    shadow.appendChild(iframe);
    document.documentElement.appendChild(host);
    hint = current;
    queryHint(current, prefix);
    position(current);
  }

  async function suggest(input: HTMLInputElement, trigger: SuggestionTrigger) {
    const epoch = monitoring;
    if (accountPreparation) await accountPreparation;
    if (!sameSiteEpoch(epoch, monitoring)) return;
    if (!epoch || filling || activeInput(document) !== input ||
        document.visibilityState !== 'visible') return;
    const target = locateInput(input);
    const generate = target?.newPassword === input && !!generationFields(target);
    const acceptedPassword = target && acceptedPasswordFields.get(target.region);
    if (input.type === 'password' && acceptedPassword && input !== acceptedPassword) {
      close();
      return;
    }
    if (!target || !visible(input) || (!generate && input !== target.account && input !== target.password) || input.value.length > maximumSuggestionLength ||
        ((trigger === 'edit' || trigger === 'arrow') && !caretAtEnd(input)) ||
        (trigger === 'edit' && (!input.value || input.matches(':autofill')))) {
      close();
      return;
    }

    const showAll = (trigger === 'click' || trigger === 'autofocus') && (!userEdited.has(input) || isAutofilled(input));
    const prefix = input === target.account && !showAll ? input.value : '';
    if (trigger !== 'click' && hint && hint.target === target && hint.anchor === input &&
        (hint.expiresAt ?? 0) > Date.now()) {
      queryHint(hint, prefix);
      return;
    }
    if (focusing?.target === target && focusing.input === input) {
      focusing.prefix = prefix;
      return;
    }
    close();
    const current = { target, input, epoch, prefix };
    focusing = current;
    const expiresAt = Date.now() + HINT_TTL;
    try {
      const id = await ask<string | null>({ type: 'site-focus', formId: target.id, focusId: crypto.randomUUID(), epoch, generate });
      if (!id) return;
      if (focusing === current && activeInput(document) === input && unchanged(target) &&
          sameSiteEpoch(epoch, monitoring) && document.visibilityState === 'visible' && Date.now() < expiresAt) {
        display(id, epoch, target, input, current.prefix, expiresAt);
      } else {
        await ask({ type: 'site-close', hintId: id, epoch });
      }
    } finally {
      if (focusing === current) focusing = undefined;
    }
  }

  function clearSubmission() {
    submission = undefined;
    stagedSubmission = undefined;
    stagingSubmissions.clear();
    submissionRevision++;
    observer?.disconnect();
    observer = undefined;
  }

  function watchSubmission(current: Submission) {
    observer?.disconnect();
    submission = current;
    observer = new MutationObserver(checkSubmission);
    const options: MutationObserverInit = { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['aria-invalid', 'aria-hidden', 'aria-label', 'aria-labelledby', 'aria-disabled', 'disabled', 'hidden',
        'aria-live', 'role', 'class', 'style', 'inert', 'type', 'form', 'id', 'tabindex'] };
    observer.observe(current.root, options);
    if (current.root !== document) observer.observe(document, options);
  }

  function resumeStagedSubmission() {
    if (stagedSubmission && stagedSubmission.expiresAt > Date.now()) {
      watchSubmission(stagedSubmission);
      checkSubmission();
    } else clearSubmission();
  }

  function abandonSubmission(current: Submission) {
    const staging = stagingSubmissions.delete(current);
    if (submission === current && staging && current !== stagedSubmission) {
      submission = undefined;
      observer?.disconnect();
      observer = undefined;
      const revision = submissionRevision;
      void current.staged.then((accepted) => {
        if (revision !== submissionRevision) return;
        if (accepted && stagedSubmission && stagedSubmission.submittedAt <= current.submittedAt) stagedSubmission = undefined;
        if (!submission) resumeStagedSubmission();
      });
    } else if (submission === current) clearSubmission();
    else if (stagedSubmission === current) stagedSubmission = undefined;
    else if (!staging) return;
    void ask({ type: 'site-failed', formId: current.target.id, submissionId: current.id,
      epoch: current.epoch }).catch(() => undefined);
  }

  navigation?.addEventListener('navigate', (event) => {
    const { destination, sourceElement, navigationType, userInitiated, downloadRequest, formData, signal } = event as NavigateEvent;
    if (!event.isTrusted || !destination || event.defaultPrevented || signal.aborted) return;
    flushFormResets();
    revokeInvalidUsernames();
    const current = submission;
    const trigger = activation?.composedPath()[0] ?? activation?.target;
    const unrelatedActivation = current && trigger instanceof Element && !submissionForm(current).contains(trigger);
    if (destination.sameDocument) {
      if (challengeNavigation?.paypalCodeSubmit) challengeNavigation = undefined;
      if (sourceElement instanceof HTMLAnchorElement || unrelatedActivation || navigationType === 'traverse') {
        if (stagedSubmission && stagedSubmission !== current) abandonSubmission(stagedSubmission);
        if (current) abandonSubmission(current);
        return;
      }
      if (!sourceElement && ['push', 'replace'].includes(navigationType) && destination.url !== location.href) {
        for (const attempt of new Set([submission, stagedSubmission])) {
          if (!attempt) continue;
          attempt.pendingRoute = destination.url;
          signal.addEventListener('abort', () => {
            if (attempt.pendingRoute !== destination.url) return;
            attempt.pendingRoute = undefined;
          }, { once: true });
        }
      }
      return;
    }
    const address = navigationAddress(destination.url);
    if (!address || downloadRequest != null) return;
    if (monitoring && navigationType === 'reload' && !userInitiated && !sourceElement && !unrelatedActivation &&
        (current || (window.top === window && !activation))) {
      const fingerprint = navigationFingerprint(destination.url);
      if (!fingerprint) return;
      const report = { type: 'site-script-reload', observationId: crypto.randomUUID(), fingerprint,
        submissionId: current?.id, activationAt: lastActivationAt } as const;
      signal.addEventListener('abort', () => void ask({ ...report, aborted: true }).catch(() => undefined), { once: true });
      void ask(report).catch(() => undefined);
      return;
    }
    if (!['push', 'replace'].includes(navigationType)) return;
    const actual = new URL(destination.url);
    const sourceForm = sourceElement instanceof HTMLFormElement ? sourceElement :
      sourceElement instanceof HTMLButtonElement || sourceElement instanceof HTMLInputElement ? sourceElement.form : null;
    const nativeForm = sourceForm ?? (formData ? recentFormData?.form : undefined);
    const epoch = monitoring;
    const trackedForm = activation || (current?.input && submissionForm(current) === nativeForm);
    const inlinePayPalVerification = paypalAuthenticationPage && !!current?.previousPayPalCompletion;
    if (paypalAuthenticationPage && (!current || inlinePayPalVerification)) checkPayPalVerification();
    const nativeGet = challengeNavigation?.nativeGet &&
      (!sourceElement || sourceForm === challengeNavigation.form) &&
      address === navigationAddress(challengeNavigation.action) && new URL(challengeNavigation.action).hash === actual.hash;
    if (paypalAccountAwaiting && nativeGet && challengeNavigation && paypalCodeForm(challengeNavigation.form)) return;
    const declaredChallenge = challengeNavigation && matchesNavigationDeclaration(challengeNavigation.action, actual);
    const paypalVerification = paypalAuthenticationPage && (!current || inlinePayPalVerification) && paypalVerificationSeen;
    const codeSubmit = challengeNavigation?.paypalCodeSubmit;
    const paypalScriptReturn = paypalVerification && challengeNavigation?.submitted &&
      new URL(challengeNavigation.action).origin === location.origin && !sourceElement && !userInitiated && !formData &&
      (isPayPalDeveloperDashboard(address) || isPayPalAccountDashboard(address));
    const verificationSubmitted = challengeNavigation?.submitted ||
      (nativeForm && nativeForm === challengeNavigation?.form && (formData || sourceForm === nativeForm));
    const challenge = (!current || inlinePayPalVerification) && (!competingResultAction || (!!codeSubmit && paypalManualInteraction)) && challengeNavigation &&
      (!paypalVerification || verificationSubmitted) &&
      challengeNavigation.until >= performance.now() && (nativeGet || declaredChallenge || paypalScriptReturn)
      ? challengeNavigation : undefined;
    if (paypalVerification && !challenge) return;
    const inlineChallenge = inlinePayPalVerification && !!challenge && paypalVerification &&
      (isPayPalAuthenticationPage(address) || isPayPalAccountDashboard(address));
    if (inlinePayPalVerification && challenge && !inlineChallenge) return;
    if (!challenge && epoch && nativeForm && (formData || sourceElement === nativeForm ||
        trackedForm && recentFormData?.form === nativeForm)) {
      const submitter = sourceElement instanceof HTMLElement && sourceElement !== nativeForm ? sourceElement : undefined;
      const action = formAction(nativeForm, submitter);
      if (action && navigationAddress(action) === address) {
        if (current && submissionForm(current) !== nativeForm) abandonSubmission(current);
        const attempted = current && !current.input && submissionForm(current) === nativeForm;
        if (attempted) {
          void ask({ type: 'site-native-action', epoch, formId: current.target.id, submissionId: current.id,
            action: address, observedAt: Date.now() }).catch(() => undefined);
        } else if (!current && window.top === window && !activation && !submitter && formData &&
            actual.origin === location.origin && formMethod(nativeForm) === 'POST' &&
            !Array.from(nativeForm.elements).some((element) => visibleControl(element))) {
          // A host may submit a separate hidden callback form on behalf of a
          // focused login widget. Bind the observation to that exact entry.
          const focused = document.activeElement;
          const child = focused instanceof HTMLIFrameElement && focused.contentDocument?.defaultView;
          const childEntry = child && (child as Window & { navigation?: typeof navigation }).navigation?.currentEntry?.id;
          const fingerprint = navigationFingerprint(actual.href);
          if (!child || !childEntry || !fingerprint) {
            tracePage('login-callback-frame-missing');
            return;
          }
          const consume = (child as WidgetWindow)[widgetAttempt];
          if (!consume) tracePage('login-callback-attempt-missing');
          const widget = consume?.(nativeForm, fingerprint);
          if (consume && (!widget || !sameSiteEpoch(widget.epoch, monitoring) ||
              navigationFingerprint(action) !== fingerprint)) {
            tracePage('login-callback-mismatch');
            return;
          }
          const observationId = crypto.randomUUID();
          signal.addEventListener('abort', () => {
            void ask({ type: 'site-script-navigation-aborted', observationId, fingerprint }).catch(() => undefined);
          }, { once: true });
          void ask({ type: 'site-script-navigation', observationId, observedAt: Date.now(), address, fingerprint,
            parentPost: { childEntry, activationAt: lastActivationAt, widget } }).catch(() => undefined);
          return;
        } else if (!registerNativeNavigation(nativeForm, epoch, submitter)) return;
        const attempt = submission;
        signal.addEventListener('abort', () => {
          if (attempt && submission === attempt) abandonSubmission(attempt);
        }, { once: true });
        return;
      }
    }
    if (sourceElement) {
      if (current && !inlineChallenge && sourceForm !== submissionForm(current)) abandonSubmission(current);
      if (!challenge || sourceForm !== challenge.form) {
        if (current && !current.input) tracePage('navigation-observation-unsupported');
        return;
      }
    }
    if (!challenge && current && unrelatedActivation) {
      abandonSubmission(current);
      return;
    }
    if (!challenge && (userInitiated || formData)) {
      if (current && !current.input) tracePage('navigation-observation-unsupported');
      return;
    }
    if (!current && documentInteracted && !challenge) {
      return;
    }
    const fingerprint = navigationFingerprint(actual.href);
    if (!fingerprint) return;
    challengeNavigation = undefined;
    const observationId = crypto.randomUUID();
    if (challenge?.paypalCodeSubmit) {
      sentPayPalCodeNavigation = { observationId, form: challenge.form, previousFailures: challenge.previousFailures ?? new Map() };
    }
    signal.addEventListener('abort', () => {
      void ask({ type: 'site-script-navigation-aborted', observationId, fingerprint, submissionId: current?.id,
        paypalCodeInvalidated: challenge?.paypalCodeSubmit }).catch(() => undefined);
    }, { once: true });
    void ask({ type: 'site-script-navigation', observationId, observedAt: Date.now(), address, fingerprint, submissionId: current?.id,
      challenge: challenge ? true : undefined, nativeQuery: challenge && nativeGet && !declaredChallenge ? true : undefined,
      paypalVerificationReturn: paypalScriptReturn || inlineChallenge ? true : undefined,
      paypalCodeSubmit: challenge?.paypalCodeSubmit }).catch(() => undefined);
  });

  function localSaveOffer(current: Submission) {
    return window.top === window && !current.unmarkedLogin && !current.navigationOnly && !current.target.onlyForFallback &&
      !!current.target.password && !current.target.newPassword && !current.generatedPassword && !readDeclaredAuth(current.target.url) &&
      (!current.input || (!paypalAuthenticationPage && location.hostname !== 'accounts.google.com'));
  }

  function saveOfferFormExited(current: Submission) {
    const { region } = current.target;
    if (formExited(region, current.target)) return !hasRelatedPassword(current);
    // A site may reuse the same form element for the next verification step.
    return !hasRelatedPassword(current) &&
      visibleVerificationInputs(current.root).some((field) => !current.previousVerification.has(field) &&
        (field.form === region || region.contains(field)));
  }

  function saveOfferEvidence(message: Extract<PageCommand, { type: 'save-offer-evidence' }>): SaveOfferState {
    if (window.top !== window || saveOfferCancelled || message.submissionId === rejectedSubmissionId) return 'failed';
    const status = navigationHttpStatus(message.httpStatus);
    // A same-document retry can still show the preceding failure. Its captured baseline is checked below.
    if (!message.inSource && (status >= 400 || authenticationStatus(signedOutStatus) ||
        authenticationStatus(loginFailureStatus) || reportedAuthenticationFailure())) return 'failed';
    const url = new URL(location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (oauthErrors.has(url.searchParams.get('error') ?? '') || oauthErrors.has(fragment.get('error') ?? '')) return 'failed';
    if (authenticationStatus(verificationFailureStatus)) return 'retry';
    if (lastSaveOffer?.id === message.submissionId &&
        (lastSaveOffer.state === 'failed' || lastSaveOffer.state === 'retry')) return lastSaveOffer.state;
    if (message.inSource) {
      const current = submission;
      if (current?.id !== message.submissionId || !localSaveOffer(current) || Date.now() >= current.expiresAt) return 'waiting';
      if (reportsLoginFailure(current) || (current.previousOfferFailures &&
          reportsNewFailure(current.previousOfferFailures, saveOfferFailures(current.root)))) return 'failed';
      // A custom submit control can sit outside the form. Its click is only corroborated
      // after a source request, a newly authenticated page and the original group's exit.
      if (current.saveOfferInterrupted && (!current.input || current.previouslyAuthenticated ||
          !current.requestSucceeded || !pageReportsAuthentication())) return 'retry';
      if ((!current.saveOfferRequestSucceeded && !current.sameDocumentNavigation) || !saveOfferFormExited(current)) return 'waiting';
      if (current.input && verificationPending(current.previousVerification) &&
          (!current.customSubmitGesture || !current.saveOfferRequestSucceeded)) return 'waiting';
    }
    if ((message.requireResponseStatus && !(status >= 200 && status < 300)) ||
        document.readyState === 'loading' || !document.body) return 'waiting';
    if (!message.inSource) {
      const signature = message.signature;
      const passwords = visibleLoginPasswords();
      const matching = signature && passwords.some((field) => {
        const region = field.form ?? unownedRegion(field);
        return region && matchesSignature(region, signature) && !(signature.changePassword && changeFieldsEmpty(region, signature));
      });
      if (matching) return document.readyState === 'complete' && !verificationPending() ? 'failed' : 'waiting';
      if (passwords.length && !signature?.actionFingerprint && !signature?.passwordField && !signature?.accountField) return 'waiting';
    }
    return 'ready';
  }

  function observeSaveOffer(message: Extract<PageCommand, { type: 'save-offer-evidence' }>): SaveOfferState {
    const until = message.observeUntil!;
    stopSaveOfferObservation?.();
    function evaluate(): SaveOfferState {
      const state = saveOfferEvidence(message);
      return state === 'waiting' && lastSaveOffer?.id === message.submissionId && lastSaveOffer.state === 'ready' ? 'retry' : state;
    }
    const initial = evaluate();
    lastSaveOffer = { id: message.submissionId, state: initial };
    if (initial === 'failed' || initial === 'retry' || Date.now() >= until) return initial;
    const check = () => {
      const state = evaluate();
      if (lastSaveOffer?.id !== message.submissionId || state === lastSaveOffer.state) return;
      lastSaveOffer.state = state;
      if (state === 'failed' || state === 'retry') stopSaveOfferObservation?.();
      void ask({ type: 'site-save-offer-state', submissionId: message.submissionId, state }).catch(() => undefined);
    };
    const observer = new MutationObserver(check);
    const options: MutationObserverInit = { subtree: true, attributes: true, childList: true, characterData: true,
      attributeFilter: ['aria-hidden', 'aria-label', 'aria-labelledby', 'aria-live', 'role', 'class', 'style', 'hidden',
        'type', 'disabled', 'inert', 'tabindex', 'autocomplete', 'name', 'id'] };
    observer.observe(document.documentElement, options);
    if (message.inSource && submission?.root instanceof ShadowRoot) observer.observe(submission.root, options);
    const expiry = setTimeout(() => stopSaveOfferObservation?.(), until - Date.now());
    document.addEventListener('readystatechange', check);
    updateSaveOffer = check;
    stopSaveOfferObservation = () => {
      observer.disconnect();
      document.removeEventListener('readystatechange', check);
      clearTimeout(expiry);
      stopSaveOfferObservation = undefined;
      updateSaveOffer = undefined;
    };
    return initial;
  }

  // The challenge or failure can be rendered in the returning child rather
  // than the top document. Its absence of inputs is not proof of completion.
  function widgetResultBlocker(httpStatus?: number): 'failure' | 'verification' | undefined {
    const url = new URL(location.href);
    if (navigationHttpStatus(httpStatus) >= 400 || url.searchParams.has('error') ||
        new URLSearchParams(url.hash.slice(1)).has('error') || reportedAuthenticationFailure() ||
        authenticationStatus(signedOutStatus) || authenticationStatus(loginFailureStatus) ||
        authenticationStatus(verificationFailureStatus)) return 'failure';
    const challenge = /^(?:verify your identity|two[- ](?:step|factor) (?:verification|authentication)|enter (?:a |the )?(?:verification|security) code|验证身份|双重认证|输入验证码)[.!。！]?$/iu;
    if (verificationPending() || Array.from(document.querySelectorAll(failureStatusSelector))
        .some((element) => challenge.test(visibleText(element)))) {
      tracePage('result-waiting-verification');
      return 'verification';
    }
  }

  function parentResult(message: Extract<PageCommand, { type: 'navigation-result' }>): NavigationEvidence {
    if (competingResultAction) return { state: 'failure' };
    const blocker = widgetResultBlocker(message.httpStatus);
    if (blocker) return { state: blocker === 'failure' ? 'failure' : 'continue' };

    const explicit = pageReportsAuthentication();
    const url = new URL(location.href);
    // An intermediate authorization redirect is not a rendered landing page.
    const callback = url.searchParams.has('state') &&
      (url.searchParams.has('code') || url.searchParams.has('authorization_code'));
    const infer = !!message.verifiedWidgetReturn && !callback && window.top === window;
    const result = navigationResult(false, message.signature, explicit || infer, message.httpStatus);
    if (result.state === 'failure') {
      if (visibleLoginPasswords().length) tracePage('result-waiting-login-form');
      return result;
    }

    const wait = (code: LoginPageTraceCode): NavigationEvidence => {
      tracePage(code);
      return { state: 'continue' };
    };
    if (document.readyState !== 'complete') return wait('result-waiting-document');
    if (visibleLoginPasswords().length || (message.verifiedWidgetReturn && visibleLoginUsernames().length)) {
      return wait('result-waiting-login-form');
    }
    if (!explicit) {
      if (!infer) return wait('result-awaiting-auth-evidence');
      // A successful callback can arrive before an SPA renders a challenge or
      // an error. Give that document time to render without opening its menu.
      const body = document.body;
      if (Date.now() < widgetResultReadyAt || !body || !visibleControl(body) ||
          body.matches('[aria-busy="true"]') ||
          Array.from(body.querySelectorAll('main[aria-busy="true"], [role="main"][aria-busy="true"]')).some(visibleControl)) {
        return wait('result-waiting-document');
      }
      const text = body.innerText.trim();
      if (!text || /^(?:loading(?: (?:your )?account)?|please wait|正在加载|加载中|请稍候)[.…。!！\s]*$/iu.test(text)) {
        return wait('result-waiting-document');
      }
      if (loginFailureStatus.test(text) || signedOutStatus.test(text)) return { state: 'failure' };
    }
    return result;
  }

  function resultEvidence(message: Extract<PageCommand, { type: 'navigation-result' }>): NavigationEvidence {
    if (message.submissionId && message.submissionId === rejectedSubmissionId) return { state: 'failure' };
    if (message.verifySubmittedSource) {
      const current = submission;
      if (!current || current.id !== message.submissionId || current.input || !localSaveOffer(current)) return { state: 'continue' };
      const offer = saveOfferEvidence({ type: 'save-offer-evidence', submissionId: current.id, inSource: true });
      if (offer === 'failed') return { state: 'failure' };
      if (offer !== 'ready' || current.previouslyAuthenticated || !pageReportsAuthentication() ||
          (!current.requestSucceeded && !current.sameDocumentNavigation) ||
          verificationPending() || !formExited(current.target.region, current.target)) return { state: 'continue' };
      return navigationResult(true, message.signature, undefined, message.httpStatus);
    }
    if (message.providerAuthenticated) {
      if (competingResultAction) return { state: 'failure', interruption: saveOfferCancelled ? 'cancelled' : 'interaction' };
      const query = new URL(location.href).searchParams;
      const body = document.body;
      const ready = !query.has('code') && !query.has('authorization_code') &&
        !!body && visibleControl(body) && !!body.innerText.trim();
      return navigationResult(false, message.signature, ready, message.httpStatus);
    }
    if (message.parentPost) return parentResult(message);
    if (!message.requireAuthentication) {
      const current = submission;
      const source = current && current.id === (message.submissionId ?? message.resultSubmissionId) ? current : undefined;
      const failed = source ? reportsLoginFailure(source) : authenticationStatus(signedOutStatus) ||
        authenticationStatus(loginFailureStatus) || reportedAuthenticationFailure();
      if (failed) return { state: 'failure' };
      const localSuccess = !!source?.succeeded && !discardFailed();
      if (source?.unmarkedLogin && (!localSuccess || !pageReportsAuthentication() ||
          reportedAuthenticationFailure() || visibleLoginPasswords().length || verificationPending() || saveOfferCancelled)) {
        return { state: 'failure' };
      }
      return navigationResult(localSuccess, message.signature, undefined, message.httpStatus,
        source?.previousVerification);
    }
    const paypalPending = message.paypalAccountResult === 'pending' && paypalAuthenticationPage;
    if (message.paypalAccountResult !== undefined) paypalAccountAwaiting = paypalPending;
    if (message.paypalAccountResult !== undefined && paypalManualExplicitFailure(message.httpStatus)) return { state: 'failure' };
    if (paypalPending) checkPayPalVerification();
    const paypalRetry = paypalPending && authenticationStatus(verificationFailureStatus);
    if (competingResultAction) {
      const paypalDestination = paypalPending || (message.paypalAccountResult !== undefined &&
        isPayPalAccountDashboard(navigationAddress(location.href)));
      const preserve = paypalManualInteraction && paypalDestination &&
        (paypalRetry || navigationResult(false, message.signature, false, message.httpStatus).state !== 'failure');
      return { state: 'failure', paypalManualInteraction: preserve ? true : undefined,
        interruption: saveOfferCancelled ? 'cancelled' : 'interaction' };
    }
    const signedOut = authenticationStatus(signedOutStatus);
    const authenticated = authenticationStatus(signedInStatus) || authenticationVisible();
    const completed = authenticationStatus(successfulAuthentication);
    const loginForm = visibleLoginPasswords().length > 0;
    if (message.paypalAccountResult !== undefined) {
      const mode = message.paypalAccountResult;
      if (mode !== 'pending' && authenticationStatus(verificationFailureStatus)) {
        return { state: 'failure' };
      }
      const local = submission?.id === message.submissionId ? submission : stagedSubmission;
      const baseline = local?.previousPayPalCompletion;
      const localCompletion = !!local && local.id === message.submissionId && !!local.sameDocumentNavigation &&
        !!baseline && paypalCompletionLabels().some((text) => !baseline.has(text));
      const proof = mode === 'redirect' ? authenticated || completed :
        mode === 'destination' ? completed : mode === 'same-document' && localCompletion;
      const challengePage = authenticationStatus(/^(?:security challenge|confirm your identity|verify your identity|安全验证|确认您的身份|验证您的身份)[.!。！]?$/iu);
      const ready = proof && isPayPalAccountDashboard(navigationAddress(location.href)) &&
        !signedOut && !loginForm && !challengePage;
      const outcome = navigationResult(false, message.signature, ready, message.httpStatus);
      return paypalRetry && outcome.state === 'failure' ? { state: 'failure', paypalManualInteraction: true } : outcome;
    }
    if (message.paypalDeveloperResult) {
      const account = document.querySelector('.top-nav-header__left strong');
      const accountLabel = account ? visibleText(account) : '';
      const accountHash = paypalDashboard?.accountHash;
      const ready = isPayPalDeveloperDashboard(navigationAddress(location.href)) && !signedOut && !loginForm &&
        !paypalDashboard?.stepUpNeeded && !!accountHash && accountHash === message.paypalAccountHash &&
        (authenticated || completed || !!accountLabel);
      return navigationResult(false, message.signature, ready, message.httpStatus);
    }
    if (message.paypalDeveloperResult === false && paypalAuthenticationPage) checkPayPalVerification();
    if (document.readyState === 'complete' && signedOut && !authenticated && !completed) signedOutResultSeen = true;
    const freshCompletion = message.frameSubmittedAt === undefined || frameHostCompletionAt >= Math.floor(message.frameSubmittedAt);
    if (signedOut || loginForm || (completed && !freshCompletion)) resultCompletionSeen = false;
    else if (completed && freshCompletion || (signedOutResultSeen && authenticated)) {
      resultCompletionSeen = true;
      signedOutResultSeen = false;
    } else if (!authenticated) resultCompletionSeen = false;
    // A new document reached by the exact login POST can already be signed in
    // on first paint. Recheck the live indication every time, including on save.
    const postedAccount = message.verifiedFormPost && authenticated && !signedOut && !loginForm &&
      !authenticationStatus(verificationFailureStatus) && !authenticationStatus(loginFailureStatus);
    const result = navigationResult(false, message.signature, resultCompletionSeen || !!postedAccount, message.httpStatus);
    if (!resultCompletionSeen && !postedAccount && result.state === 'continue') tracePage('result-awaiting-auth-evidence');
    if (result.state === 'failure') {
      resultCompletionSeen = false;
      signedOutResultSeen = false;
    }
    return result;
  }

  function observeResult(message: Extract<PageCommand, { type: 'navigation-result' }>) {
    stopResultObservation?.();
    const { resultSubmissionId } = message;
    if (message.verifiedWidgetReturn && observedResultSubmissionId !== resultSubmissionId) {
      widgetResultReadyAt = Date.now() + 600;
    }
    observedResultSubmissionId = resultSubmissionId;
    const result = resultEvidence(message);
    const until = message.observeUntil;
    if (!until || Date.now() >= until || (result.state === 'failure' && !result.paypalManualInteraction) ||
        (result.state === 'success' && !message.requireAuthentication)) return result;

    let state: NavigationEvidence['state'] = result.paypalManualInteraction ? 'continue' : result.state;
    let reportedManual = !!result.paypalManualInteraction;
    const checkResult = () => {
      const evidence = resultEvidence(message);
      if (evidence.paypalManualInteraction) {
        if (!reportedManual) {
          reportedManual = true;
          void ask({ type: 'site-result-interrupted', paypalManualInteraction: true,
            resultSubmissionId, reason: evidence.interruption ?? 'evidence' }).catch(() => undefined);
        }
        return;
      }
      const next = evidence.state;
      if (next === state) return;
      const invalidated = state === 'success' && next !== 'success';
      state = next;
      if (invalidated || next === 'failure' || (next === 'success' && !message.requireAuthentication)) {
        stopResultObservation?.();
      }
      const submissionId = message.frameExit ? message.submissionId : undefined;
      void ask(invalidated || next === 'failure'
        ? { type: 'site-result-interrupted', submissionId, resultSubmissionId, reason: evidence.interruption ?? 'evidence' }
        : { type: 'site-result-changed', submissionId, resultSubmissionId })
        .catch(() => undefined);
    };
    const resultObserver = new MutationObserver(checkResult);
    const settleTimer = message.verifiedWidgetReturn && widgetResultReadyAt
      ? setTimeout(() => {
        widgetResultReadyAt = 0;
        checkResult();
      }, Math.max(0, widgetResultReadyAt - Date.now())) : undefined;
    const expiryTimer = setTimeout(() => {
      if (message.parentPost && state === 'continue') tracePage('result-observation-expired');
      stopResultObservation?.();
    }, until - Date.now());
    stopResultObservation = () => {
      clearTimeout(settleTimer);
      resultObserver.disconnect();
      document.removeEventListener('readystatechange', checkResult);
      clearTimeout(expiryTimer);
      stopResultObservation = undefined;
    };
    document.addEventListener('readystatechange', checkResult);
    resultObserver.observe(document, { childList: true, subtree: true, attributes: true, characterData: true,
      attributeFilter: ['aria-label', 'aria-labelledby', 'aria-hidden', 'aria-disabled', 'aria-busy', 'hidden', 'inert', 'class', 'style',
        'role', 'type', 'disabled', 'readonly', 'autocomplete', 'name', 'id', 'placeholder', 'href'] });
    return result;
  }

  function checkPayPalVerification() {
    const failures = visibleFailures(document, verificationFailureStatus);
    paypalVerificationSeen ||= failures.size > 0 || verificationPending();
    const challenge = challengeNavigation;
    if (challenge?.previousFailures && reportsNewFailure(challenge.previousFailures, failures)) {
      challengeNavigation = undefined;
    }
    if (sentPayPalCodeNavigation && reportsNewFailure(sentPayPalCodeNavigation.previousFailures, failures)) invalidatePayPalCodeNavigation();
  }

  function invalidatePayPalCodeNavigation() {
    const sent = sentPayPalCodeNavigation;
    if (!sent) return;
    sentPayPalCodeNavigation = undefined;
    void ask({ type: 'site-script-navigation-aborted', observationId: sent.observationId, paypalCodeInvalidated: true }).catch(() => undefined);
  }

  function paypalCodeInput(input: HTMLInputElement) {
    if (!paypalAuthenticationPage || !isPayPalAuthenticationPage(navigationAddress(location.href))) return false;
    const description = `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') ?? ''}`;
    if (/captcha|turnstile|人机验证/iu.test(description)) return false;
    if (oneTimeCode(input)) return true;
    return ['text', 'tel', 'number'].includes(input.type) && !hasAutocomplete(input, 'username') &&
      !hasAutocomplete(input, 'current-password') && !hasAutocomplete(input, 'new-password') &&
      /security.?code|e-?mail.?code|(?:six|6).?digit.?code|安全码|邮件验证码/iu.test(description);
  }

  function paypalCodeForm(form: HTMLFormElement) {
    if (!paypalAuthenticationPage || form.elements.length > 10_000) return false;
    let code = false;
    for (const field of form.elements) {
      if (!(field instanceof HTMLInputElement) || !visibleControl(field) || field.matches(':disabled')) continue;
      if (paypalCodeInput(field)) code = true;
      else if (field.type === 'password' || hasAutocomplete(field, 'current-password') || hasAutocomplete(field, 'new-password')) return false;
    }
    return code;
  }

  function recordVerificationNavigation(form: HTMLFormElement, submitter?: Element | null, native = false, paypalCodeSubmit?: true) {
    const action = formAction(form, submitter);
    challengeNavigation = action && navigationAddress(action)
      ? { form, action, nativeGet: native && formMethod(form, submitter) === 'GET', submitted: native, paypalCodeSubmit,
        previousFailures: (native || paypalCodeSubmit) && paypalAuthenticationPage ? visibleFailures(document, verificationFailureStatus) : undefined,
        until: performance.now() + 10_000 } : undefined;
  }

  function verificationLabel(control: Element) {
    return control instanceof HTMLInputElement ? control.value.trim() :
      control.hasAttribute('aria-label') ? label(control) : visibleText(control);
  }

  function paypalCodeControl(control: Element) {
    return visibleControl(control) && !control.matches(':disabled, [aria-disabled="true"]') &&
      /^(?:continue|next|verify(?: (?:code|identity))?|submit(?: code)?|confirm(?: (?:code|identity))?|继续|下一步|验证|验证验证码|确认验证码|提交验证码)$/iu.test(verificationLabel(control));
  }

  function verificationControl(control: Element) {
    if (!visibleControl(control)) return false;
    const value = verificationLabel(control);
    const competing = /^(?:cancel|(?:go )?back|resend|send code|skip)\b|^(?:取消|返回|重新发送|发送验证码|跳过)/iu;
    if (competing.test(value)) return false;
    return !!submitControl(control) ||
      /^(?:verify(?: (?:code|identity))?|submit code|confirm code|验证|验证身份|验证验证码|提交验证码|确认验证码)$/iu.test(value);
  }

  function interruptResult(keepManual = false, reason: ResultInterruption = 'interaction') {
    if (widgetWindow[widgetAttempt]) {
      clearWidgetAttempt();
      if (submission) abandonSubmission(submission);
    }
    challengeNavigation = undefined;
    if (reason !== 'cancelled' && competingResultAction && (keepManual || !paypalManualInteraction)) return;
    competingResultAction = true;
    paypalManualInteraction = keepManual;
    const resultSubmissionId = submission?.id ?? lastSaveOffer?.id ?? observedResultSubmissionId;
    void ask({ type: 'site-result-interrupted', resultSubmissionId, paypalManualInteraction: keepManual ? true : undefined, reason })
      .catch(() => undefined);
  }

  function paypalManualPageAllows(epoch: SiteEpoch | undefined, fingerprint: string | undefined) {
    return !!epoch && sameSiteEpoch(epoch, monitoring) && document.visibilityState === 'visible' &&
      window.top === window && !!fingerprint && navigationFingerprint(location.href) === fingerprint &&
      (!competingResultAction || paypalManualInteraction) && !paypalManualExplicitFailure();
  }

  function recordResultInteraction(event: MouseEvent | KeyboardEvent) {
    const subject = event.composedPath()[0];
    if (!(subject instanceof Element)) return;
    const current = submission;
    const control = subject.closest(actionButtonSelector);
    const form = control && controlForm(control);
    const inGroup = !!current && (event.composedPath().includes(current.target.region) || form === current.target.region);
    if (current && localSaveOffer(current) && !inGroup && !saveOfferFormExited(current)) {
      current.saveOfferInterrupted = true;
      updateSaveOffer?.();
    }
    const paypalPage = window.top === window && (paypalAuthenticationPage || isPayPalAccountDashboard(navigationAddress(location.href)));
    const action = control ?? subject.closest('a[href], [role="link"]');
    const boundedAction = current?.input && inGroup && localSaveOffer(current) && current.target.region instanceof Element &&
      current.target.region !== document.body && !subject.contains(current.activeField) ? action ?? subject : null;
    const labelledAction = action ?? boundedAction;
    const actionLabel = labelledAction ? verificationLabel(labelledAction) : '';
    const explicitCancellation = /^(?:cancel (?:log[ -]?in|sign[ -]?in|authentication|verification)|log\s*out|sign\s*out|back to (?:log|sign)[ -]?in|取消(?:登录|认证|验证)|退出(?:登录|账号)|返回登录(?:页)?)[.!。！]?$/iu.test(actionLabel);
    const dialog = action?.closest(loginDialogSelector) ?? null;
    const cancellationForm = action && controlForm(action);
    const cancelInLoginForm = !!cancellationForm && /^(?:cancel|exit|取消|退出)[.!。！]?$/iu.test(actionLabel) &&
      ((!!current && submissionForm(current) === cancellationForm && current.activeField.closest(loginDialogSelector) === dialog &&
        visibleControl(current.activeField)) ||
       visibleVerificationInputs().some((input) => input.form === cancellationForm && input.closest(loginDialogSelector) === dialog));
    const dismissesLoginDialog = !!dialog && current?.activeField.closest(loginDialogSelector) === dialog && !!action &&
      (/^(?:close|cancel|dismiss|关闭|取消|×|✕)$/iu.test(actionLabel || action.getAttribute('title') || '') ||
        action.getAttribute('formmethod')?.toLowerCase() === 'dialog');
    const childLogin = current?.target.kind === 'unowned' && window.top !== window && window.parent === window.top;
    const submittedWidget = current?.target.kind === 'unowned' && !current.input && inGroup;
    const widgetAction = (submittedWidget || widgetStep?.region.contains(subject) || splitWidget?.region.contains(subject) ||
      [...nativeFills.values()].some((seen) => seen.target.region.contains(subject))) && action;
    const cancelsGroup = ((boundedAction || childLogin && action) &&
      /^(?:cancel|exit|close|dismiss|取消|退出|关闭)[.!。！]?$/iu.test(actionLabel)) ||
      (widgetAction && widgetActionLabels(widgetAction).some((text) =>
        /^(?:cancel|exit|close|dismiss|back|previous|取消|退出|关闭|返回|上一步)[.!。！]?$/iu.test(text)));
    if (explicitCancellation || cancelInLoginForm || dismissesLoginDialog || cancelsGroup ||
        (widgetWindow[widgetAttempt] && action && /^(?:cancel|back|取消|返回)$/iu.test(actionLabel))) {
      clearNativeFill();
      clearWidgetStep();
      if (current && (childLogin || submittedWidget || current.verificationReported)) abandonSubmission(current);
      saveOfferCancelled = true;
      updateSaveOffer?.();
      interruptResult(false, 'cancelled');
      return;
    }
    // A repeated submit can refer to the same field for this gesture only.
    const retry = widgetWindow[widgetAttempt] ? splitWidget : undefined;
    if (widgetWindow[widgetAttempt]) {
      // The code input and its unowned Verify button continue this attempt.
      // A different sign-in method must not inherit the password gesture.
      const codes = visibleVerificationInputs();
      if (codes.length && (codes.some((field) => field === subject || subject.closest('label')?.control === field) ||
          (control && visibleControl(control) &&
            /^(?:continue|next|verify(?: (?:code|identity))?|submit(?: code)?|confirm(?: (?:code|identity))?|继续|下一步|验证|验证身份|确认|提交验证码|确认验证码)$/iu.test(actionLabel)))) return;
      tracePage('login-attempt-existing');
      interruptResult();
    }
    if (monitoring && !form && registerWidgetLogin(event, subject, control, monitoring, retry)) return;
    if (childLogin && current.input && inGroup && current.target.password && !current.target.newPassword &&
        !current.target.onlyForFallback && !current.disappeared && current.target.navigationEntry &&
        !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        ((event instanceof KeyboardEvent && subject === current.target.password) ||
         (event instanceof MouseEvent && control && !form && visibleControl(control) &&
           !control.matches(':disabled, [aria-disabled="true"], [aria-pressed], [aria-expanded]') &&
           (submitControl(control) || /^(?:log\s*in|sign\s*in|continue|登\s*[录錄入])$/iu.test(actionLabel)))) &&
        visible(current.target.password) && unchanged(current.target) && window.frameElement) {
      registerSubmit(current.target, current.epoch, undefined, undefined, false, current.target.navigationEntry);
    }
    if (current?.input && localSaveOffer(current) && !current.saveOfferInterrupted && !current.disappeared && inGroup) {
      const enter = event instanceof KeyboardEvent && event.key === 'Enter' && !event.isComposing &&
        !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
        [current.target.account, current.target.password].some((field) => field === subject);
      const link = subject.closest('a[href], [role="link"]');
      const editsField = subject.closest('input:not([type="submit"], [type="image"], [type="button"]), label, select, textarea, [contenteditable]:not([contenteditable="false"])');
      const togglesControl = subject.closest('summary, [aria-pressed], [aria-expanded], [aria-haspopup], [aria-checked], [popovertarget], [type="reset"]');
      if (enter) current.customSubmitGesture = true;
      if (event instanceof MouseEvent) current.customSubmitGesture = !!boundedAction && visibleControl(boundedAction) &&
        !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !editsField && !togglesControl &&
        (!link || (link instanceof HTMLAnchorElement && link.protocol === 'javascript:'));
    }
    if (paypalPage && /^(?:cancel|exit|log\s*out|sign\s*out|back to (?:log|sign)[ -]?in)\b|^(?:取消|退出|返回登录)/iu.test(actionLabel)) {
      interruptResult();
      return;
    }
    if (paypalAccountAwaiting && action && visibleControl(action) &&
        (issueVerificationCode.test(verificationLabel(action)) ||
          /^(?:receive an email|email me(?: a code)?|send (?:me )?(?:an? )?e-?mail|接收邮件|发送邮件)$/iu.test(verificationLabel(action)))) {
      paypalVerificationSeen = true;
      challengeNavigation = undefined;
      invalidatePayPalCodeNavigation();
      return;
    }
    const labelledInput = !control && event instanceof MouseEvent ? subject.closest('label')?.control : undefined;
    const codeInput = subject instanceof HTMLInputElement ? subject : labelledInput;
    if (codeInput instanceof HTMLInputElement && paypalCodeInput(codeInput) && event instanceof MouseEvent) return;
    if (paypalAccountAwaiting && form && control && paypalCodeForm(form) && paypalCodeControl(control) &&
        (!competingResultAction || paypalManualInteraction)) {
      paypalVerificationSeen = true;
      invalidatePayPalCodeNavigation();
      recordVerificationNavigation(form, control);
      return;
    }
    const field = visibleVerificationInputs().find((input) => subject === input || labelledInput === input || (!!form && input.form === form));
    const ordinaryChallenge = paypalAuthenticationPage && (paypalAccountAwaiting || !!submission?.previousPayPalCompletion);
    const choice = subject instanceof HTMLInputElement ? subject : labelledInput;
    // A method may be selectable before the background sees this document finish loading.
    if (paypalAuthenticationPage && /^\/authflow(?:\/|$)/u.test(location.pathname) &&
        ((choice instanceof HTMLInputElement && choice.type === 'radio' && visibleControl(choice)) ||
          (control && visibleControl(control) &&
            /^(?:text me|call me|send (?:me )?(?:a )?(?:text|code)|use (?:the )?(?:paypal|authenticator) app|发送短信|拨打电话|发送验证码|使用(?: PayPal|验证器)应用)$/iu.test(verificationLabel(control))))) {
      paypalVerificationSeen = true;
      challengeNavigation = undefined;
      invalidatePayPalCodeNavigation();
      return;
    }
    if (field) {
      if ((subject === field || labelledInput === field) && event instanceof MouseEvent) return;
      if (paypalAuthenticationPage && (!submission || ordinaryChallenge) && control && visibleControl(control) &&
          issueVerificationCode.test(verificationLabel(control))) {
        challengeNavigation = undefined;
        invalidatePayPalCodeNavigation();
        return;
      }
      if (field.form && (subject === field || (control && verificationControl(control)))) {
        recordVerificationNavigation(field.form, control);
        return;
      }
    }
    if (ordinaryChallenge && form && control && verificationControl(control) &&
        /^(?:verify(?: (?:code|identity))?|confirm(?: (?:code|identity))?|approve(?: login)?|验证|验证身份|确认身份|批准登录)$/iu.test(verificationLabel(control))) {
      paypalVerificationSeen = true;
      recordVerificationNavigation(form, control);
      return;
    }
    interruptResult(paypalPage);
  }

  function updateSubmissionRoute(current: Submission, url: string, history = false) {
    if (history || current.pendingRoute === url) {
      current.sameDocumentNavigation = true;
      current.pendingRoute = undefined;
    }
  }

  function discardFailed() {
    const current = submission;
    if (!current) return false;
    const wasDisappeared = current.disappeared;
    current.disappeared = formExited(current.target.region, current.target);
    const restored = (wasDisappeared && !current.disappeared) ||
      ((wasDisappeared || current.disappeared || current.succeeded) && hasRelatedPassword(current));
    if (current.changeCleared) return false;
    if (!restored) return false;
    abandonSubmission(current);
    return true;
  }

  function hasRelatedPassword(current: Submission) {
    const { target } = current;
    const form = target.region instanceof HTMLFormElement ? target.region : undefined;
    const signature = { actionFingerprint: form?.hasAttribute('action') ? navigationFingerprint(form.action) : undefined,
      accountField: fieldName(target.account), passwordField: fieldName(target.password ?? target.newPassword) };
    return visibleLoginPasswords(current.root).some((password) => {
      if (passwordInputs(target).includes(password)) return true;
      if (current.previousPasswords.has(password)) return false;
      const region = password.form ?? unownedRegion(password);
      if (region === target.region) {
        const replacementName = fieldName(password);
        return !signature.passwordField || !replacementName || replacementName === signature.passwordField;
      }
      return !!region && matchesSignature(region, signature);
    });
  }

  async function pending(manual = false, current?: Submission) {
    const epoch = monitoring;
    if (!epoch || document.visibilityState !== 'visible') return;
    if (manual && discardFailed()) return;
    if (current && (!await current.staged || submission !== current || current.confirmationRequested ||
        document.visibilityState !== 'visible')) return;
    if (!manual && !current?.succeeded) return;
    const outcome = current?.succeeded ? 'authenticated' : visibleLoginPasswords().length ? 'login-form' : undefined;
    if (current) current.confirmationRequested = true;
    await ask({ type: 'site-pending', epoch, manual, outcome, submissionId: current?.id })
      .catch((error: unknown) => {
        if (current) current.confirmationRequested = false;
        throw error;
      });
  }

  function checkPending(manual = false) {
    void pending(manual).catch(() => undefined);
  }

  function checkSubmission() {
    const current = submission;
    if (!current) return;
    const widgetError = !!widgetWindow[widgetAttempt] && widgetFailed();
    if (!widgetError) current.previousWidgetFailure = false;
    if (reportsLoginFailure(current) || (widgetError && !current.previousWidgetFailure)) {
      if (widgetWindow[widgetAttempt]) prepareWidgetRetry();
      rejectedSubmissionId = current.id;
      abandonSubmission(current);
      return;
    }
    if (discardFailed()) return;
    // Only a new challenge replacing this password group after a successful
    // request can extend its lifetime. DOM churn must not keep a draft alive.
    if (current.disappeared && current.requestSucceeded && !current.verificationReported &&
        !current.succeeded && !current.navigationOnly && !current.target.onlyForFallback &&
        verificationPending(current.previousVerification)) {
      current.verificationReported = true;
      void current.staged.then(async (staged) => {
        if (!staged || submission !== current || Date.now() >= current.expiresAt) return;
        const deadline = await ask<number | null>({ type: 'site-verification-progress',
          epoch: current.epoch, submissionId: current.id });
        if (deadline && submission === current) current.expiresAt = Math.max(current.expiresAt, deadline);
      }).catch(() => undefined);
    }
    if (localSaveOffer(current)) {
      if (current.input && current.autofill && !current.customSubmitGesture) return;
      const evidence = saveOfferEvidence({ type: 'save-offer-evidence', submissionId: current.id, inSource: true });
      if (evidence === 'failed') return abandonSubmission(current);
      if (evidence === 'retry' || current.saveOfferRequested) return;
      if (evidence === 'ready' && (!current.input || (current.customSubmitGesture && verificationPending(current.previousVerification)))) {
        current.saveOfferRequested = true;
        void current.staged.then((staged) => {
          if (staged && submission === current) return ask({ type: 'site-pending', epoch: current.epoch,
            submissionId: current.id, outcome: 'submitted' });
        }).catch(() => { current.saveOfferRequested = false; });
        return;
      }
      if (!current.input && !current.autofill && !authenticationStatus(successfulAuthentication) && !authenticationStatus(signedInStatus) &&
          (current.previouslyAuthenticated || !authenticationVisible())) return;
    }
    if (current.navigationOnly || current.target.onlyForFallback ||
        location.hostname === 'accounts.google.com' ||
        (window.top === window && !passwordChange(current.target) && isPayPalAccountLogin(current.target.url))) return;
    const outcome = navigationResult(true);
    if (outcome.state === 'failure') {
      abandonSubmission(current);
      return;
    }
    if (document.visibilityState !== 'visible') return;
    if (current.succeeded) {
      if (!current.confirmationRequested) void pending(false, current).catch(() => undefined);
      return;
    }
    if (outcome.state === 'continue' || verificationPending(current.previousVerification)) return;
    // Closing the challenge alone is not evidence that it succeeded.
    if (current.verificationReported && (!pageReportsAuthentication() ||
        authenticationStatus(verificationFailureStatus) || saveOfferCancelled)) return;
    if (current.unmarkedLogin && (!current.requestSucceeded || current.previouslyAuthenticated ||
        !pageReportsAuthentication() || reportedAuthenticationFailure() || saveOfferCancelled)) return;
    const changeCompleted = current.changeCleared;
    if (!current.disappeared && !changeCompleted) return;
    if (!current.requestSucceeded && !current.sameDocumentNavigation && !current.autofill && !changeCompleted) return;
    current.succeeded = true;
    void pending(false, current).catch(() => undefined);
  }

  function checkMonitoring(retry = 0) {
    const request = ++monitorRequest;
    function retryStartup() {
      if (request !== monitorRequest || monitoring || retry >= 3) return;
      setTimeout(() => {
        if (request === monitorRequest && !monitoring) checkMonitoring(retry + 1);
      }, 250 * 2 ** retry);
    }
    void ask<{ epoch: SiteEpoch | null; revision: number; traceUntil?: number; reason?: string } | null>({ type: 'site-status' }).then((status) => {
      if (!status || request !== monitorRequest || status.revision < monitorRevision) return;
      if (status.traceUntil !== undefined) enableTrace(status.traceUntil);
      setMonitoring(status.epoch, status.revision);
      if (status.epoch) {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', checkInitialFocus, { once: true });
        else checkInitialFocus();
        if (document.documentElement) checkPending();
      } else if (status.reason === 'page-monitor-document-unavailable' || status.reason === 'page-monitor-ancestor-unavailable') {
        retryStartup();
      }
    }).catch(retryStartup);
  }

  function checkInitialFocus() {
    if (!monitoring) return;
    const input = activeInput(document);
    if (input?.autofocus && !documentInteracted && !initialSuggestionRequested) initialAutofocus = input;
    if (!initialFocusChecked) {
      initialFocusChecked = true;
      prepareAccounts();
    }
    suggestInitialFocus();
  }

  function suggestInitialFocus() {
    const input = initialAutofocus;
    if (!monitoring || accountPreparation || !input?.autofocus || initialSuggestionRequested || documentInteracted || userEdited.has(input) ||
        hint || focusing || activeInput(document) !== input || document.visibilityState !== 'visible') return;
    const target = locateInput(input);
    if (input !== target?.account && input !== target?.password &&
        (input !== target?.newPassword || !generationFields(target))) return;
    initialSuggestionRequested = true;
    void suggest(input, 'autofocus').catch(() => undefined);
  }

  function prepareAccounts(input?: HTMLInputElement | null) {
    const epoch = monitoring;
    if (!epoch || accountPreparation || (!input && preparedAccounts) || document.visibilityState !== 'visible') return;
    const active = activeInput(document);
    const candidates = input ? [input] : [...visibleLoginPasswords(), ...visibleLoginUsernames()];
    if (!input && active) candidates.push(active);
    let found = false;
    for (const input of candidates) {
      const root = input.getRootNode();
      if (root instanceof ShadowRoot) observeRoot(root);
      const target = locateInput(input);
      if (target) found = true;
    }
    if (!found) return;
    preparedAccounts = true;
    const preparation = ask<string[]>({ type: 'site-prepare-accounts', epoch }).then((accounts) => {
      if (accountPreparation === preparation && sameSiteEpoch(epoch, monitoring)) {
        storedUsernames = new Set(accounts);
      }
    }).catch(() => {
      if (accountPreparation === preparation) preparedAccounts = false;
    }).finally(() => {
      if (accountPreparation === preparation) {
        accountPreparation = undefined;
        suggestInitialFocus();
      }
    });
    accountPreparation = preparation;
  }

  function canAutomaticallyFill(target: LoginTarget): target is LoginTarget & { password: HTMLInputElement } {
    const { account, password, region } = target;
    if (!password || password.type !== 'password' || !visible(password) || password.value || userEdited.has(password) ||
        target.kind === 'flutter' || target.newPassword || target.confirmation ||
        (account && (!visibleControl(account) || userEdited.has(account) || (account.readOnly && !account.value))) ||
        !unchanged(target)) return false;
    if (!(region instanceof HTMLFormElement)) return true;
    const action = formAction(region);
    return !!action && !!navigationAddress(action) && new URL(action).origin === location.origin;
  }

  function exposedInput(input: HTMLInputElement) {
    if (input.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false;
    const { left, right, top, bottom } = input.getBoundingClientRect();
    if (right <= 0 || bottom <= 0 || left >= innerWidth || top >= innerHeight) return false;
    const x = (Math.max(0, left) + Math.min(innerWidth, right)) / 2;
    const y = (Math.max(0, top) + Math.min(innerHeight, bottom)) / 2;
    let hit = document.elementFromPoint(x, y);
    while (hit && hit !== input) {
      const nested = shadowRootOf(hit)?.elementFromPoint(x, y);
      if (!nested || nested === hit) return false;
      hit = nested;
    }
    return hit === input;
  }

  function canDeliverAutomaticFill(target: LoginTarget): target is LoginTarget & { password: HTMLInputElement } {
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return false;
    const active = focusedElement(document);
    return !(active instanceof HTMLIFrameElement) &&
      (!(active instanceof HTMLInputElement) || active === target.account || active === target.password) &&
      canAutomaticallyFill(target) &&
      exposedInput(target.password) && (!target.account || exposedInput(target.account));
  }

  function cancelAutomaticFillOnFrameFocus(event: Event) {
    if (event.isTrusted && automaticFill && focusedElement(document) instanceof HTMLIFrameElement) automaticFill = undefined;
  }

  function requestAutomaticFill(event: Event, input?: HTMLInputElement | null): Promise<boolean> | undefined {
    const epoch = monitoring;
    if (!event.isTrusted || !epoch || automaticFill || document.visibilityState !== 'visible' ||
        !document.hasFocus()) return;
    const selected = input && locateInput(input);
    let target = selected && canAutomaticallyFill(selected) ? selected : undefined;
    if (!input) {
      for (const password of visibleLoginPasswords()) {
        const candidate = locateInput(password);
        if (!candidate || candidate.password !== password || !canAutomaticallyFill(candidate)) continue;
        if (target) return;
        target = candidate;
      }
    }
    if (!target || !canDeliverAutomaticFill(target) || automaticallyFilled.has(target.password)) return;
    const account = target.account?.value || undefined;
    if (account && account.length > 4096) return;
    const current = { id: crypto.randomUUID(), target, epoch, started: false, account };
    automaticFill = current;
    return ask<boolean>({ type: 'site-auto-fill', formId: target.id, requestId: current.id, epoch, account }).catch(() => false).finally(() => {
      if (automaticFill === current) automaticFill = undefined;
    });
  }

  function setMonitoring(epoch: SiteEpoch | null, revision: number) {
    if (revision < monitorRevision) return;
    if (!epoch || (monitoring && !sameSiteEpoch(epoch, monitoring))) {
      stopResultObservation?.();
      stopSaveOfferObservation?.();
    }
    monitorRevision = revision;
    if (!sameSiteEpoch(epoch, monitoring)) {
      stopPageObservation();
      if (!epoch) document.dispatchEvent(new Event('secret-box-stop-script-observer'));
      close(false);
      clearSubmission();
      usernameFields.clear();
      clearWidgetStep();
      pendingFormResets.clear();
      initialFocusChecked = false;
      initialSuggestionRequested = false;
      initialAutofocus = null;
      preparedAccounts = false;
      accountPreparation = undefined;
      storedUsernames.clear();
      automaticFill = undefined;
      automaticallyFilled = new WeakSet();
      userEdited = new WeakSet();
      editValues = new WeakMap();
      filledValues = new WeakMap();
      fillObservations = new WeakMap();
      clearNativeFill();
      gestureForm = undefined;
      recentFormData = undefined;
      toolbarTarget = undefined;
      toolbarField = undefined;
      clickRevision++;
      flutterPress = undefined;
      monitoring = epoch;
    }
    if (monitoring && !fieldObserver) {
      watchedFrameHost = false;
      frameHostCompletionAt = 0;
      observeFrameHostCompletion();
      stopWatchingFlutter = watchFlutterSemantics();
      fieldObserver = new MutationObserver(recheckFields);
      fieldListeners = new AbortController();
      observeRoot(document);
      // Chrome may already have filled the widget while site authorization was pending.
      for (const field of document.querySelectorAll<HTMLInputElement>('input:autofill')) {
        if (!field.form && (field.type === 'password' || hasAutocomplete(field, 'username'))) observeNativeFill(field);
      }
    }
  }

  function stopPageObservation() {
    stopWatchingFlutter?.();
    stopWatchingFlutter = undefined;
    fieldObserver?.disconnect();
    fieldObserver = undefined;
    fieldListeners?.abort();
    fieldListeners = undefined;
    observedRoots = new WeakSet();
    tracked = undefined;
  }

  function observeRoot(root: Node) {
    if (observedRoots.has(root) || !fieldObserver) return;
    fieldObserver.observe(root, { childList: true, subtree: true, attributes: true, attributeOldValue: true, characterData: true,
      attributeFilter: ['type', 'form', 'autocomplete', 'name', 'id', 'role', 'placeholder', 'disabled', 'readonly', 'hidden',
        'inert', 'aria-hidden', 'aria-disabled', 'aria-label', 'class', 'style', 'value'] });
    observedRoots.add(root);
    if (root instanceof ShadowRoot) {
      const options = { capture: true, signal: fieldListeners?.signal };
      root.addEventListener('reset', formReset, options);
      root.addEventListener('submit', onFormSubmit, options);
      root.addEventListener('formdata', onFormData, options);
      root.addEventListener('focusin', cancelAutomaticFillOnFrameFocus, options);
    }
  }

  function revokeInvalidUsernames() {
    for (const input of usernameFields.keys()) {
      if (!standaloneUsernameInput(input) || !validPreviousUsername(savingValue(input).trim()) || !input.value.trim()) forgetUsername(input);
    }
  }

  function observeFrameHostCompletion() {
    if (!watchedFrameHost) {
      if (!window.frames.length) return;
      watchedFrameHost = true;
      // A success banner already on screen predates any login in this frame tree.
      frameHostCompletion = authenticationStatus(successfulAuthentication);
      return;
    }
    const completed = authenticationStatus(successfulAuthentication);
    if (completed && !frameHostCompletion) frameHostCompletionAt = Date.now();
    frameHostCompletion = completed;
  }

  function recheckFields(records?: MutationRecord[]) {
    if (records) observeFrameHostCompletion();
    records?.forEach(observePasswordTypeChange);
    revokeInvalidUsernames();
    if (tracked && (!visible(tracked.input) || (tracked.target && !unchanged(tracked.target)))) tracked = undefined;
    if (hint?.target && !unchanged(hint.target)) close();
    if (focusing && !unchanged(focusing.target)) focusing = undefined;
    if (!records || !monitoring || !initialFocusChecked) return;
    prepareAccounts();
    suggestInitialFocus();
    const removedFrame = records.some((record) => Array.from(record.removedNodes).some((node) =>
      node instanceof Element && (node.matches('iframe') || !!node.querySelector('iframe'))));
    if (removedFrame && !activation) {
      void ask({ type: 'site-frame-exit', epoch: monitoring }).catch(() => undefined);
    }
  }

  function track(input: HTMLInputElement, source?: InputChange) {
    if (paypalCodeInput(input)) return;
    if (!visible(input) || hasAutocomplete(input, 'one-time-code') || (input.type !== 'password' && oneTimeCode(input))) return;
    const target = locateInput(input, source === 'autofill' && !input.form ? 'native-fill' : 'saving');
    if (!target && input.type !== 'password' && !possibleUsername(input) &&
        !hasAutocomplete(input, 'current-password') && !hasAutocomplete(input, 'new-password')) return;
    const empty = input.value === '';
    if (source === 'script' && tracked?.input !== input && (!target || target.region !== tracked?.target?.region)) return;
    tracked = { input, target, empty, source: tracked?.input === input && !tracked.empty && empty ? 'clear' : source };
    const root = input.getRootNode();
    if (root instanceof ShadowRoot) observeRoot(root);
  }

  function registerFlutterSubmit(event: MouseEvent | KeyboardEvent, epoch: SiteEpoch) {
    if (document.visibilityState !== 'visible') return;
    const inputs = flutterLoginFields(event);
    if (!inputs?.account.value.trim()) return;
    const target = locateInput(inputs.password);
    if (target?.account === inputs.account) registerSubmit(target, epoch);
  }

  function registerScriptLogin(link: Element | null, epoch: SiteEpoch) {
    if (!scriptLoginLink(link)) return false;
    const form = link.closest('form');
    const target = form && locate(form, 'native', 'saving');
    return !!target && !!(target.password || target.newPassword) && registerSubmit(target, epoch, link);
  }

  function widgetActionLabels(button: Element) {
    const root = button.getRootNode();
    const ids = button.getAttribute('aria-labelledby')?.trim().split(/\s+/u) ?? [];
    const referenced = root instanceof Document || root instanceof ShadowRoot
      ? ids.map((id) => root.getElementById(id)?.textContent).join(' ') : '';
    return [button instanceof HTMLInputElement ? button.value : visibleText(button),
      button.getAttribute('aria-label'), referenced, button.getAttribute('title'),
      button.querySelector('img')?.getAttribute('alt'), button.querySelector('svg')?.getAttribute('aria-label')]
      .map((text) => text?.trim() || '').filter(Boolean);
  }

  function unownedLoginAction(button: Element) {
    if (controlForm(button) || !visibleControl(button) ||
        button.matches('[aria-pressed], [aria-expanded], [aria-haspopup], [aria-checked], [popovertarget], [type="reset"]')) return;
    const labels = widgetActionLabels(button);
    if (!labels.length && submitControl(button)) labels.push(button.id);
    const login = /^(?:log[\s_-]*in|sign[\s_-]*in|continue(?: with password)?|weiter|继续使用密码|使用密码继续|登\s*[录錄入]|继续|繼續)$/iu;
    const forward = /^(?:next|下一步|[→➔➜›❯»])$/iu;
    // An arrow must not override a conflicting accessible name or tooltip.
    if (!labels.length || !labels.every((text) => login.test(text) || forward.test(text))) return;
    return labels.some((text) => login.test(text)) ? 'login' : 'forward';
  }

  function sameLoginWidget(region: Element | ShadowRoot, trigger: Element, field: HTMLInputElement, account?: HTMLInputElement | null) {
    if (trigger.parentNode === field.parentNode) return true;
    if (trigger.closest(loginSections) !== field.closest(loginSections)) return false;
    let widget = field.parentElement;
    while (widget && account && !widget.contains(account)) widget = widget.parentElement;
    if (!widget) return false;
    if ((region === document.body || region instanceof ShadowRoot) && (widget === region || !widget.contains(trigger))) return false;
    return widget.contains(trigger) || !Array.from(widget.querySelectorAll(actionButtonSelector)).some(unownedLoginAction);
  }

  function unmatchedLogin(code: LoginPageTraceCode) {
    tracePage(code);
    return false;
  }

  function clearNativeFill(step?: FillStep) {
    for (const [key, seen] of nativeFills) {
      if (step && step !== key) continue;
      clearTimeout(seen.timer);
      nativeFills.delete(key);
    }
  }

  function clearPressedFills() {
    for (const [step, seen] of nativeFills) {
      if (seen.button) clearNativeFill(step);
    }
  }

  // A page can reformat a field between pointerdown and click, clearing :autofill
  // even when its contents don't change. Keep a one-use comparison, never a password copy.
  function fillDigest(nonce: string, field: HTMLInputElement, target: LoginTarget) {
    return textFingerprint(JSON.stringify([nonce, field.type, field.autocomplete, field.value, target.account?.value]));
  }

  function observeNativeFill(field: HTMLInputElement, button?: Element) {
    if (!monitoring || field.form || !field.matches(':autofill') || verificationCodeInput(field)) return;
    if (!fillObservations.has(field)) fillObservations.set(field, 'ineligible');
    if (document.visibilityState !== 'visible' || !visible(field) ||
        !field.value || field.value.length > 16_384) return;
    const target = locateInput(field, 'native-fill');
    if (target?.kind !== 'unowned' || target.newPassword || target.onlyForFallback || (target.account?.value.length ?? 0) > 4096 ||
        (target.password !== field && !(target.account === field && hasAutocomplete(field, 'username')))) return;
    const step = target.password === field ? 'password' : 'username';
    // Keep only one widget. A new account must not inherit the previous account's password.
    const other = nativeFills.get(step === 'password' ? 'username' : 'password');
    if (other && (other.target.region !== target.region || other.target.account !== target.account ||
        verificationCodeInput(other.field) || other.field.value.length > 16_384 ||
        other.digest !== fillDigest(other.nonce, other.field, other.target))) clearNativeFill();
    else clearNativeFill(step);
    const nonce = crypto.randomUUID();
    const lifetime = button ? 2000 : 30_000;
    fillObservations.set(field, 'recorded');
    nativeFills.set(step, { field, target, parent: field.parentElement, section: field.closest(loginSections), button,
      nonce, digest: fillDigest(nonce, field, target),
      expiresAt: performance.now() + lifetime, timer: window.setTimeout(() => clearNativeFill(step), lifetime) });
  }

  function sameFillContext(seen: NativeFill, step: FillStep) {
    const previous = seen.target;
    const current = locateInput(seen.field, 'native-fill');
    if (!current || current.kind !== 'unowned' || current.region !== previous.region ||
        current.url !== previous.url || current.navigationEntry !== previous.navigationEntry ||
        current.routeRevision !== previous.routeRevision || current.newPassword || current.confirmation ||
        current.onlyForFallback) return false;
    // Parsing omits an unmarked field when the widget hides it between the two steps.
    // The remaining control must still be the original node, in its original role.
    if (step === 'username') {
      // Chrome can report the username before the password has a value. Only
      // pair it with the password subsequently observed for this same account.
      const password = previous.password ?? nativeFills.get('password')?.field ?? null;
      return current.account === seen.field && (current.password === password ||
        (!current.password && password?.isConnected && !visibleControl(password) &&
          unownedRegion(password) === previous.region));
    }
    if (current.password !== seen.field) return false;
    if (current.account === previous.account) return true;
    const user = previous.account;
    return !current.account && user?.isConnected && widgetStep?.user === user &&
      widgetStep.region === current.region && widgetStep.expiresAt > Date.now() &&
      widgetStep.parent === user.parentElement && widgetStep.scope.contains(user) &&
      widgetStep.section === user.closest(loginSections) && widgetStep.type === user.type &&
      widgetStep.autocomplete === user.autocomplete && standaloneUsernameInput(user) &&
      widgetStep.account === user.value.trim() && !visibleControl(user) && unownedRegion(user) === current.region;
  }

  function matchesNativeFill(field: HTMLInputElement, trigger: Element) {
    const step = field.type === 'password' ? 'password' : 'username';
    const seen = nativeFills.get(step);
    clearNativeFill(step);
    if (field.matches(':autofill')) return true;
    if (!seen || seen.field !== field || performance.now() >= seen.expiresAt) {
      const observation = fillObservations.get(field);
      if (observation === 'ineligible') return unmatchedLogin(`login-${step}-fill-ineligible`);
      return unmatchedLogin(observation ? `login-${step}-fill-invalidated` : `login-${step}-fill-unobserved`);
    }
    if ((seen.target.account && verificationCodeInput(seen.target.account)) ||
        seen.parent !== field.parentElement || seen.section !== field.closest(loginSections) ||
        (seen.button && seen.button !== trigger) ||
        field.value.length > 16_384 || (seen.target.account?.value.length ?? 0) > 4096 || savingValue(field) !== field.value ||
        !sameFillContext(seen, step) || fillDigest(seen.nonce, field, seen.target) !== seen.digest) {
      return unmatchedLogin(`login-${step}-fill-mismatch`);
    }
    tracePage(field.type === 'password' ? 'login-password-fill-confirmed' : 'login-username-fill-confirmed');
    return true;
  }

  function clearWidgetStep() {
    clearWidgetAttempt();
    if (widgetStep) clearTimeout(widgetStep.timer);
    widgetStep = undefined;
  }

  // Capture only an explicit username advance. Keep this fallback local to the current widget.
  function advanceWidget(region: Element, trigger: Element, fields: HTMLInputElement[]) {
    const users = fields.filter((field) => hasAutocomplete(field, 'username') && standaloneUsernameInput(field) && visible(field));
    clearWidgetStep();
    if (users.length > 1) return unmatchedLogin('login-username-ambiguous');
    if (!users.length) {
      const accountField = fields.some((field) => hasAutocomplete(field, 'username') || possibleUsername(field));
      return unmatchedLogin(accountField ? 'login-username-unavailable' : 'login-password-unavailable');
    }
    const user = users[0];
    if (verificationCodeInput(user)) return unmatchedLogin('login-username-unavailable');
    if (!sameLoginWidget(region, trigger, user)) return unmatchedLogin('login-group-unmatched');
    const account = user.value.trim();
    if (!account) return unmatchedLogin('login-username-empty');
    if (!validPreviousUsername(account)) return unmatchedLogin('login-username-invalid');
    const edited = hasCurrentEdit(user);
    const binding = parentBinding();
    if (binding) {
      splitWidget = { region, binding };
      tracePage(edited ? 'login-username-edit-verified' : 'login-username-edit-missing');
    }
    const marked = edited || matchesNativeFill(user, trigger);
    if (!marked && (!binding || savingValue(user) !== user.value)) {
      if (binding) attemptTimer = window.setTimeout(clearWidgetStep, USERNAME_TTL);
      return unmatchedLogin('login-username-source-unverified');
    }
    let scope = user.parentElement;
    while (scope && !scope.contains(trigger)) scope = scope.parentElement;
    if (!scope) {
      clearWidgetStep();
      return unmatchedLogin('login-group-unmatched');
    }
    widgetStep = { region, scope, section: user.closest(loginSections), user, account, marked,
      parent: user.parentElement, type: user.type, autocomplete: user.autocomplete,
      expiresAt: Date.now() + USERNAME_TTL, timer: window.setTimeout(clearWidgetStep, USERNAME_TTL) };
    tracePage('login-username-advanced');
    return true;
  }

  // Resolve a split login or a browser fill without an editable draft at the trusted gesture,
  // before the page's handler can remove the fields or submit through a parent document.
  function registerWidgetLogin(event: MouseEvent | KeyboardEvent, subject: Element, control: Element | null,
    epoch: SiteEpoch, retry?: SplitWidget) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
    const enter = event instanceof KeyboardEvent;
    const trigger = enter ? subject : control;
    if (!trigger) return false;
    traceWidget();
    const enterUsername = enter && directLoginFrame() && subject instanceof HTMLInputElement && hasAutocomplete(subject, 'username');
    if (enter && (!(subject instanceof HTMLInputElement) || subject.form ||
        (subject.type !== 'password' && !enterUsername))) return false;
    const action = enter ? 'enter' : unownedLoginAction(trigger);
    if (!action) {
      if (Date.now() < traceUntil && trigger.closest('form, [role="group"], [role="form"], dialog, [role="dialog"]')
          ?.querySelector('input[type="password"], input[autocomplete~="username"]')) tracePage('login-control-unmatched');
      return false;
    }
    const region = unownedRegion(trigger);
    if (!region) return unmatchedLogin('login-group-unmatched');
    const fields = unownedControls(region);
    const passwords = fields.filter((field) => field.type === 'password' && visible(field));
    const bounded = region instanceof Element && region !== document.body;
    if (action === 'forward' && (!bounded || Array.from(region.querySelectorAll(actionButtonSelector))
        .some((other) => other !== trigger && unownedLoginAction(other) && unownedRegion(other) === region))) {
      return unmatchedLogin('login-action-ambiguous');
    }
    if (!passwords.length && bounded && (!enter || enterUsername)) {
      if (!enterUsername) return advanceWidget(region, trigger, fields);
      // Enter targets the account input. Its immediate wrapper can exclude the
      // password row. Bind to the same unique action as a pointer submission.
      const buttons = Array.from(region.querySelectorAll(actionButtonSelector)).filter((button) =>
        unownedRegion(button) === region && unownedLoginAction(button));
      if (buttons.length !== 1) {
        clearWidgetStep();
        return unmatchedLogin(buttons.length ? 'login-action-ambiguous' : 'login-control-unmatched');
      }
      return advanceWidget(region, buttons[0], fields);
    }
    if (passwords.length !== 1) return unmatchedLogin('login-password-unavailable');
    const password = passwords[0];
    if (verificationCodeInput(password)) return unmatchedLogin('login-password-unavailable');
    if (enter && subject !== password) return unmatchedLogin('login-password-target-mismatch');
    if (!password.value) return unmatchedLogin('login-password-empty');
    const binding = splitWidget?.region === region ? splitWidget.binding :
      retry?.region === region && retry.password === password ? retry.binding : undefined;
    if (binding && (binding.expiresAt <= Date.now() || binding.entry !== navigation?.currentEntry?.id)) {
      clearWidgetStep();
      return unmatchedLogin('login-widget-context-changed');
    }
    if (binding && (!hasAutocomplete(password, 'current-password') || !sameLoginWidget(region, trigger, password) ||
        (splitWidget?.password && splitWidget.password !== password))) {
      return unmatchedLogin('login-fields-rejected');
    }
    const section = password.closest(loginSections);
    const step = widgetStep?.region === region && widgetStep.section === section &&
      widgetStep.scope.contains(password) && widgetStep.expiresAt > Date.now() ? widgetStep : undefined;
    const typed = !!binding && hasCurrentEdit(password);
    if (binding) {
      if (!step) tracePage('login-username-step-missing');
      tracePage(typed ? 'login-password-edit-verified' :
        userEdited.has(password) ? 'login-password-edit-changed' : 'login-password-edit-missing');
    }
    const verifiedPassword = typed || matchesNativeFill(password, trigger);
    const unverified = (code: LoginPageTraceCode) => {
      tracePage(code);
      if (!binding) return false;
      if (submission) return unmatchedLogin('login-attempt-existing');
      if (document.visibilityState !== 'visible') return unmatchedLogin('login-attempt-hidden');
      clearWidgetStep();
      clearNativeFill();
      watchWidgetAttempt({ epoch, submittedAt: Date.now() }, { region, binding, password });
      tracePage('login-reminder-pending');
      return true;
    };
    if (!verifiedPassword && (!binding || !step || savingValue(password) !== password.value)) {
      return unverified('login-password-source-unverified');
    }
    if (binding && (!step || step.user.value.trim() !== step.account ||
        (step.user.isConnected && (step.user.parentElement !== step.parent || !step.scope.contains(step.user) ||
          step.user.type !== step.type || step.user.autocomplete !== step.autocomplete)))) {
      return unverified('login-username-source-unverified');
    }
    const target = locateInput(password, 'native-fill');
    if (target?.kind !== 'unowned' || target.region !== region || target.password !== password ||
        target.newPassword || target.onlyForFallback) return unmatchedLogin('login-fields-rejected');
    if (!enter && !sameLoginWidget(region, trigger, password, target.account)) return unmatchedLogin('login-group-unmatched');
    if (binding && ((target.account && target.account !== step?.user) ||
        fields.some((field) => field !== step?.user && field !== password &&
          (hasAutocomplete(field, 'username') || (visible(field) && possibleUsername(field)))))) {
      return unverified('login-username-source-unverified');
    }
    // Parsing can retain an autofilled username even after its card has been hidden.
    if (target.account && target.account.closest(loginSections) !== section) return unmatchedLogin('login-group-unmatched');
    if (widgetStep && !step && !(target.account?.value && visibleControl(target.account))) {
      return unmatchedLogin('login-group-unmatched');
    }
    if (action === 'forward' && (!hasAutocomplete(password, 'current-password') || !step)) {
      return unmatchedLogin('login-action-ambiguous');
    }
    clearWidgetStep();
    clearNativeFill();
    tracePage('login-widget-submitting');
    const childEntry = window.top !== window && window.parent === window.top && window.frameElement
      ? target.navigationEntry : undefined;
    return registerSubmit(target, epoch, undefined, undefined, false, childEntry, step?.account, binding,
      binding ? step : undefined, verifiedPassword);
  }

  function registerAutofilledLogin(event: MouseEvent, subject: Element, epoch: SiteEpoch) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const button = subject.closest('button[type="button"], input[type="button"], [role="button"]');
    const form = button && controlForm(button);
    if (!button || !form || !visibleControl(button) || button.matches(':disabled, [aria-disabled="true"], [aria-pressed], [aria-expanded]') ||
        !/^(?:log\s*in|sign\s*in|continue(?: with password)?|weiter|继续使用密码|使用密码继续|登\s*[录錄入])$/iu.test(verificationLabel(button))) return;
    const target = locate(form, 'native', 'saving');
    if (target?.password && !target.newPassword && visible(target.password) &&
        (isAutofilled(target.password) || !hasCurrentEdit(target.password))) registerSubmit(target, epoch, button as HTMLElement);
  }

  document.addEventListener('focusin', (event) => {
    cancelAutomaticFillOnFrameFocus(event);
    if (!monitoring || !event.isTrusted || event.target === hint?.host) return;
    const input = eventInput(event);
    if (input && paypalCodeInput(input)) {
      if (hint) close();
      return;
    }
    if (input) prepareAccounts(input);
    if (input) track(input);
    if (filling?.input === input) return;
    if (hint && hint.anchor !== input) close();
    if (focusing?.input !== input) focusing = undefined;
    if (input !== initialAutofocus) initialAutofocus = null;
    if (input?.autofocus && !documentInteracted) checkInitialFocus();
  }, true);
  // Observe before document capture handlers can reformat the value or stop propagation.
  // A page update between capture phases must not turn a Chrome fill into a typed edit.
  const nativeInputEvents = new WeakSet<Event>();
  window.addEventListener('input', (event) => {
    if (!monitoring || !event.isTrusted) return;
    const input = eventInput(event);
    if (!input || input.form || !input.matches(':autofill') || paypalCodeInput(input)) return;
    nativeInputEvents.add(event);
    observeNativeFill(input);
  }, true);
  interactionRoot.addEventListener('input', (event) => {
    if (!monitoring) return;
    const input = eventInput(event);
    if (!input) return;
    invalidateWidgetEdit(input);
    if (!event.isTrusted) return;
    if (paypalCodeInput(input)) {
      if (input.form === challengeNavigation?.form) challengeNavigation = undefined;
      if (input.form === sentPayPalCodeNavigation?.form) invalidatePayPalCodeNavigation();
      return;
    }
    if (filling) close();
    const autofilled = nativeInputEvents.has(event) || input.matches(':autofill');
    if (autofilled && !input.form && oneTimeCode(input)) return;
    if (!autofilled && activeInput(document) !== input) return;
    if (!autofilled) {
      if (hasAutocomplete(input, 'username')) clearNativeFill();
      else invalidateEditedFill(event);
    }
    if (widgetStep && hasAutocomplete(input, 'username') && input.value.trim() !== widgetStep.account) clearWidgetStep();
    const current = submission;
    if (current && localSaveOffer(current) && !current.target.region.contains(input) && input.form !== current.target.region &&
        !oneTimeCode(input) && !(input.type === 'password' || possibleUsername(input))) {
      current.saveOfferInterrupted = true;
      updateSaveOffer?.();
    }
    if (!autofilled) {
      userEdited.add(input);
      editValues.set(input, input.value);
      if (!standaloneUsernameInput(input) || !validPreviousUsername(input.value.trim())) forgetUsername(input);
      else if (!(event instanceof InputEvent && event.isComposing)) {
        const region = input.form ?? unownedRegion(input);
        const target = region && locate(region, input.form ? 'native' : 'unowned');
        if (!target?.password && !target?.newPassword) recordUsername(input);
      }
    }
    filledValues.delete(input);
    track(input, autofilled ? 'autofill' : 'edit');
    if (tracked?.input !== input || (event instanceof InputEvent && event.isComposing)) return;
    if (!autofilled) {
      refreshInputCandidate(tracked.target, input);
    }
    if (tracked.source === 'autofill' || tracked.source === 'clear') {
      if (hint?.anchor === input || focusing?.input === input) close();
    } else void suggest(input, 'edit').catch(() => undefined);
  }, true);
  window.addEventListener('change', (event) => {
    if (!monitoring || !event.isTrusted) return;
    const input = eventInput(event);
    if (input && !nativeFills.get(input.type === 'password' ? 'password' : 'username')?.button) observeNativeFill(input);
  }, true);
  function invalidateWidgetEdit(input: HTMLInputElement) {
    if (widgetWindow[widgetAttempt] && splitWidget?.step && splitWidget.password === input) {
      prepareWidgetRetry();
      if (submission) abandonSubmission(submission);
      return;
    }
    if (widgetWindow[widgetAttempt] && !verificationCodeInput(input) &&
        (input.type === 'password' || hasAutocomplete(input, 'username') || possibleUsername(input))) interruptResult();
  }
  function invalidateEditedFill(event: Event) {
    const input = eventInput(event);
    if (!input) return;
    invalidateWidgetEdit(input);
    for (const [step, seen] of nativeFills) {
      if (seen.field === input || seen.target.account === input) clearNativeFill(step);
    }
    if (widgetStep?.user === input) clearWidgetStep();
  }
  document.addEventListener('secret-box-range-edited', invalidateEditedFill, true);
  document.addEventListener('secret-box-script-value', (event) => {
    if (!monitoring) return;
    const input = eventInput(event);
    if (!input || paypalCodeInput(input)) return;
    invalidateEditedFill(event);
    const current = submission;
    const hadEnteredValue = !!(editValues.get(input) || filledValues.get(input));
    if (!input.value) {
      forgetUsername(input);
      userEdited.delete(input);
      editValues.delete(input);
      filledValues.delete(input);
    }
    for (const attempt of new Set([...stagingSubmissions, stagedSubmission, submission])) {
      if (!attempt) continue;
      const fields = passwordInputs(attempt.target);
      const unownedChange = attempt.target.kind === 'unowned' && passwordChange(attempt.target) &&
        input === attempt.target.newPassword;
      if (unownedChange && attempt.changeCleared) {
        if (input.value) abandonSubmission(attempt);
      } else if (unownedChange && !input.value && hadEnteredValue) {
        attempt.changeCleared = true;
      } else if (!attempt.input && passwordChange(attempt.target) && fields.includes(input)) {
        attempt.changeCleared = fields.every((field) => !field?.value);
      } else if (attempt.input && !attempt.target.newPassword &&
          (input === attempt.target.account || input === attempt.target.password) &&
          ((!input.value && hadEnteredValue) || savingValue(input) !== input.value)) {
        abandonSubmission(attempt);
      } else if (attempt.input && !input.value && input === (attempt.target.newPassword ?? attempt.target.password)) {
        abandonSubmission(attempt);
      }
    }
    track(input, 'script');
    if (current?.input && submission === current && !current.disappeared && !current.changeCleared &&
        [current.target.account, current.target.password,
        current.target.newPassword, current.target.confirmation].includes(input)) {
      void current.staged.then((staged) => {
        if (staged && submission === current) refreshInputCandidate(locateInput(input, 'saving'), input);
      });
    }
    const prefix = hint?.anchor === input ? hint.query?.prefix
      : focusing?.input === input ? focusing.prefix : undefined;
    if (!filling && prefix && prefix !== input.value) close();
    else recheckFields();
    checkSubmission();
  }, true);
  function formReset(event: Event) {
    const form = event.target;
    if (!monitoring || !event.isTrusted || !(form instanceof HTMLFormElement)) return;
    const reset = activationTrigger instanceof Element && activationTrigger.closest('button, input');
    const userReset = (reset instanceof HTMLButtonElement || reset instanceof HTMLInputElement) &&
      reset.form === form && reset.type === 'reset';
    pendingFormResets.set(form, { event, userReset });
    queueMicrotask(() => {
      if (event.eventPhase === Event.NONE) flushFormResets();
      else setTimeout(flushFormResets, 0);
    });
  }

  function flushFormResets() {
    for (const [form, { event, userReset }] of pendingFormResets) {
      if (event.eventPhase !== Event.NONE) continue;
      pendingFormResets.delete(form);
      if (!monitoring || event.defaultPrevented) continue;
      for (const field of form.elements) {
        if (!(field instanceof HTMLInputElement)) continue;
        forgetUsername(field);
        userEdited.delete(field);
        editValues.delete(field);
        filledValues.delete(field);
      }
      if (tracked?.input.form === form) track(tracked.input, 'clear');
      for (const attempt of new Set([...stagingSubmissions, stagedSubmission, submission])) {
        if (!attempt || submissionForm(attempt) !== form) continue;
        if (!attempt.input && passwordChange(attempt.target)) {
          attempt.changeCleared = passwordInputs(attempt.target).every((field) => !field?.value);
          if (submission === attempt) checkSubmission();
        } else if ((attempt.input || userReset) && (attempt.target.newPassword ?? attempt.target.password)?.value === '') {
          abandonSubmission(attempt);
        }
      }
      if (hint?.target?.region === form || focusing?.target.region === form) close();
    }
  }
  document.addEventListener('reset', formReset, true);
  function suggestAfterFlutterClick(view: Element, clicked: HTMLInputElement | null, previous: HTMLInputElement | null,
    epoch: SiteEpoch, revision: number) {
    // Flutter's target listener can focus the semantic input after our capture listener.
    setTimeout(() => {
      if (revision !== clickRevision || !sameSiteEpoch(epoch, monitoring)) return;
      const active = activeInput(document);
      if (active && (clicked ? active === clicked : active !== previous) &&
          active.closest('flutter-view') === view && flutterRegion(active)) {
        void suggest(active, 'click').catch(() => undefined);
      }
    }, 0);
  }

  document.addEventListener('pointerdown', (event) => {
    if (event.isTrusted) {
      clearPressedFills();
      documentInteracted = true;
      lastActivationAt = Date.now();
    }
    if (!monitoring || !event.isTrusted || event.button !== 0) return;
    const subject = event.composedPath()[0];
    const button = subject instanceof Element && subject.closest(actionButtonSelector);
    if (button && !event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey && unownedLoginAction(button)) {
      const region = unownedRegion(button);
      if (region) {
        const fields = unownedControls(region).filter(visible);
        const passwords = fields.filter((field) => field.type === 'password');
        const candidates = passwords.length ? passwords : fields.filter((field) => hasAutocomplete(field, 'username'));
        if (candidates.length === 1 && sameLoginWidget(region, button, candidates[0])) observeNativeFill(candidates[0], button);
      }
    }
    const view = subject instanceof Element && subject.closest('flutter-view');
    flutterPress = view ? { view, before: activeInput(document), at: performance.now() } : undefined;
  }, true);
  document.addEventListener('pointercancel', clearPressedFills, true);
  interactionRoot.addEventListener('click', (event) => {
    if (event.isTrusted) {
      documentInteracted = true;
      if (event.button === 0) {
        markActivation(event);
        recordResultInteraction(event);
        clearPressedFills();
      }
    }
    const epoch = monitoring;
    if (epoch && event.isTrusted && event.button === 0) {
      const revision = ++clickRevision;
      const press = flutterPress;
      flutterPress = undefined;
      if (filling) close();
      const subject = event.composedPath()[0];
      const control = subject instanceof Element ? submitControl(subject.closest('button, input')) : null;
      if (subject instanceof Element) recordUsernameAdvance(subject.closest('button, input[type="button"], [role="button"]'));
      if (control?.form && !control.matches(':disabled')) {
        gestureForm = control.form;
      } else {
        gestureForm = undefined;
        if (subject instanceof Element && registerScriptLogin(subject.closest('a[href]'), epoch)) return;
        if (subject instanceof Element) registerAutofilledLogin(event, subject, epoch);
        registerFlutterSubmit(event, epoch);
      }
      if (event.target === hint?.host) return;
      const input = eventInput(event);
      if (input && paypalCodeInput(input)) return;
      if (automaticFill && input !== automaticFill.target.account && input !== automaticFill.target.password) {
        automaticFill = undefined;
      }
      const view = input?.closest('flutter-view') ?? (subject instanceof Element ? subject.closest('flutter-view') : null);
      if (view && (!input || flutterRegion(input))) {
        const previous = press?.view === view && performance.now() - press.at <= 1000 ? press.before : activeInput(document);
        suggestAfterFlutterClick(view, input, previous, epoch, revision);
      } else if (input) {
        const automatic = requestAutomaticFill(event, input);
        void (async () => {
          if (!await automatic && revision === clickRevision) await suggest(input, 'click');
        })().catch(() => undefined);
      } else if (hint || focusing) close();
      else if (!control) void requestAutomaticFill(event);
    }
  }, true);
  document.addEventListener('focusout', () => {
    const current = hint;
    if (!current) return;
    setTimeout(() => {
      if (hint === current && !ownsFocus(current)) close();
    }, 0);
  }, true);
  interactionRoot.addEventListener('keydown', (event) => {
    if (!event.isTrusted) return;
    documentInteracted = true;
    lastActivationAt = Date.now();
    const enter = event.key === 'Enter' && !event.isComposing && !event.repeat;
    if (enter) {
      markActivation(event);
      if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) recordResultInteraction(event);
    }
    const epoch = monitoring;
    const input = eventInput(event);
    if (input && paypalCodeInput(input)) return;
    if (epoch && enter) {
      if (input && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) recordUsernameAdvance(input, true);
      if (input?.form) {
        const target = locateInput(input);
        if (target) {
          gestureForm = input.form;
          if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
              !input.form.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]')) {
            const links = [...input.form.querySelectorAll('a[href]')].filter(scriptLoginLink);
            if (links.length === 1) registerScriptLogin(links[0], epoch);
          }
        }
      }
      if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (!input?.form) registerFlutterSubmit(event, epoch);
      }
    }
    if (event.key === 'Escape') {
      clickRevision++;
      if (widgetWindow[widgetAttempt]) interruptResult(false, 'cancelled');
      if (hint || focusing) close();
      else if (submission && localSaveOffer(submission) && submission.activeField.closest(loginDialogSelector)?.contains(input)) {
        saveOfferCancelled = true;
        updateSaveOffer?.();
        interruptResult(false, 'cancelled');
      }
    }
    if (input && !event.isComposing && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      if (hint && hint.anchor === input && hint.hasSuggestions && hint.target &&
          input.value.length <= maximumSuggestionLength && caretAtEnd(input) && unchanged(hint.target)) {
        event.preventDefault();
        hint.iframe.focus();
        postHintMessage(hint, { type: 'secret-box-focus', hintId: hint.id, last: event.key === 'ArrowUp' });
      } else void suggest(input, 'arrow').catch(() => undefined);
    } else if ((event.key === 'Tab' || (!input && event.key === ' ')) &&
        !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey) {
      void requestAutomaticFill(event, input);
    }
  }, true);

  function markActivation(event: Event) {
    activation = event;
    activationTrigger = event.composedPath()[0] ?? event.target ?? undefined;
    lastActivationAt = Date.now();
    setTimeout(() => {
      if (activation !== event) return;
      activation = undefined;
      activationTrigger = undefined;
      gestureForm = undefined;
    }, 0);
  }

  function onFormSubmit(event: Event) {
    if (!event.isTrusted || !(event instanceof SubmitEvent) || !(event.target instanceof HTMLFormElement)) return;
    flushFormResets();
    revokeInvalidUsernames();
    if (paypalAccountAwaiting && paypalCodeForm(event.target)) {
      const trigger = activationTrigger;
      const enter = activation instanceof KeyboardEvent && trigger instanceof HTMLInputElement &&
        !activation.altKey && !activation.ctrlKey && !activation.metaKey && !activation.shiftKey &&
        trigger.form === event.target && paypalCodeInput(trigger);
      const click = !!event.submitter && trigger instanceof Element && event.submitter.contains(trigger);
      if ((enter || click) && (!event.submitter || paypalCodeControl(event.submitter)) && (!competingResultAction || paypalManualInteraction)) {
        paypalVerificationSeen = true;
        invalidatePayPalCodeNavigation();
        recordVerificationNavigation(event.target, event.submitter, true, true);
      }
      return;
    }
    if (submission?.navigationOnly && submissionForm(submission) !== event.target) abandonSubmission(submission);
    if (activation && challengeNavigation?.form === event.target && challengeNavigation.until >= performance.now()) {
      if (!event.submitter || verificationControl(event.submitter)) recordVerificationNavigation(event.target, event.submitter, true);
      else interruptResult();
      if (paypalAuthenticationPage && submission?.previousPayPalCompletion) return;
    }
    const epoch = monitoring;
    if (!epoch) return;
    gestureForm = undefined;
    const form = event.target;
    if (nativeSubmissions.has(form) && !nativeSubmissions.get(form)?.event.defaultPrevented) return;
    const target = locate(form, 'native', 'saving');
    const previous = submission;
    if (target && registerSubmit(target, epoch, event.submitter) && submission && submission !== previous &&
        submissionForm(submission) === form) {
      const observed = { event, attempt: submission };
      nativeSubmissions.set(form, observed);
      setTimeout(() => {
        if (nativeSubmissions.get(form) === observed) nativeSubmissions.delete(form);
      }, 0);
    }
  }
  document.addEventListener('submit', onFormSubmit, true);

  function onFormData(event: Event) {
    if (!event.isTrusted || !(event.target instanceof HTMLFormElement)) return;
    flushFormResets();
    revokeInvalidUsernames();
    const observed = { form: event.target };
    recentFormData = observed;
    setTimeout(() => { if (recentFormData === observed) recentFormData = undefined; }, 0);
    const native = nativeSubmissions.get(observed.form);
    // FormData constructed by a submit handler is dispatched before that submit event finishes.
    if (native && native.event.currentTarget === null && !native.event.defaultPrevented) {
      nativeSubmissions.delete(observed.form);
      const observedAt = Date.now();
      setTimeout(() => {
        const { form } = observed;
        const submitter = native.event.submitter;
        if (!form.isConnected || !sameSiteEpoch(monitoring, native.attempt.epoch) || !targetsMainFrame(form, submitter)) return;
        const url = formAction(form, submitter);
        const action = url && navigationAddress(url);
        if (action) void ask({ type: 'site-native-top', epoch: native.attempt.epoch, formId: native.attempt.target.id,
          submissionId: native.attempt.id, action, observedAt }).catch(() => undefined);
      }, 0);
    }
    if (!navigation && monitoring && activation && (gestureForm ?? tracked?.input.form) === observed.form && !paypalCodeForm(observed.form)) {
      registerNativeNavigation(observed.form, monitoring);
    }
  }
  document.addEventListener('formdata', onFormData, true);

  function registerNativeNavigation(form: HTMLFormElement, epoch: SiteEpoch, submitter?: HTMLElement) {
    if (submission && submissionForm(submission) === form && !submission.input) return false;
    const target = locate(form, 'native', 'saving');
    const field = target?.newPassword ?? target?.password;
    return !!target && !!field && registerSubmit(target, epoch, submitter, field, true);
  }

  function refreshInputCandidate(target: LoginTarget | null, input: HTMLInputElement) {
    if (!monitoring) return;
    const current = submission;
    if (!savingValue(input)) {
      let cleared = false;
      for (const attempt of new Set([...stagingSubmissions, stagedSubmission, current])) {
        if (attempt && input === (attempt.target.newPassword ?? attempt.target.password)) {
          abandonSubmission(attempt);
          cleared = true;
        }
      }
      if (cleared) return;
    }
    if (target && registerSubmit(target, monitoring, undefined, input)) return;
    if (current && !current.succeeded && (current.target.region === target?.region ||
        [current.target.account, current.target.password, current.target.newPassword, current.target.confirmation].includes(input))) {
      abandonSubmission(current);
    }
  }

  function forgetUsername(input: HTMLInputElement) {
    if (!usernameFields.delete(input) || !monitoring) return;
    void ask({ type: 'site-username', account: '', edited: true, fieldId: nodeId(input),
      observedAt: Date.now(), epoch: monitoring }).catch(() => undefined);
  }

  function paypalEmailField(input: unknown): input is HTMLInputElement {
    return input instanceof HTMLInputElement && ['login_email', 'email'].includes(input.name) &&
      ['email', 'tel', 'text', 'hidden'].includes(input.type) && !input.matches(':disabled');
  }

  function recordUsernameAdvance(control: Element | null, enter = false) {
    if (!usernameFields.size || !control || !visibleControl(control) || control.matches(':disabled, [aria-disabled="true"]') ||
        (!enter && !/^(?:continue|next|sign\s*in|log\s*in|继续|下一步|登录)$/iu.test(verificationLabel(control)))) return;
    const candidates = [...usernameFields].filter(([input, candidate]) => candidate.marked && visible(input) &&
      (enter ? control === input : (input.form ?? unownedRegion(input))?.contains(control)));
    if (candidates.length === 1) {
      const [input] = candidates[0];
      const action = input.form && formAction(input.form, control, true);
      recordUsername(input, action ? navigationAddress(action) : undefined, 'frame');
    }
  }

  function recordUsername(input: HTMLInputElement, action?: string, continuation?: 'frame' | 'parent' | 'top') {
    if (!input.form && directLoginFrame() && hasAutocomplete(input, 'username') &&
        !visibleLoginPasswords().length && parentBinding()) return;
    const account = savingValue(input).trim();
    const previous = usernameFields.get(input);
    if (!validPreviousUsername(account) || !standaloneUsernameInput(input) ||
        ((action || continuation) && userEdited.has(input) && (!previous || previous.expiresAt < Date.now()))) {
      forgetUsername(input);
      return;
    }
    const marked = hasAutocomplete(input, 'username') || (window.top === window && !!input.form &&
      paypalEmailField(input) && isPayPalAccountLogin(location.href) && !!paypalAccountFingerprint(account));
    const observedAt = Date.now();
    usernameFields.delete(input);
    const oldest = usernameFields.keys().next().value;
    if (usernameFields.size >= 32 && oldest) forgetUsername(oldest);
    usernameFields.set(input, { account, marked, expiresAt: observedAt + USERNAME_TTL });
    if (monitoring) void ask({ type: 'site-username', account, action, edited: userEdited.has(input),
      fieldId: nodeId(input), marked, observedAt, continuation, epoch: monitoring }).catch(() => undefined);
  }

  function usernameFor(region: Element | ShadowRoot) {
    const now = Date.now();
    const fields = new Set(credentialControls(region));
    const recent = Array.from(usernameFields).flatMap(([input, candidate]) =>
      !fields.has(input) && candidate.marked && standaloneUsernameInput(input) && candidate.expiresAt >= now ? [candidate] : []);
    return recent.sort((left, right) => right.expiresAt - left.expiresAt)[0];
  }

  function activatedLogin(target: LoginTarget, submitter?: HTMLElement | null) {
    if (!(activation instanceof MouseEvent || activation instanceof KeyboardEvent) ||
        activation.altKey || activation.ctrlKey || activation.metaKey || activation.shiftKey) return false;
    // These two paths have already checked the exact login control or Enter target.
    if (target.kind !== 'native') return true;
    if (activation instanceof KeyboardEvent && (activationTrigger === target.password || activationTrigger === target.account)) return true;
    return !!submitter && activationTrigger instanceof Element && submitter.contains(activationTrigger) && visibleControl(submitter);
  }

  function attributedLogin(target: LoginTarget, account: string, step?: typeof widgetStep) {
    const password = target.password;
    if (!password || !visible(password) || target.onlyForFallback || !validPreviousUsername(account) ||
        verificationCodeInput(password) || savingValue(password) !== password.value) return false;
    if (step) return step.account === account && step.user.value.trim() === account;
    const user = target.account;
    if (!user || !visible(user) || verificationCodeInput(user) || user.value.trim() !== account) return false;
    if (target.kind === 'flutter') return true; // flutterRegionFields requires one labelled pair.
    return !credentialControls(target.region).some((field) => field !== password && field !== user && visible(field) &&
      (field.type === 'password' || hasAutocomplete(field, 'username') || possibleUsername(field) || verificationCodeInput(field)));
  }

  function registerSubmit(target: LoginTarget, epoch: SiteEpoch, submitter?: HTMLElement | null,
    input?: HTMLInputElement, navigationOnly = false, childEntry?: string, advancedAccount?: string, binding?: ParentBinding,
    step?: typeof widgetStep, verifiedPassword = false) {
    // Do not turn edits in a split widget into a second, less constrained submission.
    if (target.kind === 'unowned' && splitWidget?.region === target.region) return false;
    if (binding && (input || !childEntry || !advancedAccount || binding.entry !== childEntry)) return false;
    if (document.visibilityState !== 'visible') {
      if (binding) tracePage('login-attempt-hidden');
      if (!input) tracePage('login-fields-rejected');
      return false;
    }
    const form = target.region instanceof HTMLFormElement ? target.region : undefined;
    const action = form && formAction(form, submitter);
    const declaredAction = form && formAction(form, submitter, true);
    const address = action && navigationAddress(action);
    const actions = address ? [address] : [];
    if (!target.password && !target.newPassword) {
      const account = target.account && savingValue(target.account).trim();
      if (input || !account) return false;
      if (target.account) {
        const destination = (submitter?.getAttribute('formtarget') ?? form?.target)?.toLowerCase();
        const activated = activation instanceof KeyboardEvent ? activationTrigger === target.account :
          activationTrigger instanceof Element && submitter?.contains(activationTrigger);
        const continuation = form && activated
          ? destination === '_top' ? 'top' : destination === '_parent' ? 'parent' : 'frame' : undefined;
        recordUsername(target.account, continuation && !declaredAction ? undefined : actions[0], continuation);
      }
      return true;
    }
    const flow = usernameFor(target.region);
    const paypalLogin = window.top === window && !target.newPassword && isPayPalAccountLogin(location.href);
    // Split login can hide the already submitted email while collecting the password.
    const paypalEmail = paypalLogin && form
      ? Array.from(new Set(['login_email', 'email'].map((name) => form.elements.namedItem(name)))).filter(paypalEmailField)
      : [];
    const paypalValue = paypalEmail.length === 1 && paypalAccountFingerprint(paypalEmail[0].value) ? paypalEmail[0].value : '';
    const accountValue = binding ? advancedAccount ?? '' : paypalValue || (target.account ? savingValue(target.account) : '');
    const account = paypalLogin && !paypalAccountFingerprint(accountValue) ? '' : accountValue.trim();
    const passwordField = (target.newPassword ?? target.password)!;
    const credentials = { account: account || advancedAccount || flow?.account || '',
      password: savingValue(passwordField) };
    const currentPassword = target.newPassword && target.password ? savingValue(target.password) : undefined;
    const submittedAccount = account ? accountValue : credentials.account;
    const changePassword = passwordChange(target);
    // Site scripts can replace a previously edited value without a trusted
    // input event. Never submit the earlier account or password in its place.
    if (!target.newPassword && (credentials.password !== passwordField.value ||
        (target.account && savingValue(target.account) !== target.account.value))) {
      if (submission?.input && submission.target.region === target.region) abandonSubmission(submission);
      return unmatchedLogin('login-fields-rejected');
    }
    if (!validLoginCredentials(credentials, currentPassword)) {
      if (!input) tracePage('login-fields-rejected');
      return false;
    }
    const marked = binding ? !!step?.marked && verifiedPassword :
      isAutofilled(passwordField) || hasCurrentEdit(passwordField);
    const unmarkedLogin = !target.newPassword && !marked;
    const previouslyAuthenticated = !navigationOnly && window.top === window && pageReportsAuthentication();
    if (unmarkedLogin && previouslyAuthenticated) return unmatchedLogin('login-fields-rejected');
    if (unmarkedLogin && loginCandidateState({ marked, submitted: !input && activatedLogin(target, submitter),
        attributed: attributedLogin(target, credentials.account, step), authenticated: false }) === 'reject') {
      return unmatchedLogin('login-fields-rejected');
    }
    if (!input) close();
    const id = crypto.randomUUID();
    stopSaveOfferObservation?.();
    lastSaveOffer = undefined;
    saveOfferCancelled = false;
    const submittedAt = lastSubmittedAt = Math.max(Date.now(), lastSubmittedAt + 0.01);
    const fromInput = !!input && !navigationOnly;
    const usernameStep = credentials.account ? undefined : 'marked';
    const generated = generatedFields.get(passwordField);
    const generatedId = generated?.password === credentials.password && generated.password === passwordField.value &&
      generated.route === routeRevision && (!target.confirmation || target.confirmation.value === generated.password)
      ? generated.id : undefined;
    const saved = savedFills.get(target.region);
    const savedAccount = saved && (target.account
      ? credentials.account === saved.account && target.account.value === saved.account &&
        (saved.accountField === target.account || saved.accountField === null)
      : credentials.account === saved.account || credentials.account === '');
    const filledItemId = saved && savedAccount && saved.passwordField === passwordField &&
      saved.passwordField.value === saved.password && credentials.password === saved.password
      ? saved.itemId : undefined;
    const staged = ask<boolean>({ type: fromInput ? 'site-input' : 'site-submit', formId: target.id, id, submittedAt, credentials,
      previousInputId: !input && submission?.input && submission.target.id === target.id ? submission.id : undefined,
      actions, currentPassword, newPasswordOnly: !!target.newPassword && !target.password, epoch, navigationOnly, usernameStep, generatedId,
      filledItemId, unmarkedLogin,
      scriptSubmit: submitter instanceof HTMLAnchorElement, childEntry, widgetSubmission: !!binding,
      onlyForFallback: target.onlyForFallback || credentials.password.length <= 1,
      signature: {
        action: declaredAction ? actions[0] : undefined,
        actionFingerprint: declaredAction ? navigationFingerprint(declaredAction) : undefined,
        formMethod: form && formMethod(form, submitter),
        implicitMethod: form && !form.hasAttribute('method') && !submitter?.hasAttribute('formmethod'),
        accountField: fieldName(target.account), passwordField: fieldName(target.password), newPasswordField: fieldName(target.newPassword),
        formId: nodeId(target.region), accountId: nodeId(target.account), passwordId: nodeId(target.password),
        accountHash: submittedAccount && submittedAccount.length <= 4096 ? textFingerprint(submittedAccount) : undefined,
        changePassword,
        changePasswordFields: changePassword ? { current: fieldName(target.password), fresh: fieldName(target.newPassword),
          confirmation: fieldName(target.confirmation) } : undefined,
      } }).catch(() => false);
    const node = target.region.getRootNode();
    const root = node instanceof ShadowRoot ? node : document;
    const expiresAt = submittedAt + (fromInput ? INPUT_TTL : HINT_TTL);
    const previousPayPalCompletion = paypalLogin && !fromInput ? new Set(paypalCompletionLabels()) : undefined;
    if (previousPayPalCompletion) {
      competingResultAction = false;
      paypalManualInteraction = false;
      paypalVerificationSeen = false;
      challengeNavigation = undefined;
    }
    const current: Submission = { target, epoch, id, staged, root, input: fromInput, navigationOnly, submittedAt, expiresAt, generatedPassword: !!generatedId,
      unmarkedLogin, previousWidgetFailure: !!binding && widgetFailed(),
      previouslyAuthenticated,
      activeField: input ?? passwordField, autofill: !!input && isAutofilled(input),
      previousFailures: visibleFailures(root), previousPayPalCompletion,
      previousOfferFailures: !navigationOnly && window.top === window ? saveOfferFailures(root) : undefined,
      previousVerification: new Set(visibleVerificationInputs()),
      previousPasswords: new Set(visibleLoginPasswords(root)),
      succeeded: false, disappeared: false };
    const revision = submissionRevision;
    stagingSubmissions.add(current);
    watchSubmission(current);
    if (binding) watchWidgetAttempt({ epoch, submittedAt: Math.floor(submittedAt), submissionId: id },
      { region: target.region, binding, password: passwordField, step });
    void staged.then((accepted) => {
      if (!stagingSubmissions.delete(current) || revision !== submissionRevision) return;
      if (accepted) {
        for (const field of credentialControls(target.region)) forgetUsername(field);
        if (!stagedSubmission || stagedSubmission.submittedAt <= submittedAt) stagedSubmission = current;
        if (submission === current) checkSubmission();
      } else if (submission === current) resumeStagedSubmission();
    });
    function expireSubmission() {
      if (submission !== current && stagedSubmission !== current) return;
      const remaining = current.expiresAt - Date.now();
      if (remaining > 0) {
        setTimeout(expireSubmission, remaining);
        return;
      }
      if (stagedSubmission === current) stagedSubmission = undefined;
      if (submission === current) clearSubmission();
    }
    setTimeout(expireSubmission, Math.max(0, expiresAt - Date.now()));
    return true;
  }

  window.addEventListener('message', (event) => {
    const current = hint;
    if (!current || event.source !== current.iframe.contentWindow || event.origin !== extensionOrigin) return;
    if (event.data?.type === 'secret-box-ready') {
      current.ready = true;
      sendQuery(current);
    } else if (event.data?.type === 'secret-box-unavailable') {
      close();
    } else if (event.data?.type === 'secret-box-size' && Number.isFinite(event.data.height)) {
      current.iframe.style.height = `${Math.max(42, Math.min(event.data.height, innerHeight - 28))}px`;
      position(current);
    } else if ((event.data as Partial<HintState> | undefined)?.type === 'secret-box-state' &&
        event.data.revision === current.query?.revision &&
        typeof event.data.hasSuggestions === 'boolean') {
      if (document.visibilityState !== 'visible' || !ownsFocus(current) || !current.target || !unchanged(current.target)) {
        close();
        return;
      }
      current.hasSuggestions = event.data.hasSuggestions;
      current.host.style.setProperty('visibility', current.hasSuggestions ? 'visible' : 'hidden', 'important');
      if (current.hasSuggestions) position(current);
    } else if (event.data?.type === 'secret-box-dismissed') {
      const anchor = current.anchor;
      close(false);
      if (anchor?.isConnected) {
        anchor.focus();
        focusing = undefined;
      }
    } else if (event.data?.type === 'secret-box-leave') {
      setTimeout(() => {
        if (hint === current && !ownsFocus(current)) close();
      }, 0);
    }
  });
  window.addEventListener('scroll', () => {
    if (hint || focusing) close();
  }, true);
  window.addEventListener('resize', () => { if (hint) position(hint); }, true);
  function routeChanged() {
    routeRevision++;
    if (splitWidget) tracePage('login-widget-context-changed');
    clearNativeFill();
    clearWidgetStep();
    if (hint || focusing) close();
    tracked = undefined;
    toolbarTarget = undefined;
    toolbarField = undefined;
    automaticFill = undefined;
    automaticallyFilled = new WeakSet();
    clickRevision++;
    flutterPress = undefined;
    checkSubmission();
  }
  window.addEventListener('hashchange', routeChanged);
  window.addEventListener('popstate', routeChanged);
  navigation?.addEventListener('currententrychange', routeChanged);
  window.addEventListener('pagehide', () => {
    if (savePanel) closeSavePanel(savePanel);
    clearNativeFill();
    ++monitorRequest;
    flushFormResets();
    revokeInvalidUsernames();
    stopResultObservation?.();
    stopSaveOfferObservation?.();
    challengeNavigation = undefined;
    sentPayPalCodeNavigation = undefined;
    paypalVerificationSeen = false;
    paypalAccountAwaiting = false;
    signedOutResultSeen = false;
    resultCompletionSeen = false;
    stopPageObservation();
    document.dispatchEvent(new Event('secret-box-stop-script-observer'));
    close();
    clearSubmission();
    usernameFields.clear();
    clearWidgetStep();
    clickRevision++;
    flutterPress = undefined;
    toolbarTarget = undefined;
    toolbarField = undefined;
    automaticFill = undefined;
    monitoring = null;
  });
  window.addEventListener('pageshow', (event) => {
    if (event.isTrusted && event.persisted) checkMonitoring();
  });
  window.addEventListener('blur', (event) => {
    if (event.isTrusted) automaticFill = undefined;
  });
  document.addEventListener('visibilitychange', (event) => {
    if (!event.isTrusted) return;
    if (document.visibilityState !== 'visible') clearNativeFill();
    if (document.visibilityState === 'visible') {
      if (!monitoring) checkMonitoring();
      else {
        prepareAccounts();
        suggestInitialFocus();
      }
      if (submission) checkSubmission();
      else checkPending();
    } else {
      automaticFill = undefined;
      if ((hint && !ownsFocus(hint)) || focusing) close();
    }
  });

  function notifyFieldEdited(input: HTMLInputElement) {
    input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setField(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    notifyFieldEdited(input);
  }

  async function fillAutomatically(message: Extract<PageCommand, { type: 'form-fill' }>) {
    const current = automaticFill;
    const { formId, credentials, expiresAt, grantId } = message;
    if (!current || current.id !== message.automatic || current.started || !grantId || current.target.id !== formId) return false;
    current.started = true;
    if (!await ask<boolean>({ type: 'site-fill-check', grantId, epoch: current.epoch })) return false;
    const { target } = current;
    if (automaticFill !== current || !sameSiteEpoch(current.epoch, monitoring) || Date.now() >= expiresAt ||
        current.account !== (target.account?.value || undefined) || (current.account && current.account !== credentials.account) ||
        !canDeliverAutomaticFill(target)) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) return false;
    const account = credentials.account && !current.account ? target.account : null;
    if (account) {
      setter.call(account, credentials.account);
      if (account.value !== credentials.account) {
        setter.call(account, '');
        return false;
      }
    }
    setter.call(target.password, credentials.password);
    if (target.password.value !== credentials.password) {
      if (account) setter.call(account, '');
      setter.call(target.password, '');
      return false;
    }
    automaticallyFilled.add(target.password);
    const fields = [[account, credentials.account], [target.password, credentials.password]] as const;
    for (const [field, value] of fields) {
      if (!field) continue;
      filledValues.set(field, value);
      editValues.delete(field);
    }
    if (hint?.target === target) close();
    for (const [field] of fields) {
      if (field?.isConnected && target.url === location.href) notifyFieldEdited(field);
    }
    if (automaticFill === current && unchanged(target) && target.password.value === credentials.password) {
      savedFills.set(target.region, { itemId: message.itemId, account: credentials.account, password: credentials.password,
        accountField: account, passwordField: target.password });
      track(target.password, 'autofill');
      refreshInputCandidate(locateInput(target.password, 'saving'), target.password);
    }
    return true;
  }

  function waitForEditingFrame(): Promise<boolean> {
    return new Promise((resolve) => {
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      const timer = setTimeout(() => {
        cancelAnimationFrame(frame);
        resolve(false);
      }, 300);
    });
  }

  async function fill(formId: string, credentials: Credentials, expiresAt: number, hintId?: string,
    grantId?: string, itemId?: string): Promise<boolean> {
    const target = hintId ? hintTarget(formId, hintId) : toolbarTarget;
    if (!target || target.id !== formId || filling || (hintId && !hint?.hasSuggestions)) return false;
    automaticFill = undefined;
    const current = hint;
    const operation = target.kind === 'flutter' && current && hintId && target.account
      ? { hint: current, input: target.account } : undefined;
    if (target.kind === 'flutter' && (!operation || !grantId)) return false;
    filling = operation;

    const valid = () => Date.now() < expiresAt && document.visibilityState === 'visible' && unchanged(target) &&
      (!hintId || hintTarget(formId, hintId) === target) && (!operation || filling === operation);

    try {
      if (hintId && !operation && (!grantId || !await ask<boolean>({ type: 'site-fill-check', grantId, epoch: current!.epoch }))) return false;
      const account = credentials.account && target.account && visible(target.account) &&
        (current?.anchor !== target.password || !target.account.value || isAutofilled(target.account)) ? target.account : null;
      const password = target.password && visible(target.password) ? target.password : null;
      const fields = [[account, credentials.account], [password, credentials.password]] as const;
      if (!fields.some(([field]) => field !== null)) return false;
      for (const [field, value] of fields) {
        if (!field) continue;
        if (!valid()) return false;
        if (operation) {
          operation.input = field;
          field.focus({ preventScroll: true });
          if (!await waitForEditingFrame() || activeInput(document) !== field || !valid()) return false;
          if (!grantId || !await ask<boolean>({ type: 'site-fill-check', grantId, epoch: operation.hint.epoch }) ||
              activeInput(document) !== field || !valid()) return false;
        }
        setField(field, value);
        if (field.value === value) {
          filledValues.set(field, value);
          editValues.delete(field);
        }
      }
      if (!valid() || fields.some(([field, value]) => field && field.value !== value)) return false;
      if (password && itemId) {
        savedFills.set(target.region, { itemId, account: credentials.account, password: credentials.password,
          accountField: account, passwordField: password });
      }
      if (hintId && password && current?.anchor?.type === 'password') acceptedPasswordFields.set(target.region, password);
      const filled = password ?? account;
      if (filled) {
        track(filled, 'autofill');
        refreshInputCandidate(locateInput(filled, 'saving'), filled);
      }
      return true;
    } finally {
      if (operation && filling === operation) {
        filling = undefined;
        if (hint === operation.hint && operation.hint.anchor?.isConnected) {
          operation.hint.anchor.focus({ preventScroll: true });
        }
      }
    }
  }

  function editableField(field: ManualFillField) {
    const input = activeInput(document);
    if (!input || !visible(input)) return null;
    if (field === 'password') return input.type === 'password' ? input : null;
    return ['text', 'email', 'search', 'tel', 'url', 'password'].includes(input.type) ? input : null;
  }

  function manualInput(formId: string, field: ManualFillField) {
    const target = toolbarField;
    if (target?.id !== formId || target.field !== field || target.url !== location.href ||
        target.route !== routeRevision || Date.now() >= target.expiresAt || document.visibilityState !== 'visible' ||
        editableField(field) !== target.input) return null;
    return target.input;
  }

  async function deliverFill(message: Extract<PageCommand, { type: 'form-fill' }>) {
    if (message.automatic) return fillAutomatically(message);
    if (!message.hintId) {
      // A toolbar message can wait in a suspended tab while the vault is locked.
      if (!message.grantId || Date.now() >= message.expiresAt) return false;
      const epoch = monitoring ?? (await ask<{ epoch: SiteEpoch | null }>({ type: 'site-status' }))?.epoch;
      if (!epoch || !await ask<boolean>({ type: 'site-fill-check', grantId: message.grantId, epoch })) return false;
    }
    if (message.field) return fillManualField(message);
    return fill(message.formId, message.credentials, message.expiresAt, message.hintId, message.grantId, message.itemId);
  }

  function fillManualField(message: Extract<PageCommand, { type: 'form-fill' }>) {
    const { field } = message;
    if (!field || Date.now() >= message.expiresAt) return false;
    const input = manualInput(message.formId, field);
    toolbarField = undefined;
    if (!input) return false;
    const value = message.credentials[field];
    setField(input, value);
    if (input.value !== value) return false;
    filledValues.set(input, value);
    editValues.delete(input);
    track(input, 'autofill');
    refreshInputCandidate(locateInput(input, 'saving'), input);
    return true;
  }

  function generationFields(target: LoginTarget) {
    const fresh = target.newPassword;
    if (!fresh || !hasAutocomplete(fresh, 'new-password') || target.acceptsWebAuthn || fresh.type !== 'password') return;
    const fields = [fresh];
    if (target.confirmation) fields.push(target.confirmation);
    if (fields.some((field) => !visible(field) || field.value)) return;
    const minimum = Math.max(MINIMUM_GENERATED_PASSWORD_LENGTH, ...fields.map((field) => field.minLength));
    const maximum = Math.min(128, ...fields.map((field) => field.maxLength < 0 ? 128 : field.maxLength));
    if (minimum <= maximum) return { fresh, fields, length: Math.min(Math.max(20, minimum), maximum) };
  }

  function generateTarget(formId: string, hintId: string) {
    const target = hintTarget(formId, hintId);
    const generation = target && hint?.anchor === target.newPassword && generationFields(target);
    if (!target || !generation || !hint?.hasSuggestions) return;
    return { target, ...generation };
  }

  function framePosition(parent: Window, child: Window | null) {
    if (!child) return -1;
    for (let index = 0; index < parent.length; index++) {
      if (parent.frames[index] === child) return index;
    }
    return -1;
  }

  function onMessage(message: PageCommand, sender: chrome.runtime.MessageSender, respond: (value: unknown) => void) {
    if (sender.tab || !message || !runtimeCall((_, id) => sender.id === id)) return false;
    switch (message.type) {
      case 'save-panel-show':
        void showSavePanel(message.hintId, message.panelId).then(respond, () => respond(false));
        return true;
      case 'save-panel-check':
        if (!savePanel || savePanel.id !== message.panelId) respond(false);
        else if (!message.visible) respond(panelMounted(savePanel));
        else {
          void checkPanelVisibility(savePanel).then(respond, () => respond(false));
          return true;
        }
        break;
      case 'save-panel-close':
        if (savePanel?.id === message.panelId) {
          closeSavePanel(savePanel);
          respond(true);
        } else respond(false);
        break;
      case 'focused-frame': {
        const active = focusedElement(document);
        const child = active instanceof HTMLIFrameElement || active instanceof HTMLFrameElement ? active.contentWindow : null;
        respond({ index: framePosition(window.parent, window), child: framePosition(window, child) });
        break;
      }
      case 'form-target': {
        if (message.field) {
          const input = editableField(message.field);
          toolbarField = input ? { id: crypto.randomUUID(), input, field: message.field, url: location.href,
            route: routeRevision, expiresAt: Date.now() + HINT_TTL } : undefined;
          respond(toolbarField?.id ?? null);
          break;
        }
        const active = activeInput(document);
        toolbarTarget = active ? locateInput(active) ?? undefined : undefined;
        if (!toolbarTarget) {
          const candidates = Array.from(document.forms, (form) => locate(form, 'native'))
            .filter((form): form is LoginTarget => !!form && (!!form.account || !!form.password));
          toolbarTarget = candidates.length === 1 ? candidates[0] : undefined;
        }
        respond(toolbarTarget?.id ?? null);
        break;
      }
      case 'form-check':
        if (message.field) respond(!!manualInput(message.formId, message.field));
        else if (message.automatic) {
          const current = automaticFill;
          respond(!!current && current.id === message.automatic && current.target.id === message.formId &&
            sameSiteEpoch(current.epoch, monitoring) &&
            current.account === (current.target.account?.value || undefined) &&
            canDeliverAutomaticFill(current.target));
        } else if (message.hintId) respond(!!hintTarget(message.formId, message.hintId));
        else {
          const target = focusing?.target.id === message.formId && focusing.input === activeInput(document)
            ? focusing.target : toolbarTarget;
          respond(!message.formId || (target?.id === message.formId && unchanged(target)));
        }
        break;
      case 'form-fill':
        void deliverFill(message).then(respond, () => respond(false));
        return true;
      case 'generation-target': {
        const generation = generateTarget(message.formId, message.hintId);
        respond(generation ? { length: generation.length, account: generation.target.account?.value ?? '' } : null);
        break;
      }
      case 'generation-fill': {
        const generation = generateTarget(message.formId, message.hintId);
        if (!generation || message.password.length !== generation.length) {
          respond(false);
          break;
        }
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (!setter) {
          respond(false);
          break;
        }
        for (const field of generation.fields) setter.call(field, message.password);
        generatedFields.set(generation.fresh, { id: message.generatedId, password: message.password, route: routeRevision });
        for (const field of generation.fields) {
          filledValues.set(field, message.password);
          editValues.delete(field);
          notifyFieldEdited(field);
        }
        const applied = unchanged(generation.target) && generation.fields.every((field) => field.value === message.password);
        if (applied) {
          track(generation.fresh, 'autofill');
          refreshInputCandidate(locateInput(generation.fresh, 'saving'), generation.fresh);
        }
        respond(applied);
        break;
      }
      case 'hint-close':
        if (hint?.id === message.hintId) close(false);
        respond(true);
        break;
      case 'login-confirmed':
        if (submission?.id === message.submissionId || stagedSubmission?.id === message.submissionId) usernameFields.clear();
        respond(null);
        break;
      case 'reloaded-login-form': {
        if (document.readyState !== 'complete') respond(null);
        else if (!innerWidth || !innerHeight) respond(false);
        else {
          const blocker = message.verifiedWidgetReturn && widgetResultBlocker();
          if (blocker) {
            // true vetoes the save, null keeps the matching child under review.
            respond(blocker === 'failure' ? true : null);
            break;
          }
          const loginVisible = visibleCredentialRegions().some((region) => matchesSignature(region, message.signature, true)) ||
            (!!message.verifiedWidgetReturn && (visibleLoginPasswords().length > 0 || visibleLoginUsernames().length > 0));
          if (loginVisible && message.verifiedWidgetReturn) tracePage('result-waiting-login-form');
          respond(loginVisible);
        }
        break;
      }
      case 'hint-hold':
        if (hint?.id === message.hintId) hint.heldUntil = Date.now() + 120_000;
        respond(hint?.id === message.hintId);
        break;
      case 'hint-refresh':
        if (hint?.id === message.hintId) {
          if (hint.anchor?.isConnected && !hint.shadow.activeElement) hint.anchor.focus();
          hint.heldUntil = undefined;
          postHintMessage(hint, { type: 'secret-box-refresh', hintId: hint.id });
        }
        respond(hint?.id === message.hintId);
        break;
      case 'mark-saved':
        if (submission?.id === message.submissionId) clearSubmission();
        respond(true);
        break;
      case 'paypal-manual-check':
        respond(paypalManualPageAllows(message.epoch, message.fingerprint));
        break;
      case 'pending-open':
        checkPending(message.manual);
        respond(true);
        break;
      case 'widget-manual-reminder': {
        if (window.top !== window || location.origin !== message.epoch.origin ||
            Date.now() >= message.expiresAt || competingResultAction || widgetFailed() ||
            (monitorRevision >= 0 && !sameSiteEpoch(message.epoch, monitoring))) {
          respond('failure');
          break;
        }
        const { state } = navigationResult(false, undefined, pageReportsAuthentication());
        if (state === 'success' && !monitoring) respond('continue');
        else {
          if (state === 'success') showWidgetReminder(message.sourceOrigin);
          respond(state);
        }
        break;
      }
      case 'navigation-result':
        respond(message.observeUntil ? observeResult(message) : resultEvidence(message));
        break;
      case 'save-offer-evidence':
        respond(message.observeUntil ? observeSaveOffer(message) : saveOfferEvidence(message));
        break;
      case 'login-trace-enable':
        enableTrace(message.until);
        tracePage(monitoring ? 'page-monitor-ready' : 'page-monitor-unavailable');
        if (!monitoring) checkMonitoring();
        respond(true);
        break;
      case 'site-monitor':
        checkMonitoring();
        respond(true);
        break;
      case 'site-clear-autofill':
        if (monitoring?.bindingId === message.bindingId) {
          clearNativeFill();
          clearWidgetStep();
        }
        respond(true);
        break;
      case 'site-route': {
        const current = submission?.id === message.submissionId ? submission : stagedSubmission;
        if (current?.id === message.submissionId) {
          const next = new URL(message.url);
          const original = new URL(current.target.url);
          if (next.origin === original.origin && next.href === location.href &&
              (!current.previousPayPalCompletion || current.pendingRoute === next.href)) {
            updateSubmissionRoute(current, next.href, message.history);
            if (current === submission) checkSubmission();
          }
        }
        respond(true);
        break;
      }
      case 'site-request-completed': {
        const current = submission?.id === message.submissionId ? submission : stagedSubmission;
        if (current?.id === message.submissionId) {
          current.requestSucceeded = true;
          current.saveOfferRequestSucceeded ||= message.saveOffer === true;
          if (current === submission) checkSubmission();
        }
        respond(true);
        break;
      }
    }
    return false;
  }

  checkMonitoring();
}

const initialized = globalThis as typeof globalThis & { secretBoxContent?: boolean };
if (location.protocol === 'https:' && !initialized.secretBoxContent) {
  initialized.secretBoxContent = true;
  attach();
}

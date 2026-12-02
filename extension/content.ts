import { flutterLoginFields, flutterRegion, flutterRegionFields, watchFlutterSemantics } from './flutter-login';
import { activeInput, authenticationVisible, formExited, hasAutocomplete, label, nativeFields, scriptLoginControl, shadowRootOf,
  unownedFields, unownedRegion, visible, visibleControl, visibleLoginPasswords, visibleText } from './login-fields';
import type { CredentialFields } from './login-fields';
import { ask, HINT_TTL, INPUT_TTL, navigationAddress, navigationFingerprint, sameSiteEpoch } from './protocol';
import type { Credentials, HintQuery, HintState, LoginPageTraceCode, LoginSignature, NavigationEvidence, PageCommand, SiteEpoch } from './protocol';

const initialized = globalThis as typeof globalThis & { secretBoxContent?: boolean };
if (location.protocol === 'https:' && !initialized.secretBoxContent) {
  initialized.secretBoxContent = true;
  attach();
}

type LoginRegion = 'native' | 'flutter' | 'unowned';
type SuggestionTrigger = 'click' | 'edit' | 'arrow' | 'autofocus';
type InputChange = 'edit' | 'autofill' | 'script' | 'clear';
const maximumSuggestionLength = 1000;
const navigation = (window as Window & { navigation?: EventTarget & { currentEntry: { id: string } | null } }).navigation;

interface LoginTarget extends CredentialFields {
  id: string;
  url: string;
  navigationEntry?: string;
  routeRevision: number;
  region: Element;
  kind: LoginRegion;
}

interface Hint {
  id: string;
  kind: 'accounts' | 'save';
  host: HTMLDivElement;
  shadow: ShadowRoot;
  iframe: HTMLIFrameElement;
  epoch: SiteEpoch;
  heldUntil?: number;
  target?: LoginTarget;
  anchor?: HTMLInputElement;
  query?: HintQuery;
  hasSuggestions?: boolean;
  saved?: boolean;
  expiresAt?: number;
}

interface Submission {
  id: string;
  epoch: SiteEpoch;
  target: LoginTarget;
  staged: Promise<boolean>;
  authenticatedBefore: boolean;
  root: Document | ShadowRoot;
  input: boolean;
  activeField: HTMLInputElement;
  started: number;
  endpoint?: string;
  declaredAction?: string;
  routeAction?: string;
  challengeRoutes?: string[];
  routed?: string;
  navigationOnly?: boolean;
  changeCleared?: boolean;
  activation?: Event;
  disappeared: boolean;
  succeeded: boolean;
}

function submissionForm(current: Submission) {
  return current.target.region;
}

function submitControl(element: Element | null) {
  return (element instanceof HTMLButtonElement && element.type === 'submit' ||
      element instanceof HTMLInputElement && ['submit', 'image'].includes(element.type)) ? element : null;
}

function eventInput(event: Event): HTMLInputElement | null {
  const subject = event.composedPath()[0];
  if (subject instanceof HTMLInputElement) return subject;
  const shadow = subject instanceof Element && shadowRootOf(subject);
  return shadow ? activeInput(shadow) : null;
}

function invalid(target: LoginTarget) {
  return [target.account, target.password, target.newPassword, target.confirmation].some((field) =>
    field && (field.matches('[aria-invalid="true"], :invalid') || field.closest('[aria-invalid="true"]') !== null));
}

function fieldName(input: HTMLInputElement | null | undefined) {
  return input?.name || input?.id || undefined;
}

function matchesSignature(input: HTMLInputElement, signature: LoginSignature) {
  const form = input.form;
  if (form && form.getAttribute('action') && signature.action &&
      navigationAddress(form.action) === signature.action) return true;
  const fields = form ? nativeFields(form) : null;
  return !!signature.passwordField && fieldName(input) === signature.passwordField &&
    (!signature.accountField || fieldName(fields?.account) === signature.accountField);
}

function routeAddress(value: string) {
  const address = navigationAddress(value);
  if (!address) return undefined;
  const url = new URL(value);
  const fragment = url.hash.startsWith('#/') ? url.hash : '';
  return address + url.search + fragment;
}

const signedInStatus = /^(?:signed in|logged in|you are (?:signed|logged) in|已登录|您已登录)[.!。！]?$/iu;
const successfulAuthentication = /^(?:login successful|sign[ -]in successful|authentication successful|you (?:are|have) (?:now |successfully )(?:signed|logged) in|you have (?:signed|logged) in successfully|登录成功|已成功登录)[.!。！]?$/iu;
const signedOutStatus = /^(?:(?:you are )?(?:signed out|logged out|not signed in|not logged in)|未登录|您尚未登录|您未登录|已退出登录)[.!。！]?$/iu;

function authenticationStatus(pattern: RegExp) {
  return Array.from(document.querySelectorAll('h1, [role="status"], [role="alert"], [aria-live]')).some((element) =>
    pattern.test(visibleText(element)));
}

function authenticatedPage() {
  return authenticationVisible() || authenticationStatus(
    /^(?:signed in|logged in|login successful|sign-in successful|password (?:changed|updated)|已登录|登录成功|密码已更新|密码已修改)[.!。]?$/iu);
}

function verificationInputs() {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input')).filter((input) => visible(input) &&
    (hasAutocomplete(input, 'one-time-code') || /otp|captcha|verification[ _-]?code|验证码/iu.test(
      `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') ?? ''}`)));
}

function navigationResult(sameDocumentSuccess = false, signature?: LoginSignature, authenticatedResult?: boolean): NavigationEvidence {
  const url = new URL(location.href);
  const entry = performance.getEntriesByType('navigation')[0];
  const status = entry && 'responseStatus' in entry ? entry.responseStatus : 0;
  const failed = /\b(?:access denied|login failed|sign-in failed|authentication failed|invalid credentials|incorrect password)\b|登录失败|认证失败|访问被拒绝|密码错误/iu;
  if (Number(status) >= 400 || url.searchParams.has('error') || new URLSearchParams(url.hash.slice(1)).has('error') ||
      Array.from(document.querySelectorAll('title, h1, [role="alert"]')).some((element) =>
        failed.test(element instanceof HTMLTitleElement ? element.textContent ?? '' : visibleText(element)))) {
    return { state: 'failure' };
  }
  const verification = verificationInputs();
  const oauthCallback = url.searchParams.has('state') &&
    (url.searchParams.has('code') || url.searchParams.has('authorization_code'));
  if (verification.length || (oauthCallback && !authenticatedResult) ||
      (!sameDocumentSuccess && (document.readyState !== 'complete' || Number(status) < 200 || Number(status) >= 300))) {
    const challengeRoutes = verification.flatMap(({ form }) => {
      const address = form?.getAttribute('action') && routeAddress(form.action);
      return address ? [address] : [];
    });
    return { state: 'continue', challengeRoutes };
  }
  if (sameDocumentSuccess) return { state: 'success' };
  const remaining = visibleLoginPasswords();
  const login = signature?.action || signature?.passwordField
    ? remaining.some((field) => matchesSignature(field, signature)) : remaining.length > 0;
  if (login) return { state: 'failure' };
  return { state: authenticatedResult !== undefined && (remaining.length > 0 || !authenticatedResult) ? 'continue' : 'success' };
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

function declaredCallback(value: string, actual: URL) {
  const request = new URL(value);
  const service = request.searchParams.get('service');
  if (service && matchesNavigationDeclaration(service, actual)) return true;
  const oauthRequest = service && navigationAddress(service) ? new URL(service) : request;
  const callback = oauthRequest.searchParams.get('redirect_uri');
  return !!callback && oauthRequest.searchParams.has('client_id') && oauthRequest.searchParams.has('response_type') &&
    matchesNavigationDeclaration(callback, actual) &&
    (!oauthRequest.searchParams.has('state') || expectedQueryValues(actual, oauthRequest, 'state'));
}

function formAction(form: HTMLFormElement, submitter?: Element | null, declaredOnly = false) {
  if ((submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) &&
      submitter.hasAttribute('formaction')) return submitter.formAction;
  return !declaredOnly || form.hasAttribute('action') ? form.action : undefined;
}

function controlForm(element: Element) {
  if (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) return element.form;
  return element.closest('form');
}

function attach() {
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
  }

  const regions = new WeakMap<Element, LoginTarget>();
  const userEdited = new WeakSet<HTMLInputElement>();
  const filledValues = new WeakMap<HTMLInputElement, string>();
  const extensionOrigin = chrome.runtime.getURL('').replace(/\/$/u, '');
  let toolbarTarget: LoginTarget | undefined;
  let hint: Hint | undefined;
  let submission: Submission | undefined;
  let focusing: { target: LoginTarget; input: HTMLInputElement; epoch: SiteEpoch; prefix: string } | undefined;
  let observer: MutationObserver | undefined;
  let resourceObserver: PerformanceObserver | undefined;
  let fieldObserver: MutationObserver | undefined;
  let fieldListeners: AbortController | undefined;
  let observedRoots = new WeakSet<Node>();
  let tracked: { input: HTMLInputElement; target: LoginTarget | null; empty: boolean; source?: InputChange } | undefined;
  let monitoring: SiteEpoch | null = null;
  let monitorRevision = -1;
  let stopWatchingFlutter: (() => void) | undefined;
  let gesture: { form: HTMLFormElement; submitter?: HTMLElement; expiresAt: number } | undefined;
  let queryRevision = 0;
  let clickRevision = 0;
  let flutterPress: { view: Element; before: HTMLInputElement | null; at: number } | undefined;
  let filling: { hint: Hint; input: HTMLInputElement } | undefined;
  let lastSubmittedAt = 0;
  let routeRevision = 0;
  let usernameFlow: { account: string; region?: Element; expiresAt: number } | undefined;
  let usernameLoading: Promise<void> | undefined;
  let initialFocusChecked = false;
  let parentAuthenticated = false;
  let activation: Event | undefined;
  let documentInteracted = false;
  let competingResultAction = false;
  let challengeNavigation: { form: HTMLFormElement; action: string; nativeGet: boolean; until: number } | undefined;
  let signedOutResultSeen = false;
  let resultCompletionSeen = false;
  let stopResultObservation: (() => void) | undefined;

  function regionFields(region: Element, kind: LoginRegion): CredentialFields | null {
    if (kind === 'native') return region instanceof HTMLFormElement ? nativeFields(region) : null;
    return kind === 'flutter' ? flutterRegionFields(region) : unownedFields(region);
  }

  function locate(region: Element, kind: LoginRegion): LoginTarget | null {
    const inputs = regionFields(region, kind);
    if (!inputs) return null;
    const known = regions.get(region);
    const url = location.href;
    const navigationEntry = navigation?.currentEntry?.id;
    if (known?.account === inputs.account && known.password === inputs.password && known.newPassword === inputs.newPassword &&
        known.confirmation === inputs.confirmation && known.kind === kind &&
        known.url === url && known.navigationEntry === navigationEntry && known.routeRevision === routeRevision) return known;
    const target = { region, kind, ...inputs, id: crypto.randomUUID(), url, navigationEntry, routeRevision };
    regions.set(region, target);
    return target;
  }

  function locateInput(input: HTMLInputElement) {
    const flutter = flutterRegion(input);
    if (!input.form && !flutter && input.closest('flutter-view')) return null;
    const region = input.form ?? flutter ?? unownedRegion(input);
    const target = region && locate(region, input.form ? 'native' : flutter ? 'flutter' : 'unowned');
    return target && [target.account, target.password, target.newPassword, target.confirmation].includes(input) ? target : null;
  }

  function unchanged(target: LoginTarget) {
    if (target.url !== location.href || target.navigationEntry !== navigation?.currentEntry?.id ||
        target.routeRevision !== routeRevision) return false;
    const current = regionFields(target.region, target.kind);
    return current?.account === target.account && current.password === target.password &&
      current.newPassword === target.newPassword && current.confirmation === target.confirmation;
  }

  function isAutofilled(input: HTMLInputElement) {
    return input.matches(':autofill') || filledValues.get(input) === input.value;
  }

  function caretAtEnd(input: HTMLInputElement) {
    return input.selectionEnd === null ||
      (input.selectionStart === input.selectionEnd && input.selectionEnd === input.value.length);
  }

  function close(release = true) {
    focusing = undefined;
    filling = undefined;
    if (!hint) return;
    const closing = hint;
    hint = undefined;
    closing.host.remove();
    if (release && closing.kind === 'accounts') {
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
    if (current?.kind !== 'accounts' || current.id !== hintId || current.target?.id !== formId ||
        (current.expiresAt ?? 0) <= Date.now() || !sameSiteEpoch(current.epoch, monitoring) ||
        !ownsFocus(current) || !unchanged(current.target)) return undefined;
    return current.target;
  }

  function position(current: Hint) {
    if (current.kind === 'save') {
      current.host.style.setProperty('right', '14px', 'important');
      current.host.style.setProperty('top', '14px', 'important');
      return;
    }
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

  function sendQuery(current: Hint) {
    if (current.query) current.iframe.contentWindow?.postMessage(current.query, extensionOrigin);
  }

  function queryHint(current: Hint, prefix: string) {
    if (current.query?.prefix === prefix) return;
    current.query = { type: 'secret-box-query', hintId: current.id, prefix, revision: ++queryRevision };
    current.hasSuggestions = false;
    current.host.style.setProperty('visibility', 'hidden', 'important');
    sendQuery(current);
  }

  function display(id: string, kind: Hint['kind'], epoch: SiteEpoch, target?: LoginTarget, anchor?: HTMLInputElement,
    prefix = '', expiresAt?: number) {
    if (!document.documentElement) return;
    if (hint?.id === id) return;
    close();
    const host = document.createElement('div');
    host.style.cssText = 'all:initial!important;position:fixed!important;z-index:2147483647!important;display:block!important;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const iframe = document.createElement('iframe');
    iframe.title = kind === 'save' ? '密匣保存提示' : '密匣账号列表';
    iframe.src = `${chrome.runtime.getURL('hint.html')}#${id}`;
    iframe.style.cssText = `display:block;width:${kind === 'save' ? 340 : 318}px;max-width:calc(100vw - 24px);
      height:92px;border:0;border-radius:14px;background:white;box-shadow:0 12px 36px #1f243034;
      color-scheme:light;`;
    if (kind === 'accounts') host.style.setProperty('visibility', 'hidden', 'important');
    const current: Hint = { id, kind, host, shadow, iframe, epoch, target, anchor, expiresAt };
    iframe.addEventListener('load', () => { if (hint === current) sendQuery(current); });
    shadow.appendChild(iframe);
    document.documentElement.appendChild(host);
    hint = current;
    if (kind === 'accounts') queryHint(current, prefix);
    position(current);
  }

  async function suggest(input: HTMLInputElement, trigger: SuggestionTrigger) {
    const epoch = monitoring;
    if (!epoch || filling ||
        (hint?.kind === 'save' && (!hint.saved || trigger !== 'click')) || activeInput(document) !== input ||
        document.visibilityState !== 'visible') return;
    const target = locateInput(input);
    if (!target || (input !== target.account && input !== target.password) || input.value.length > maximumSuggestionLength ||
        ((trigger === 'edit' || trigger === 'arrow') && !caretAtEnd(input)) ||
        (trigger === 'edit' && (!input.value || input.matches(':autofill')))) {
      if (hint?.kind !== 'save') close();
      return;
    }

    const showAll = (trigger === 'click' || trigger === 'autofocus') &&
      (!userEdited.has(input) || isAutofilled(input));
    const prefix = input === target.account && !showAll ? input.value : '';
    if (trigger !== 'click' && hint?.kind === 'accounts' && hint.target === target && hint.anchor === input &&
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
      const id = await ask<string | null>({ type: 'site-focus', formId: target.id, focusId: crypto.randomUUID(), epoch });
      if (!id) return;
      if (focusing === current && activeInput(document) === input && unchanged(target) &&
          sameSiteEpoch(epoch, monitoring) && document.visibilityState === 'visible' && Date.now() < expiresAt) {
        display(id, 'accounts', epoch, target, input, current.prefix, expiresAt);
      } else {
        await ask({ type: 'site-close', hintId: id, epoch });
      }
    } finally {
      if (focusing === current) focusing = undefined;
    }
  }

  function clearSubmission() {
    submission = undefined;
    observer?.disconnect();
    observer = undefined;
    resourceObserver?.disconnect();
    resourceObserver = undefined;
  }

  function abandonSubmission(current: Submission) {
    clearSubmission();
    if (hint?.kind === 'save') close(false);
    void ask({ type: 'site-failed', formId: current.target.id, submissionId: current.id,
      epoch: current.epoch }).catch(() => undefined);
  }

  function discardCompetingControl(event: Event, current?: Submission) {
    if (!current || submission !== current || event.target === hint?.host) return;
    const subject = event.composedPath()[0];
    if (!(subject instanceof Element)) return;
    const control = subject.closest('a[href], button, input:is([type="button"], [type="submit"], [type="image"]), [role="button"], [onclick]');
    const form = submissionForm(current);
    if (control ? submitControl(control)?.form !== form :
      !current.input && !(event instanceof KeyboardEvent && subject === current.activeField)) {
      abandonSubmission(current);
    }
  }

  navigation?.addEventListener('navigate', (event) => {
    const current = submission;
    const { destination, sourceElement, navigationType, userInitiated, downloadRequest, formData, signal } = event as NavigateEvent;
    if (!event.isTrusted || !destination || event.defaultPrevented || signal.aborted) return;
    if (destination.sameDocument) {
      if (current && !sourceElement && ['push', 'replace'].includes(navigationType) &&
          routeAddress(destination.url) !== routeAddress(location.href)) noteRoute(current, destination.url);
      return;
    }
    const address = navigationAddress(destination.url);
    if (!address || downloadRequest != null || !['push', 'replace'].includes(navigationType)) return;
    const actual = new URL(destination.url);
    const sourceForm = sourceElement instanceof HTMLFormElement ? sourceElement :
      sourceElement instanceof HTMLButtonElement || sourceElement instanceof HTMLInputElement ? sourceElement.form : null;
    const nativeGet = challengeNavigation?.nativeGet &&
      (!sourceElement || sourceForm === challengeNavigation.form) &&
      address === navigationAddress(challengeNavigation.action) && new URL(challengeNavigation.action).hash === actual.hash;
    const declaredChallenge = challengeNavigation && matchesNavigationDeclaration(challengeNavigation.action, actual);
    const challenge = !current && !competingResultAction && challengeNavigation &&
      challengeNavigation.until >= performance.now() && (nativeGet || declaredChallenge)
      ? challengeNavigation : undefined;
    if (sourceElement) {
      if (current && sourceForm !== submissionForm(current)) abandonSubmission(current);
      if (!challenge || sourceForm !== challenge.form) {
        if (current && !current.input) tracePage('navigation-observation-unsupported');
        return;
      }
    }
    if (!challenge && (userInitiated || formData)) {
      if (current && !current.input) tracePage('navigation-observation-unsupported');
      return;
    }
    if (current ? current.input || !sourceNavigationMatches(current, actual) : documentInteracted && !challenge) {
      if (current && !current.input) tracePage('navigation-source-unmatched');
      return;
    }
    const fingerprint = navigationFingerprint(actual.href);
    if (!fingerprint) return;
    challengeNavigation = undefined;
    const observationId = crypto.randomUUID();
    signal.addEventListener('abort', () => {
      void ask({ type: 'site-script-navigation-aborted', observationId, fingerprint, submissionId: current?.id }).catch(() => undefined);
    }, { once: true });
    void ask({ type: 'site-script-navigation', observationId, address, fingerprint, submissionId: current?.id,
      challenge: challenge ? true : undefined, nativeQuery: challenge && !declaredChallenge ? true : undefined }).catch(() => undefined);
  });

  function sourceNavigationMatches(current: Submission, actual: URL) {
    return (!!activation && current.activation === activation) ||
      (!!current.declaredAction && matchesNavigationDeclaration(current.declaredAction, actual)) ||
      declaredCallback(current.target.url, actual);
  }

  function resultEvidence(message: Extract<PageCommand, { type: 'navigation-result' }>): NavigationEvidence {
    if (message.providerAuthenticated) {
      if (competingResultAction) return { state: 'failure' };
      const query = new URL(location.href).searchParams;
      const body = document.body;
      const ready = !query.has('code') && !query.has('authorization_code') &&
        !!body && visibleControl(body) && !!body.innerText.trim();
      return navigationResult(false, message.signature, ready);
    }
    if (!message.requireAuthentication) {
      return navigationResult(!!submission?.succeeded && !discardFailed(), message.signature);
    }
    if (competingResultAction) return { state: 'failure' };
    const signedOut = authenticationStatus(signedOutStatus);
    const authenticated = authenticationStatus(signedInStatus) || authenticationVisible();
    const completed = authenticationStatus(successfulAuthentication);
    const loginForm = visibleLoginPasswords().length > 0;
    if (document.readyState === 'complete' && signedOut && !authenticated && !completed) signedOutResultSeen = true;
    if (signedOut || loginForm) resultCompletionSeen = false;
    else if (completed || (signedOutResultSeen && authenticated)) {
      resultCompletionSeen = true;
      signedOutResultSeen = false;
    } else if (!authenticated) resultCompletionSeen = false;
    const result = navigationResult(false, message.signature, resultCompletionSeen);
    if (!resultCompletionSeen && result.state === 'continue') tracePage('result-awaiting-auth-evidence');
    if (result.state === 'failure') {
      resultCompletionSeen = false;
      signedOutResultSeen = false;
    }
    return result;
  }

  function observeResult(message: Extract<PageCommand, { type: 'navigation-result' }>) {
    stopResultObservation?.();
    const result = resultEvidence(message);
    const until = message.observeUntil;
    if (!until || Date.now() >= until || result.state === 'failure' ||
        (result.state === 'success' && !message.requireAuthentication)) return result;

    let state: NavigationEvidence['state'] = result.state;
    const checkResult = () => {
      const next = resultEvidence(message).state;
      if (next === state) return;
      const invalidated = state === 'success' && next !== 'success';
      state = next;
      if (invalidated || next === 'failure' || (next === 'success' && !message.requireAuthentication)) {
        stopResultObservation?.();
      }
      void ask({ type: invalidated || next === 'failure' ? 'site-result-interrupted' : 'site-result-changed' })
        .catch(() => undefined);
    };
    const resultObserver = new MutationObserver(checkResult);
    const expiryTimer = setTimeout(() => stopResultObservation?.(), until - Date.now());
    stopResultObservation = () => {
      resultObserver.disconnect();
      document.removeEventListener('readystatechange', checkResult);
      clearTimeout(expiryTimer);
      stopResultObservation = undefined;
    };
    document.addEventListener('readystatechange', checkResult);
    resultObserver.observe(document, { childList: true, subtree: true, attributes: true, characterData: true,
      attributeFilter: ['aria-label', 'aria-hidden', 'aria-disabled', 'hidden', 'inert', 'class', 'style',
        'role', 'type', 'disabled', 'readonly', 'autocomplete', 'name', 'id', 'placeholder', 'href'] });
    return result;
  }

  function recordVerificationNavigation(form: HTMLFormElement, submitter?: Element | null, native = false) {
    const action = formAction(form, submitter);
    const method = (submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) &&
      submitter.hasAttribute('formmethod') ? submitter.formMethod : form.method;
    challengeNavigation = action && navigationAddress(action)
      ? { form, action, nativeGet: native && method === 'get', until: performance.now() + 10_000 } : undefined;
  }

  function verificationControl(control: Element) {
    if (!visibleControl(control)) return false;
    const value = control instanceof HTMLInputElement ? control.value.trim() :
      control.hasAttribute('aria-label') ? label(control) : visibleText(control);
    const competing = /^(?:cancel|(?:go )?back|resend|send code|skip)\b|^(?:取消|返回|重新发送|发送验证码|跳过)/iu;
    if (competing.test(value)) return false;
    return !!submitControl(control) ||
      /^(?:verify(?: (?:code|identity))?|submit code|confirm code|验证|验证身份|验证验证码|提交验证码|确认验证码)$/iu.test(value);
  }

  function interruptResult() {
    challengeNavigation = undefined;
    if (competingResultAction) return;
    competingResultAction = true;
    void ask({ type: 'site-result-interrupted' }).catch(() => undefined);
  }

  function recordResultInteraction(event: MouseEvent | KeyboardEvent) {
    const subject = event.composedPath()[0];
    if (!(subject instanceof Element)) return;
    const control = subject.closest('button, input:is([type="button"], [type="submit"], [type="image"]), [role="button"]');
    const form = control && controlForm(control);
    const labelledInput = !control && event instanceof MouseEvent ? subject.closest('label')?.control : undefined;
    const field = verificationInputs().find((input) => subject === input || labelledInput === input || (!!form && input.form === form));
    if (field) {
      if ((subject === field || labelledInput === field) && event instanceof MouseEvent) return;
      if (field.form && (subject === field || (control && verificationControl(control)))) {
        recordVerificationNavigation(field.form, control);
        return;
      }
    }
    interruptResult();
  }

  function noteRoute(current: Submission, url: string) {
    const key = routeAddress(url);
    if (key && key !== routeAddress(current.target.url) &&
        (key === current.routeAction || current.challengeRoutes?.includes(key))) current.routed = key;
    else if (key !== current.routed) current.routed = undefined;
  }

  function discardFailed() {
    const current = submission;
    if (!current) return false;
    current.disappeared ||= formExited(current.target.region, current.activeField);
    const restored = (current.disappeared || current.succeeded) &&
      visibleLoginPasswords(current.root).some((password) =>
        relatedPassword(current.target, password));
    if (current.changeCleared && ![current.target.account, current.target.password,
      current.target.newPassword, current.target.confirmation].some((field) =>
      field?.closest('[aria-invalid="true"]'))) return false;
    if (!invalid(current.target) && !restored) return false;
    abandonSubmission(current);
    return true;
  }

  function relatedPassword(target: LoginTarget, password: HTMLInputElement) {
    if (password === target.password || password.form && password.form === target.region) return true;
    if (target.region instanceof HTMLFormElement && password.form) {
      const action = target.region.getAttribute('action');
      if (action && password.form.getAttribute('action') &&
          navigationAddress(target.region.action) === navigationAddress(password.form.action)) return true;
      return matchesSignature(password, { accountField: fieldName(target.account), passwordField: fieldName(target.password) });
    }
    return false;
  }

  async function pending(manual = false, current?: Submission) {
    const epoch = monitoring;
    if (!epoch || document.visibilityState !== 'visible') return;
    if (manual && discardFailed()) return;
    if (current && (!await current.staged || submission !== current)) return;
    const outcome = current?.succeeded ? 'authenticated' :
      visibleLoginPasswords().length ? 'login-form' : authenticationVisible() ? 'authenticated' : undefined;
    if (!manual && (!outcome || (current && outcome !== 'authenticated'))) return;
    const id = await ask<string | null>({ type: 'site-pending', epoch, manual, outcome, submissionId: current?.id });
    if (id && (!current || submission === current) && document.visibilityState === 'visible' &&
        (manual || (authenticationVisible() && !visibleLoginPasswords().length)) &&
        sameSiteEpoch(epoch, monitoring) && hint?.id !== id) display(id, 'save', epoch, current?.target);
  }

  function checkPending(manual = false) {
    void pending(manual).catch(() => undefined);
  }

  function checkSubmission() {
    const current = submission;
    if (!current || current.navigationOnly) return;
    const outcome = navigationResult(true);
    if (outcome.state === 'failure') {
      abandonSubmission(current);
      return;
    }
    if (discardFailed() || current.succeeded || document.visibilityState !== 'visible') return;
    const routed = !!current.routed && current.routed === routeAddress(location.href);
    if (outcome.state === 'continue') {
      if (routed) current.challengeRoutes = outcome.challengeRoutes;
      return;
    }
    if (!current.disappeared && !current.changeCleared) return;
    const authenticated = !current.authenticatedBefore && authenticatedPage();
    if (!routed && (!authenticated || (current.input && !successfulActionRequest(current)))) return;
    current.succeeded = true;
    void pending(false, current).catch(() => undefined);
  }

  function successfulActionRequest(current: Submission) {
    return !!current.endpoint && performance.getEntriesByType('resource').some((entry) => {
      const resource = entry as PerformanceResourceTiming & { responseStatus?: number };
      return resource.startTime >= current.started && ['fetch', 'xmlhttprequest'].includes(resource.initiatorType) &&
        navigationAddress(resource.name) === current.endpoint &&
        Number(resource.responseStatus) >= 200 && Number(resource.responseStatus) < 300;
    });
  }

  function checkMonitoring() {
    void ask<{ epoch: SiteEpoch | null; revision: number; traceUntil?: number } | null>({ type: 'site-status' }).then((status) => {
      if (!status || status.revision < monitorRevision) return;
      if (status.traceUntil !== undefined) enableTrace(status.traceUntil);
      setMonitoring(status.epoch, status.revision);
      if (status.epoch) {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', checkInitialFocus, { once: true });
        else checkInitialFocus();
        if (document.documentElement) checkPending();
      }
    }).catch(() => undefined);
  }

  function checkInitialFocus() {
    if (initialFocusChecked || !monitoring) return;
    initialFocusChecked = true;
    parentAuthenticated = window.top === window && authenticationVisible();
    const input = activeInput(document);
    if (input && !userEdited.has(input)) void suggest(input, 'autofocus').catch(() => undefined);
  }

  function setMonitoring(epoch: SiteEpoch | null, revision: number) {
    if (revision < monitorRevision) return;
    if (!epoch || (monitoring && !sameSiteEpoch(epoch, monitoring))) stopResultObservation?.();
    monitorRevision = revision;
    if (!sameSiteEpoch(epoch, monitoring)) {
      stopPageObservation();
      if (!epoch) document.dispatchEvent(new Event('secret-box-stop-script-observer'));
      close(false);
      clearSubmission();
      usernameFlow = undefined;
      usernameLoading = undefined;
      gesture = undefined;
      toolbarTarget = undefined;
      clickRevision++;
      flutterPress = undefined;
      monitoring = epoch;
    }
    if (monitoring && !fieldObserver) {
      stopWatchingFlutter = watchFlutterSemantics();
      fieldObserver = new MutationObserver(recheckFields);
      fieldListeners = new AbortController();
      observeRoot(document);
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
    fieldObserver.observe(root, { childList: true, subtree: true, attributes: true, characterData: true,
      attributeFilter: ['type', 'form', 'autocomplete', 'name', 'id', 'role', 'disabled', 'readonly', 'hidden',
        'inert', 'aria-hidden', 'aria-disabled', 'aria-label', 'class', 'style', 'value'] });
    observedRoots.add(root);
    if (root instanceof ShadowRoot) root.addEventListener('reset', formReset, { capture: true, signal: fieldListeners?.signal });
  }

  function recheckFields(records?: MutationRecord[]) {
    if (tracked && (!visible(tracked.input) || (tracked.target && !unchanged(tracked.target)))) tracked = undefined;
    if (hint?.kind === 'accounts' && hint.target && !unchanged(hint.target)) close();
    if (focusing && !unchanged(focusing.target)) focusing = undefined;
    if (!records || !monitoring || window.top !== window || !initialFocusChecked) return;
    const authenticated = authenticationVisible();
    const removedFrame = records.some((record) => Array.from(record.removedNodes).some((node) =>
      node instanceof Element && (node.matches('iframe') || !!node.querySelector('iframe'))));
    const addedFrame = records.some((record) => Array.from(record.addedNodes).some((node) =>
      node instanceof Element && (node.matches('iframe') || !!node.querySelector('iframe'))));
    if (authenticated && (!parentAuthenticated || removedFrame) && !addedFrame) {
      void ask({ type: 'site-frame-exit', epoch: monitoring }).catch(() => undefined);
    }
    parentAuthenticated = authenticated;
  }

  function track(input: HTMLInputElement, source?: InputChange) {
    if (!visible(input) || hasAutocomplete(input, 'one-time-code')) return;
    const target = locateInput(input);
    if (target?.password && !target.account && !target.newPassword && monitoring) loadUsername(monitoring);
    if (!target && input.type !== 'password' && !hasAutocomplete(input, 'username') &&
        !hasAutocomplete(input, 'current-password') && !hasAutocomplete(input, 'new-password')) return;
    const empty = input.value === '';
    if (source === 'script' && tracked?.input !== input && !target) return;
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

  function registerScriptSubmit(event: MouseEvent | KeyboardEvent, epoch: SiteEpoch) {
    const subject = event.composedPath()[0];
    if (!(subject instanceof Element)) return false;
    const input = event instanceof KeyboardEvent ? eventInput(event) : null;
    const form = subject.closest('form');
    const target = input ? locateInput(input) : form instanceof HTMLFormElement ? locate(form, 'native') : tracked?.target;
    if (!target || target.kind === 'flutter' || (input && input !== target.password) || !unchanged(target)) {
      tracePage('login-form-unmatched');
      return false;
    }
    if (!scriptLoginControl(target.region, input ? undefined : subject)) {
      if (subject !== target.account && subject !== target.password) tracePage('login-control-unmatched');
      return false;
    }
    return registerSubmit(target, epoch);
  }

  document.addEventListener('focusin', (event) => {
    if (!monitoring || !event.isTrusted || event.target === hint?.host) return;
    const input = eventInput(event);
    if (input) track(input);
    if (filling?.input === input) return;
    if (hint?.kind === 'accounts' && hint.anchor !== input) close();
    if (focusing?.input !== input) focusing = undefined;
  }, true);
  document.addEventListener('input', (event) => {
    if (!monitoring || !event.isTrusted) return;
    const input = eventInput(event);
    if (!input) return;
    if (filling) close();
    const autofilled = input.matches(':autofill');
    if (!autofilled && activeInput(document) !== input) return;
    if (!autofilled) userEdited.add(input);
    filledValues.delete(input);
    track(input, autofilled ? 'autofill' : 'edit');
    if (tracked?.input !== input || (event instanceof InputEvent && event.isComposing)) return;
    if (!autofilled) refreshInputCandidate(tracked.target, input);
    if (tracked.source === 'autofill' || tracked.source === 'clear') {
      if (hint?.anchor === input || focusing?.input === input) close();
    } else void suggest(input, 'edit').catch(() => undefined);
  }, true);
  document.addEventListener('secret-box-script-value', (event) => {
    if (!monitoring) return;
    const input = eventInput(event);
    if (!input) return;
    const current = submission;
    track(input, 'script');
    if (current && !current.input && input === current.target.newPassword && !input.value) current.changeCleared = true;
    if (current?.input && [current.target.account, current.target.password,
        current.target.newPassword, current.target.confirmation].includes(input)) {
      void current.staged.then((staged) => {
        if (staged && submission === current) refreshInputCandidate(current.target, input);
      });
    }
    const prefix = hint?.anchor === input ? hint.query?.prefix
      : focusing?.input === input ? focusing.prefix : undefined;
    if (!filling && prefix && prefix !== input.value) close();
    else recheckFields();
    checkSubmission();
  }, true);
  function formReset(event: Event) {
    const current = tracked;
    if (!monitoring || !current || current.input.form !== event.target) return;
    setTimeout(() => {
      if (!monitoring || tracked !== current || event.defaultPrevented) return;
      if (event.target instanceof HTMLFormElement) {
        for (const field of event.target.elements) {
          if (field instanceof HTMLInputElement) {
            userEdited.delete(field);
            filledValues.delete(field);
          }
        }
      }
      track(current.input, 'clear');
      if (submission?.input && submissionForm(submission) === event.target) abandonSubmission(submission);
      else if (submission?.target.newPassword?.value === '' && submissionForm(submission) === event.target) {
        submission.changeCleared = true;
        checkSubmission();
      }
      if (hint?.target?.region === event.target || focusing?.target.region === event.target) close();
    }, 0);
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
    if (event.isTrusted) documentInteracted = true;
    if (!monitoring || !event.isTrusted || event.button !== 0) return;
    const subject = event.composedPath()[0];
    const view = subject instanceof Element && subject.closest('flutter-view');
    flutterPress = view ? { view, before: activeInput(document), at: performance.now() } : undefined;
  }, true);
  document.addEventListener('click', (event) => {
    if (event.isTrusted) {
      documentInteracted = true;
      if (event.button === 0) {
        markActivation(event);
        recordResultInteraction(event);
      }
    }
    const epoch = monitoring;
    if (epoch && event.isTrusted && event.button === 0) {
      const revision = ++clickRevision;
      const press = flutterPress;
      flutterPress = undefined;
      if (filling) close();
      const subject = event.composedPath()[0];
      const current = submission;
      const control = subject instanceof Element ? submitControl(subject.closest('button, input')) : null;
      if (control?.form && !control.matches(':disabled')) {
        gesture = { form: control.form, submitter: control, expiresAt: performance.now() + 1200 };
      } else {
        gesture = undefined;
        if (!registerScriptSubmit(event, epoch)) registerFlutterSubmit(event, epoch);
      }
      discardCompetingControl(event, current);
      if (event.target === hint?.host) return;
      const input = eventInput(event);
      const view = input?.closest('flutter-view') ?? (subject instanceof Element ? subject.closest('flutter-view') : null);
      if (view && (!input || flutterRegion(input))) {
        const previous = press?.view === view && performance.now() - press.at <= 1000 ? press.before : activeInput(document);
        suggestAfterFlutterClick(view, input, previous, epoch, revision);
      } else if (input) {
        void suggest(input, 'click').catch(() => undefined);
      } else if (hint?.kind === 'accounts' || focusing) close();
    }
  }, true);
  document.addEventListener('focusout', () => {
    const current = hint;
    if (current?.kind !== 'accounts') return;
    setTimeout(() => {
      if (hint === current && !ownsFocus(current)) close();
    }, 0);
  }, true);
  document.addEventListener('keydown', (event) => {
    if (!event.isTrusted) return;
    documentInteracted = true;
    const enter = event.key === 'Enter' && !event.isComposing && !event.repeat;
    if (enter) {
      markActivation(event);
      if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) recordResultInteraction(event);
    }
    const epoch = monitoring;
    const input = eventInput(event);
    if (epoch && enter) {
      const current = submission;
      if (input?.form) {
        if (locateInput(input)) {
          gesture = { form: input.form, expiresAt: performance.now() + 1200 };
        }
      }
      if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (!registerScriptSubmit(event, epoch) && !input?.form) registerFlutterSubmit(event, epoch);
        discardCompetingControl(event, current);
      }
    }
    if (event.key === 'Escape') {
      clickRevision++;
      if (hint?.kind === 'accounts' || focusing) close();
    }
    if (input && !event.isComposing && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      if (hint?.kind === 'accounts' && hint.anchor === input && hint.hasSuggestions && hint.target && unchanged(hint.target)) {
        event.preventDefault();
        hint.iframe.focus();
        hint.iframe.contentWindow?.postMessage({ type: 'secret-box-focus', hintId: hint.id, last: event.key === 'ArrowUp' }, extensionOrigin);
      } else void suggest(input, 'arrow').catch(() => undefined);
    }
  }, true);

  function markActivation(event: Event) {
    activation = event;
    setTimeout(() => { if (activation === event) activation = undefined; }, 0);
  }

  document.addEventListener('submit', (event) => {
    if (!event.isTrusted || !(event instanceof SubmitEvent) || !(event.target instanceof HTMLFormElement)) return;
    if (activation && challengeNavigation?.form === event.target && challengeNavigation.until >= performance.now()) {
      if (!event.submitter || verificationControl(event.submitter)) recordVerificationNavigation(event.target, event.submitter, true);
      else interruptResult();
    }
    const epoch = monitoring;
    if (!epoch) return;
    if (submission && event.target !== submissionForm(submission)) {
      abandonSubmission(submission);
    }
    const matchingGesture = gesture?.form === event.target && gesture.expiresAt >= performance.now() &&
      (!gesture.submitter || gesture.submitter === event.submitter);
    if (!matchingGesture && !activation) return;
    gesture = undefined;
    const target = locate(event.target, 'native');
    if (target) registerSubmit(target, epoch, event.submitter);
  }, true);
  document.addEventListener('formdata', (event) => {
    const current = submission;
    if (!event.isTrusted || !(event.target instanceof HTMLFormElement)) return;
    if (current && event.target === submissionForm(current)) return;
    if (current) abandonSubmission(current);
    if (!monitoring || !activation) return;
    const target = locate(event.target, 'native');
    const field = target?.password ?? target?.newPassword;
    if (target && field) registerSubmit(target, monitoring, undefined, field, true);
  }, true);

  function refreshInputCandidate(target: LoginTarget | null, input: HTMLInputElement) {
    if (!target || !monitoring || (submission && !submission.input)) return;
    if (!registerSubmit(target, monitoring, undefined, input) && submission?.input && submission.target === target) {
      abandonSubmission(submission);
    }
  }

  function loadUsername(epoch: SiteEpoch) {
    if (usernameLoading) return;
    usernameLoading = ask<string | null>({ type: 'site-username-read', epoch }).then((account) => {
      if (account && sameSiteEpoch(epoch, monitoring)) {
        usernameFlow = { account, expiresAt: Date.now() + INPUT_TTL };
        const field = activeInput(document);
        if (field && userEdited.has(field)) refreshInputCandidate(locateInput(field), field);
      }
    }).catch(() => undefined);
  }

  function registerSubmit(target: LoginTarget, epoch: SiteEpoch, submitter?: HTMLElement | null,
    input?: HTMLInputElement, navigationOnly = false) {
    if (document.visibilityState !== 'visible' || invalid(target)) {
      if (!input) tracePage('login-fields-rejected');
      return false;
    }
    const form = target.region instanceof HTMLFormElement ? target.region : undefined;
    const action = form && formAction(form, submitter);
    const declaredAction = form && formAction(form, submitter, true);
    const address = action && navigationAddress(action);
    const actions = address ? [address] : [];
    if (!target.password && !target.newPassword) {
      const account = target.account?.value.trim();
      if (input || !account) return false;
      usernameFlow = { account, region: target.region, expiresAt: Date.now() + INPUT_TTL };
      void ask({ type: 'site-username', account, action: actions[0], epoch }).catch(() => undefined);
      return true;
    }
    const flow = usernameFlow && usernameFlow.expiresAt > Date.now() &&
      (!usernameFlow.region || usernameFlow.region === target.region) ? usernameFlow.account : undefined;
    const credentials = { account: target.account?.value ?? flow ?? '', password: (target.newPassword ?? target.password)!.value };
    const currentPassword = target.newPassword ? target.password?.value : undefined;
    if ((!credentials.account.trim() && !currentPassword) || !credentials.password ||
        (target.confirmation && target.confirmation.value !== credentials.password)) {
      if (!input) tracePage('login-fields-rejected');
      return false;
    }
    if (!input || hint?.kind === 'save') close();
    clearSubmission();
    const id = crypto.randomUUID();
    const authenticatedBefore = authenticatedPage();
    const submittedAt = lastSubmittedAt = Math.max(Date.now(), lastSubmittedAt + 0.01);
    const staged = ask<boolean>({ type: input ? 'site-input' : 'site-submit', formId: target.id, id, submittedAt, credentials,
      actions, currentPassword, epoch, navigationOnly, signature: {
        action: declaredAction ? actions[0] : undefined,
        accountField: fieldName(target.account), passwordField: fieldName(target.password),
      } }).catch(() => false);
    const node = target.region.getRootNode();
    const root = node instanceof ShadowRoot ? node : document;
    const endpoint = declaredAction ? actions[0] : undefined;
    const routeAction = declaredAction ? routeAddress(declaredAction) : undefined;
    const current = { target, epoch, id, staged, authenticatedBefore, root, input: !!input, navigationOnly, routeAction,
      activeField: input ?? (target.newPassword ?? target.password)!, started: performance.now(), endpoint, declaredAction,
      succeeded: false, disappeared: false, activation };
    submission = current;
    observer = new MutationObserver(checkSubmission);
    observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['aria-invalid', 'aria-hidden', 'aria-label', 'disabled', 'hidden', 'class', 'style', 'inert'] });
    if (root !== document) observer.observe(document, { subtree: true, childList: true });
    if (endpoint && PerformanceObserver.supportedEntryTypes.includes('resource')) {
      resourceObserver = new PerformanceObserver(checkSubmission);
      resourceObserver.observe({ type: 'resource' });
    }
    setTimeout(() => { if (submission === current) clearSubmission(); }, input ? INPUT_TTL : HINT_TTL);
    return true;
  }
  document.addEventListener('invalid', (event) => {
    if (event.isTrusted && (event.target === submission?.target.account || event.target === submission?.target.password)) discardFailed();
  }, true);

  window.addEventListener('message', (event) => {
    const current = hint;
    if (!current || event.source !== current.iframe.contentWindow || event.origin !== extensionOrigin) return;
    if (event.data?.type === 'secret-box-ready') {
      sendQuery(current);
    } else if (event.data?.type === 'secret-box-unavailable' && current.kind === 'accounts') {
      close();
    } else if (event.data?.type === 'secret-box-size' && Number.isFinite(event.data.height)) {
      current.iframe.style.height = `${Math.max(42, Math.min(event.data.height, innerHeight - 28))}px`;
      position(current);
    } else if ((event.data as Partial<HintState> | undefined)?.type === 'secret-box-state' &&
        current.kind === 'accounts' && event.data.revision === current.query?.revision &&
        typeof event.data.hasSuggestions === 'boolean') {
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
    } else if (event.data?.type === 'secret-box-leave' && current.kind === 'accounts') {
      setTimeout(() => {
        if (hint === current && !ownsFocus(current)) close();
      }, 0);
    }
  });
  window.addEventListener('scroll', () => {
    if (hint?.kind === 'accounts' || focusing) close();
  }, true);
  window.addEventListener('resize', () => { if (hint) position(hint); }, true);
  function routeChanged() {
    routeRevision++;
    if (hint || focusing) close();
    tracked = undefined;
    toolbarTarget = undefined;
    clickRevision++;
    flutterPress = undefined;
    if (submission?.routed && submission.routed !== routeAddress(location.href)) submission.routed = undefined;
    checkSubmission();
  }
  window.addEventListener('hashchange', routeChanged);
  window.addEventListener('popstate', routeChanged);
  navigation?.addEventListener('currententrychange', routeChanged);
  window.addEventListener('pagehide', () => {
    stopResultObservation?.();
    challengeNavigation = undefined;
    signedOutResultSeen = false;
    resultCompletionSeen = false;
    stopPageObservation();
    document.dispatchEvent(new Event('secret-box-stop-script-observer'));
    close();
    clearSubmission();
    usernameFlow = undefined;
    usernameLoading = undefined;
    clickRevision++;
    flutterPress = undefined;
    toolbarTarget = undefined;
    monitoring = null;
  });
  window.addEventListener('pageshow', (event) => {
    if (event.isTrusted && event.persisted) checkMonitoring();
  });
  document.addEventListener('visibilitychange', (event) => {
    if (!event.isTrusted) return;
    if (document.visibilityState === 'visible') {
      if (submission) checkSubmission();
      else if (hint?.kind !== 'save') checkPending();
    } else if ((hint?.kind === 'accounts' && !ownsFocus(hint)) || focusing) close();
  });

  function setField(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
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
    grantId?: string): Promise<boolean> {
    const target = hintId ? hintTarget(formId, hintId) : toolbarTarget;
    if (!target || target.id !== formId || filling || (hintId && !hint?.hasSuggestions)) return false;
    const current = hint;
    const operation = target.kind === 'flutter' && current && hintId && target.account
      ? { hint: current, input: target.account } : undefined;
    if (target.kind === 'flutter' && (!operation || !grantId)) return false;
    filling = operation;

    const valid = () => Date.now() < expiresAt && document.visibilityState === 'visible' && unchanged(target) &&
      (!hintId || hintTarget(formId, hintId) === target) && (!operation || filling === operation);

    try {
      if (hintId && !operation && (!grantId || !await ask<boolean>({ type: 'site-fill-check', grantId, epoch: current!.epoch }))) return false;
      const account = current?.anchor === target.password && target.account?.value && !isAutofilled(target.account)
        ? null : target.account;
      const fields = [[account, credentials.account], [target.password, credentials.password]] as const;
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
        if (field.value === value) filledValues.set(field, value);
      }
      if (!valid() || fields.some(([field, value]) => field && field.value !== value)) return false;
      const filled = target.password ?? target.account;
      if (filled) {
        track(filled, 'autofill');
        refreshInputCandidate(target, filled);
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

  chrome.runtime.onMessage.addListener((message: PageCommand, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !message) return false;
    switch (message.type) {
      case 'form-target': {
        const active = activeInput(document);
        toolbarTarget = active?.form ? locateInput(active) ?? undefined : undefined;
        if (!toolbarTarget) {
          const candidates = Array.from(document.forms, (form) => locate(form, 'native'))
            .filter((form): form is LoginTarget => form !== null);
          toolbarTarget = candidates.length === 1 ? candidates[0] : undefined;
        }
        respond(toolbarTarget?.id ?? null);
        break;
      }
      case 'form-check':
        if (message.hintId) respond(!!hintTarget(message.formId, message.hintId));
        else {
          const target = focusing?.target.id === message.formId && focusing.input === activeInput(document)
            ? focusing.target : toolbarTarget;
          respond(!message.formId || (target?.id === message.formId && unchanged(target)));
        }
        break;
      case 'form-fill':
        void fill(message.formId, message.credentials, message.expiresAt, message.hintId, message.grantId)
          .then(respond, () => respond(false));
        return true;
      case 'hint-close':
        if (hint?.id === message.hintId) close(false);
        respond(true);
        break;
      case 'hint-hold':
        if (hint?.id === message.hintId) hint.heldUntil = Date.now() + 120_000;
        respond(hint?.id === message.hintId);
        break;
      case 'hint-refresh':
        if (hint?.id === message.hintId) {
          if (hint.kind === 'accounts' && hint.anchor?.isConnected && !hint.shadow.activeElement) hint.anchor.focus();
          hint.heldUntil = undefined;
          hint.iframe.contentWindow?.postMessage({ type: 'secret-box-refresh', hintId: hint.id }, extensionOrigin);
        }
        respond(hint?.id === message.hintId);
        break;
      case 'mark-saved':
        if (submission?.id === message.submissionId) clearSubmission();
        if (hint?.kind === 'save' && hint.id === message.hintId) hint.saved = true;
        respond(true);
        break;
      case 'pending-open':
        checkPending(message.manual);
        respond(true);
        break;
      case 'navigation-result':
        respond(message.frameExit
          ? navigationResult(true).state === 'success' && authenticationVisible() ? { state: 'success' } : { state: 'continue' }
          : message.observeUntil ? observeResult(message) : resultEvidence(message));
        break;
      case 'login-trace-enable':
        enableTrace(message.until);
        tracePage(monitoring ? 'page-monitor-ready' : 'page-monitor-unavailable');
        respond(true);
        break;
      case 'site-monitor':
        checkMonitoring();
        respond(true);
        break;
      case 'site-route': {
        const current = submission;
        if (current?.id === message.submissionId) {
          const next = new URL(message.url);
          const original = new URL(current.target.url);
          if (next.origin === original.origin && next.href === location.href) {
            noteRoute(current, next.href);
            checkSubmission();
          }
        }
        respond(true);
        break;
      }
    }
    return false;
  });

  checkMonitoring();
}

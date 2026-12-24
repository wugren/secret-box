import { HINT_TTL, INPUT_TTL, navigationAddress, navigationFingerprint, sameSiteEpoch } from './protocol';
import type { LoginSignature, SiteEpoch, Target } from './protocol';
import { isDeclaredAuthorization, isDeclaredReturn, isDeclaredService } from './declared-auth';
import type { DeclaredAuth } from './declared-auth';
import type { PanelOwner } from './save-panel';

type DocumentTarget = Omit<Target, 'formId'>;
export type NavigationStart = { address?: string; fingerprint?: string; browserTime: number; observedAt: number };
type ResultLocation = { address: string; fragment: string; parameters: string[] };
export type RequestOutcome = 'pending' | 'success' | 'failure';

export interface TrackedLogin {
  id: string;
  source: Target;
  epoch: SiteEpoch;
  submittedAt: number;
  progressDeadline?: number;
  progressDocumentId?: string;
  staged: boolean;
  unmarkedLogin?: boolean;
  verifiedFormPostDocumentId?: string;
  input?: boolean;
  navigationOnly?: boolean;
  topSubmissionAt?: number;
  topSubmissionAction?: string;
  onlyForFallback?: boolean;
  frameExit?: boolean;
  frameExitReported?: boolean;
  frameAncestors?: Pick<Target, 'documentId' | 'frameId' | 'origin'>[];
  siblingFrameIds?: number[];
  uniqueSourceOrigin?: boolean;
  signature?: LoginSignature;
  usernameStep?: 'marked';
  scriptSubmit?: boolean;
  sourceAddress?: string;
  parentReload?: boolean;
  childEntry?: string;
  widgetSubmission?: boolean;
  parentPost?: boolean;
  accountHashBeforeStep?: string;
  actions: string[];
  sourceRouteChanged?: boolean;
  declaredAuth?: DeclaredAuth;
  declaredPhase?: 'service' | 'authorized';
  declaredNavigationKeys?: string[];
  declaredReturned?: boolean;
  declaredReturnFromDocumentId?: string;
  attempt?: NavigationStart & { from: string };
  requireAuthentication?: boolean;
  destination?: DocumentTarget;
  destinationStartedAt?: number;
  destinationLocation?: ResultLocation;
  completed?: boolean;
  destinationHttpStatus?: number;
  requestSucceeded?: boolean;
  ajaxRequests?: { id: string; startedAt?: number; method?: 'GET' | 'POST'; matchesAction: boolean;
    localPost?: boolean; saveOfferPost: boolean; outcome: RequestOutcome }[];
  ajaxOverflow?: boolean;
  result?: DocumentTarget;
  generatedPassword?: boolean;
  saveOfferRequestSucceeded?: boolean;
  saveOfferDocumentId?: string;
  saveOfferReviewDocumentId?: string;
  saveOfferDomReady?: boolean;
  saveOfferRetainedAfterInterruption?: boolean;
  saveOfferLocation?: ResultLocation;
  saveOfferUsed?: boolean;
  saveOfferWindowRequested?: boolean;
  savePromptWindow?: { id: number; hintId: string };
  savePanel?: PanelOwner & { ready?: boolean };
  manualSaveHintId?: string;
  hintId?: string;
  presented?: boolean;
  autoPresented?: boolean;
  autoNewPresented?: boolean;
  destinationDomReady?: boolean;
  resultConfirmed?: boolean;
}

const prefix = 'login-navigation:';
const key = (tabId: number) => prefix + tabId;
const tracked = new Map<number, TrackedLogin>();
const restored = chrome.storage.session.get(null).then((entries) => {
  for (const [name, value] of Object.entries(entries)) {
    if (!name.startsWith(prefix)) continue;
    const login = value as TrackedLogin;
    if (login?.source && login.signature?.formId && name === key(login.source.tabId)) {
      tracked.set(login.source.tabId, login);
    } else {
      void chrome.storage.session.remove(name).catch(() => undefined);
    }
  }
});

export async function trackedLogin(tabId: number) {
  await restored;
  return activeLogin(tabId);
}

export function activeLogin(tabId: number) {
  const login = tracked.get(tabId);
  return login && Date.now() < loginExpiresAt(login) ? login : undefined;
}

export function loginExpiresAt(login: TrackedLogin) {
  return login.progressDeadline ?? login.submittedAt + (login.input ? INPUT_TTL : HINT_TTL);
}

export async function trackLogin(login: TrackedLogin, previousInputId?: string) {
  await restored;
  const previous = tracked.get(login.source.tabId);
  if (!login.staged || Date.now() >= loginExpiresAt(login) ||
      (previous?.submittedAt ?? 0) > login.submittedAt) return false;
  // A form handler can send its request before the trusted submit message
  // reaches the worker. Transfer only requests belonging to that input draft.
  if (!login.input && previous?.input && previous.id === previousInputId && !previous.result && !previous.destination &&
      Date.now() < loginExpiresAt(previous) && sameSiteEpoch(previous.epoch, login.epoch) &&
      previous.source.documentId === login.source.documentId && previous.source.formId === login.source.formId &&
      previous.source.frameId === login.source.frameId && previous.source.origin === login.source.origin) {
    const sameAction = previous.signature?.actionFingerprint === login.signature?.actionFingerprint;
    login.ajaxRequests = previous.ajaxRequests?.filter((entry) => entry.startedAt !== undefined && entry.startedAt >= login.submittedAt)
      .map((entry) => ({ ...entry, matchesAction: sameAction && entry.matchesAction, saveOfferPost: sameAction && entry.saveOfferPost }));
    login.ajaxOverflow = previous.ajaxOverflow;
  }
  if (!login.input && previous?.input && !previous.result &&
      previous.source.documentId === login.source.documentId && previous.signature?.formId === login.signature?.formId &&
      previous.epoch.revision === login.epoch.revision && login.actions.some((action) => previous.actions.includes(action))) {
    const submittedAt = Math.floor(login.submittedAt);
    if (previous.attempt && previous.attempt.observedAt >= submittedAt) login.attempt = previous.attempt;
    if (previous.destination && previous.destinationStartedAt !== undefined && previous.destinationStartedAt >= submittedAt) {
      login.destination = previous.destination;
      login.destinationStartedAt = previous.destinationStartedAt;
      login.completed = previous.completed;
      login.destinationLocation = previous.destinationLocation;
      login.destinationHttpStatus = previous.destinationHttpStatus;
      login.requireAuthentication = previous.requireAuthentication;
    }
  }
  tracked.set(login.source.tabId, login);
  await rememberLogin(login).catch(() => undefined);
  return true;
}

export async function rememberLogin(login: TrackedLogin) {
  if (tracked.get(login.source.tabId) === login) await chrome.storage.session.set({ [key(login.source.tabId)]: login });
}

export async function forgetLogin(tabId: number, login?: TrackedLogin) {
  await restored;
  if (login && tracked.get(tabId) !== login) return false;
  tracked.delete(tabId);
  await chrome.storage.session.remove(key(tabId));
  return true;
}

export async function loginTabs() {
  await restored;
  return [...tracked.keys()];
}

export async function forgetExpiredLogin(tabId: number) {
  await restored;
  const login = tracked.get(tabId);
  if (login && Date.now() >= loginExpiresAt(login) && await forgetLogin(tabId, login)) return login;
}

export function manualPendingInSource(login: TrackedLogin | undefined): login is TrackedLogin {
  return !!login?.staged && !login.unmarkedLogin && !login.navigationOnly && !login.sourceRouteChanged && !login.destination && !login.result;
}

async function fingerprint(value: string) {
  const bytes = new TextEncoder().encode(value);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return btoa(String.fromCharCode(...hash));
}

export async function resultLocation(value: string): Promise<ResultLocation | undefined> {
  const address = navigationAddress(value);
  if (!address) return;
  const url = new URL(value);
  if (url.search.length + url.hash.length > 16_384 || url.searchParams.size > 64) return;
  // Callbacks can carry authorization data in either part of the URL.
  const [fragment, ...parameters] = await Promise.all([
    fingerprint(url.hash),
    ...Array.from(url.searchParams, (pair) => fingerprint(JSON.stringify(pair))),
  ]);
  return { address, fragment, parameters };
}

export function onlyRemovedQuery(previous?: ResultLocation, next?: ResultLocation) {
  if (!previous || !next || previous.address !== next.address || previous.fragment !== next.fragment) return false;
  let position = 0;
  for (const parameter of next.parameters) {
    const index = previous.parameters.indexOf(parameter, position);
    if (index === -1) return false;
    position = index + 1;
  }
  return true;
}

export function linkedDeclaredTransition(login: TrackedLogin, details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  committedAt: number, start?: NavigationStart) {
  const declaration = login.declaredAuth;
  const from = login.destination ?? login.source;
  const attempt = start ?? login.attempt;
  if (!declaration || login.input || login.sourceRouteChanged || from.frameId !== 0 || details.frameId !== 0 ||
      details.transitionQualifiers.some((qualifier) => qualifier === 'from_address_bar' || qualifier === 'forward_back') ||
      !['link', 'form_submit'].includes(details.transitionType) ||
      !attempt?.fingerprint || attempt.observedAt < login.submittedAt || attempt.browserTime > details.timeStamp ||
      committedAt - attempt.observedAt >= 10_000 ||
      attempt.fingerprint !== navigationFingerprint(details.url) ||
      (!start && login.attempt && login.attempt.from !== from.documentId)) return;
  if (!login.declaredPhase && !login.destination && isDeclaredService(declaration, details.url)) return 'declared-service';
  if (login.declaredPhase === 'service' && isDeclaredAuthorization(declaration, details.url)) return 'declared-authorized';
  if (login.declaredPhase === 'authorized' && !login.declaredReturned && details.transitionType === 'link' &&
      isDeclaredReturn(declaration, details.url)) {
    return 'declared-return';
  }
}

export type TransitionReport = { address: string; fingerprint: string; observedAt: number; challenge?: boolean; nativeQuery?: boolean;
  scriptContinuation?: boolean; submissionId?: string };
export type ContinuationReason = 'origin-unmatched' | 'browser-initiated' | 'transition-unmatched' | 'start-unmatched';

export function linkedTransition(login: TrackedLogin, details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  committedAt: number, report?: TransitionReport, start?: NavigationStart) {
  const qualifiers = details.transitionQualifiers;
  if (qualifiers.includes('from_address_bar') || qualifiers.includes('forward_back')) return;
  if (!['link', 'form_submit', 'auto_subframe', 'manual_subframe'].includes(details.transitionType)) return;
  if (report?.scriptContinuation) return;
  const from = login.destination ?? login.source;
  if (!start && login.attempt && login.attempt.from !== from.documentId) return;
  const attempt = start ?? login.attempt;
  if (attempt && (attempt.browserTime > details.timeStamp || attempt.observedAt < Math.floor(login.submittedAt))) return;
  const committedFingerprint = navigationFingerprint(details.url);
  if (attempt && !qualifiers.includes('server_redirect') && attempt.fingerprint !== committedFingerprint) return;
  const committedAddress = navigationAddress(details.url);
  const address = attempt?.address ?? committedAddress;
  if (!address) return;
  const reported = report?.address === address &&
    report.fingerprint === (attempt ? attempt.fingerprint : committedFingerprint) &&
    (attempt ? Math.abs(report.observedAt - attempt.observedAt) <= 1000
      : report.observedAt >= committedAt - 10_000 && report.observedAt <= committedAt + 1000) &&
    (report.fingerprint === committedFingerprint || qualifiers.includes('server_redirect'));
  if (details.transitionType === 'form_submit') {
    if (login.input && !login.navigationOnly) return;
    const linkedChallenge = reported && report?.challenge;
    if (login.destination ? linkedChallenge : login.actions.includes(address)) return 'form';
    return;
  }
  // In a child frame Chromium can report a native user submission as manual_subframe.
  if (details.transitionType === 'manual_subframe' && login.source.frameId &&
      details.frameId === login.source.frameId && attempt && !login.input) {
    if (login.destination ? reported && report?.challenge : login.actions.includes(address)) return 'form';
  }
  if (reported && !report?.nativeQuery) return 'script';
  if (!login.destination && !login.input && details.frameId === from.frameId && login.attempt?.from === from.documentId &&
      attempt?.browserTime === login.attempt.browserTime && qualifiers.includes('client_redirect') &&
      details.transitionType !== 'link') return 'script';
}

// A verification or guidance step on the current top-level destination can continue the same login
// in a new same-origin document. Plain links, reloads, browser-initiated and cross-origin navigations stay unrelated.
export function linkedContinuation(login: TrackedLogin, details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  start?: NavigationStart, report?: TransitionReport): 'continue' | ContinuationReason | undefined {
  const destination = login.destination;
  if (!destination || destination.frameId !== 0 || details.frameId !== 0 || login.source.frameId !== 0) return;
  const navigation = navigationAddress(details.url);
  const origin = navigation ? new URL(navigation).origin : undefined;
  if (destination.origin !== login.source.origin || !origin || origin !== login.source.origin) return 'origin-unmatched';
  const qualifiers = details.transitionQualifiers;
  if (qualifiers.includes('from_address_bar') || qualifiers.includes('forward_back')) return 'browser-initiated';
  const form = details.transitionType === 'form_submit';
  const script = details.transitionType === 'link' && qualifiers.includes('client_redirect');
  const continuationReport = report?.scriptContinuation === true && !report.challenge && report.submissionId === undefined;
  if (!form && !script && !continuationReport) return 'transition-unmatched';
  const attempt = start ?? login.attempt;
  const committed = navigationFingerprint(details.url);
  if (!attempt?.fingerprint || login.attempt?.from !== destination.documentId ||
      attempt.browserTime > details.timeStamp || attempt.observedAt < Math.floor(login.submittedAt) || !committed) return 'start-unmatched';
  const serverRedirect = qualifiers.includes('server_redirect');
  if (!serverRedirect && attempt.fingerprint !== committed) return 'start-unmatched';
  if (!form && !script) {
    if (!report || report.address !== (attempt.address ?? navigation) || report.fingerprint !== attempt.fingerprint ||
        Math.abs(report.observedAt - attempt.observedAt) > 1000 || (!serverRedirect && report.fingerprint !== committed)) {
      return 'start-unmatched';
    }
  }
  return 'continue';
}

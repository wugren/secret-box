import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'vite';

globalThis.chrome = {
  storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
};
const [{ output }] = await build({
  configFile: false, logLevel: 'silent',
  build: { write: false, lib: { entry: 'extension/login-navigation.ts', formats: ['es'] } },
});
const { linkedContinuation, linkedTransition } = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'));
const { navigationAddress, navigationFingerprint } = await import('../../extension/protocol.ts');

const origin = 'https://www.paypal.com';
const other = 'https://developer.paypal.com';
const verifyUrl = origin + '/us/authflow/verify?fixture=unit';
const nextUrl = origin + '/us/myaccount/home';
const laterUrl = origin + '/signin/activate-web-authn';
const crossUrl = other + '/dashboard/';
const sourceDoc = { tabId: 7, documentId: 'source-doc', origin, frameId: 0 };
const destDoc = { tabId: 7, documentId: 'dest-doc', origin, frameId: 0 };
const startedAt = 9000;
const submittedAt = 8000;
const attemptFor = (url, overrides = {}) => ({
  address: navigationAddress(url), fingerprint: navigationFingerprint(url), browserTime: startedAt, observedAt: startedAt, from: 'dest-doc', ...overrides,
});
const login = (overrides = {}) => {
  const destination = overrides.destination ?? destDoc;
  return { id: 'submit-1', epoch: { bindingId: 'binding', origin: destination.origin, revision: 1 },
    source: sourceDoc, destination, submittedAt, staged: true, actions: [], attempt: attemptFor(nextUrl), ...overrides };
};
const details = (url, transitionType = 'link', transitionQualifiers = [], timeStamp = 9500) =>
  ({ tabId: 7, frameId: 0, url, transitionType, transitionQualifiers, timeStamp });
const report = (url, overrides = {}) => ({ address: navigationAddress(url), fingerprint: navigationFingerprint(url), observedAt: startedAt, ...overrides });

test('LC01 same-origin form submit and client redirect advance only through the continuation check', () => {
  assert.equal(linkedContinuation(login(), details(nextUrl, 'form_submit')), 'continue');
  assert.equal(linkedContinuation(login(), details(nextUrl, 'link', ['client_redirect'])), 'continue');
  assert.equal(linkedContinuation(login({ destination: undefined }), details(nextUrl, 'form_submit')), undefined);
  assert.equal(linkedContinuation(login(), { ...details(nextUrl, 'form_submit'), frameId: 1 }), undefined);
  assert.equal(linkedContinuation(login({ source: { ...sourceDoc, frameId: 2 } }), details(nextUrl, 'form_submit')), undefined);
});

test('LC02 marked script continuation advances only a same-origin destination and same-origin navigation', () => {
  const marked = report(laterUrl, { scriptContinuation: true });
  assert.equal(linkedContinuation(login({ attempt: attemptFor(laterUrl) }), details(laterUrl), undefined, marked), 'continue');
  assert.equal(linkedContinuation(login({ destination: { ...destDoc, origin: other }, attempt: attemptFor(laterUrl) }), details(laterUrl), undefined, marked), 'origin-unmatched');
  assert.equal(linkedContinuation(login({ attempt: attemptFor(crossUrl) }), details(crossUrl), undefined, report(crossUrl, { scriptContinuation: true })), 'origin-unmatched');
});

test('LC03 browser-initiated navigation is reported before transition classification', () => {
  assert.equal(linkedContinuation(login(), details(nextUrl, 'form_submit', ['forward_back'])), 'browser-initiated');
  assert.equal(linkedContinuation(login(), details(nextUrl, 'form_submit', ['from_address_bar'])), 'browser-initiated');
  assert.equal(linkedContinuation(login(), details(nextUrl, 'link', ['client_redirect', 'forward_back'])), 'browser-initiated');
});

test('LC04 unmatched transitions and unusable continuation reports are transition-unmatched', () => {
  assert.equal(linkedContinuation(login(), details(nextUrl, 'link', [])), 'transition-unmatched');
  assert.equal(linkedContinuation(login(), details(nextUrl, 'typed', [])), 'transition-unmatched');
  assert.equal(linkedContinuation(login(), details(nextUrl, 'reload', [])), 'transition-unmatched');
  const attempt = attemptFor(laterUrl);
  assert.equal(linkedContinuation(login({ attempt }), details(laterUrl), undefined, report(laterUrl, { scriptContinuation: true, challenge: true })), 'transition-unmatched');
  assert.equal(linkedContinuation(login({ attempt }), details(laterUrl), undefined, report(laterUrl, { scriptContinuation: true, submissionId: 'submit-1' })), 'transition-unmatched');
  assert.equal(linkedContinuation(login({ attempt }), details(laterUrl), undefined, report(laterUrl)), 'transition-unmatched');
});

test('LC05 missing or mismatched attempt and report attribution is start-unmatched', () => {
  assert.equal(linkedContinuation(login({ attempt: undefined }), details(nextUrl, 'form_submit')), 'start-unmatched');
  assert.equal(linkedContinuation(login({ attempt: attemptFor(nextUrl, { from: 'other-doc' }) }), details(nextUrl, 'form_submit')), 'start-unmatched');
  assert.equal(linkedContinuation(login({ attempt: attemptFor(nextUrl, { browserTime: 9600 }) }), details(nextUrl, 'form_submit')), 'start-unmatched');
  assert.equal(linkedContinuation(login({ attempt: attemptFor(nextUrl, { observedAt: 7000 }) }), details(nextUrl, 'form_submit')), 'start-unmatched');
  assert.equal(linkedContinuation(login({ attempt: attemptFor(nextUrl, { fingerprint: undefined }) }), details(nextUrl, 'form_submit')), 'start-unmatched');
  assert.equal(linkedContinuation(login(), details(nextUrl + '?step=2', 'form_submit')), 'start-unmatched');
  assert.equal(linkedContinuation(login({ attempt: attemptFor(verifyUrl) }), details(nextUrl, 'form_submit', ['server_redirect'])), 'continue');
  const attempt = attemptFor(laterUrl);
  assert.equal(linkedContinuation(login({ attempt }), details(laterUrl), undefined, report(laterUrl, { scriptContinuation: true, observedAt: 7000 })), 'start-unmatched');
  assert.equal(linkedContinuation(login({ attempt }), details(laterUrl), undefined, report(laterUrl, { scriptContinuation: true, address: navigationAddress(nextUrl) })), 'start-unmatched');
  assert.equal(linkedContinuation(login({ attempt }), details(laterUrl), undefined, report(laterUrl, { scriptContinuation: true, fingerprint: navigationFingerprint(nextUrl) })), 'start-unmatched');
});

test('LC06 generic transition association is unchanged for other-site hops but excludes marked continuations', () => {
  const crossAttempt = attemptFor(crossUrl);
  const crossLogin = login({ destination: { ...destDoc, origin: other }, attempt: crossAttempt });
  assert.equal(linkedTransition(crossLogin, details(crossUrl, 'link', ['client_redirect']), 10000, report(crossUrl)), 'script');
  assert.equal(linkedTransition(crossLogin, details(crossUrl, 'form_submit'), 10000, report(crossUrl, { challenge: true })), 'form');
  assert.equal(linkedTransition(login(), details(nextUrl, 'link', ['client_redirect']), 10000,
    report(nextUrl, { scriptContinuation: true })), undefined);
  assert.equal(linkedTransition(crossLogin, details(crossUrl, 'link', ['client_redirect']), 10000,
    report(crossUrl, { scriptContinuation: true })), undefined);
  assert.equal(linkedTransition(login(), details(nextUrl, 'link', ['client_redirect']), 10000, report(nextUrl)), 'script');
});

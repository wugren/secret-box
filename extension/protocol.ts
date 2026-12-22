import { sha256 } from '@noble/hashes/sha2.js';
import type { ItemSummary, Keyring, LockedPasswordItem, PasswordSecret } from '../shared/vault/types';

export interface Binding {
  bindingId?: string;
  appOrigin: string;
  zoneHost: string;
  userId: string;
  label: string;
  publicKey?: Keyring['public_key'];
}

export interface Target {
  tabId: number;
  documentId: string;
  origin: string;
  formId: string;
  frameId?: number;
  topOrigin?: string;
  topDocumentId?: string;
  parentFrameId?: number;
  parentDocumentId?: string;
}

export type SiteEpoch = { bindingId: string; origin: string; revision: number };
export type VaultPolicy = { revision: number; binding: Binding | null };

export function sameSiteEpoch(left: SiteEpoch | null, right: SiteEpoch | null) {
  return left?.bindingId === right?.bindingId && left?.origin === right?.origin && left?.revision === right?.revision;
}

export function siteEpoch(policy: VaultPolicy, origin: string): SiteEpoch | null {
  const { binding, revision } = policy;
  if (!binding?.bindingId || !origin.startsWith('https://') || origin === binding.appOrigin ||
      origin === `https://${binding.zoneHost}` || origin === `https://sys.${binding.zoneHost}`) return null;
  return { bindingId: binding.bindingId, origin, revision };
}

export interface Credentials {
  account: string;
  password: string;
}

export function validLoginCredentials(credentials: Credentials | undefined, currentPassword?: string) {
  return typeof credentials?.account === 'string' && credentials.account.length <= 4096 &&
    typeof credentials.password === 'string' && !!credentials.password && credentials.password.length <= 16_384 &&
    (currentPassword === undefined || (typeof currentPassword === 'string' && currentPassword.length <= 16_384));
}

// A fill marker describes the source, never the user's intent or the authentication result.
export function loginCandidateState(evidence: {
  marked: boolean; submitted: boolean; attributed: boolean; authenticated: boolean;
}): 'reject' | 'pending' | 'confirmed' {
  if (!evidence.submitted || !evidence.attributed) return 'reject';
  return evidence.authenticated ? 'confirmed' : 'pending';
}

export type LoginSignature = { action?: string; actionFingerprint?: string; formMethod?: 'GET' | 'POST'; accountField?: string;
  implicitMethod?: boolean;
  passwordField?: string; newPasswordField?: string; accountHash?: string; changePassword?: boolean;
  formId?: string; accountId?: string; passwordId?: string;
  changePasswordFields?: { current?: string; fresh?: string; confirmation?: string } };
export type LoginSubmission = { id: string; submittedAt: number; credentials: Credentials;
  unmarkedLogin?: boolean;
  actions: string[]; input?: boolean; previousInputId?: string; navigationOnly?: boolean;
  currentPassword?: string; newPasswordOnly?: boolean; signature?: LoginSignature; onlyForFallback?: boolean;
  usernameStep?: 'marked'; generatedId?: string; filledItemId?: string; scriptSubmit?: boolean; childEntry?: string; widgetSubmission?: boolean };
export type PromptEdit = Partial<Credentials>;
export type LoginOutcome = 'authenticated' | 'login-form' | 'submitted';
export type SaveOfferState = 'ready' | 'waiting' | 'failed' | 'retry';
export type NavigationResult = 'success' | 'failure' | 'continue';
export type ResultInterruption = 'interaction' | 'cancelled' | 'evidence';
export type NavigationEvidence = { state: NavigationResult; paypalManualInteraction?: true; interruption?: ResultInterruption };

export const loginPageTraceCodes = [
  'page-monitor-ready', 'page-monitor-unavailable', 'login-form-unmatched', 'login-control-unmatched',
  'login-username-advanced', 'login-action-ambiguous', 'login-group-unmatched',
  'login-password-unavailable', 'login-autofill-unmatched', 'login-widget-submitting',
  'login-username-empty', 'login-username-invalid', 'login-username-source-unverified',
  'login-username-unavailable', 'login-username-ambiguous',
  'login-password-empty', 'login-password-source-unverified', 'login-password-target-mismatch',
  'login-username-fill-confirmed', 'login-password-fill-confirmed',
  'login-username-fill-unobserved', 'login-password-fill-unobserved',
  'login-username-fill-ineligible', 'login-password-fill-ineligible',
  'login-username-fill-invalidated', 'login-password-fill-invalidated',
  'login-username-fill-mismatch', 'login-password-fill-mismatch',
  'login-fields-rejected', 'navigation-observation-unsupported',
  'login-callback-frame-missing', 'login-callback-attempt-missing', 'login-callback-mismatch',
  'login-reminder-pending',
  'login-widget-recognized', 'login-widget-parent-mismatch', 'login-widget-context-changed',
  'login-username-edit-verified', 'login-password-edit-verified', 'login-username-step-missing',
  'login-username-edit-missing', 'login-password-edit-missing', 'login-password-edit-changed',
  'login-attempt-existing', 'login-attempt-hidden', 'login-attempt-created',
  'login-attempt-invalidated', 'login-attempt-expired', 'login-attempt-consumed',
  'navigation-source-unmatched', 'result-awaiting-auth-evidence',
  'result-waiting-document', 'result-waiting-verification', 'result-waiting-login-form',
  'result-observation-expired',
] as const;
export type LoginPageTraceCode = typeof loginPageTraceCodes[number];
export type SubmissionConfirmation = { kind: 'hint'; id: string } |
  { kind: 'duplicate' | 'generated'; itemId?: string } | { kind: 'unavailable' | 'manual-pending' };

export function navigationAddress(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.origin + url.pathname;
  } catch {
    return undefined;
  }
}

export function navigationFingerprint(value: string) {
  if (value.length > 32_768 || !navigationAddress(value)) return;
  return textFingerprint(new URL(value).href);
}

export function isPayPalDeveloperDashboard(address: string | undefined) {
  return !!address && /^https:\/\/developer\.paypal\.com\/dashboard(?:\/|$)/u.test(address);
}

export function paypalAccountFingerprint(value: string | undefined) {
  const account = value?.trim();
  if (!account || account.length > 4096) return;
  if (/^[^\s@]+@[^\s@]+$/u.test(account)) return textFingerprint(account.toLowerCase());
  const number = account.replace(/[+().\s-]/gu, '');
  if (/^\d{6,15}$/u.test(number)) return textFingerprint(number);
}

export function textFingerprint(value: string) {
  const bytes = new TextEncoder().encode(value);
  return btoa(String.fromCharCode(...sha256(bytes)));
}

export type FillGrant = { credentials: Credentials; expiresAt: number };
export type FillDecision = { kind: 'locked' } | ({ kind: 'ready' } & FillGrant);

export type Duration = 5 | 15 | 30 | 60;
export type SaveMode = 'new' | 'update';
export type SavePromptDismissal = 'ignore' | 'never';
export type SaveResult = { state: 'saved' | 'failed' | 'unknown'; message: string; retry?: SaveMode };
export type PasswordDetail = { summary: ItemSummary; secret: PasswordSecret; recordVersion: string };
export type PopupItems =
  | { locked: true; items: LockedPasswordItem[] }
  | { locked: false; items: ItemSummary[] };
export type VaultSessionReset = {
  channel: 'vault-session-reset';
  bindingId: string | undefined;
  connectionInvalid: boolean;
  webOnly?: boolean;
};
export type AccountChoice = Pick<ItemSummary, 'id' | 'name' | 'account' | 'tag'> & { sourceOrigin?: string };
export function accountSuggestionText(account: string) {
  return account || '未填写账号';
}

export type RankedAccountChoice = AccountChoice & { updatedAt?: string };
export type AutomaticFillChoice = RankedAccountChoice & { recordVersion: string };
export function accountUseKey(bindingId: string, itemId: string) {
  return `account-used:${bindingId}:${itemId}`;
}
export type ManualFillField = 'account' | 'password';
export type ManualFill = { field: ManualFillField; sourceOrigin: string; formId: string; recordVersion: string };
export const HINT_TTL = 2 * 60_000;
export const INPUT_TTL = 90_000;
export const USERNAME_TTL = 5 * 60_000;
export const MINIMUM_GENERATED_PASSWORD_LENGTH = 9;
export function validPreviousUsername(account: string) {
  return account.length > 1 && account.length <= 100;
}
export type HintQuery = { type: 'secret-box-query'; hintId: string; prefix: string; revision: number };
export type HintState = { type: 'secret-box-state'; revision: number; hasSuggestions: boolean };

export type HintView =
  | { kind: 'accounts'; accounts: RankedAccountChoice[]; canGenerate?: boolean }
  | { kind: 'save'; account: string; origin: string; action: 'new' | 'update' | 'none';
      updates: AccountChoice[]; preferredUpdateId?: string; canEditPassword?: boolean; result?: SaveResult; trackDismissal?: boolean; saveOffer?: true;
      presentationExpiresAt?: number };

export interface PopupState {
  binding: Binding | null;
  expiresAt: number;
  pendingSite?: string;
  toolbarTarget?: Omit<Target, 'formId'>;
  toolbarAccounts?: string[];
}

export type SiteRequest =
  | { type: 'site-status' }
  | ({ epoch: SiteEpoch } & (
    | { type: 'site-prepare-accounts' }
    | { type: 'site-auto-fill'; formId: string; requestId: string; account?: string }
    | { type: 'site-focus'; formId: string; focusId: string; generate?: boolean }
    | { type: 'site-fill-check'; grantId: string }
    | ({ type: 'site-submit'; formId: string } & LoginSubmission)
    | ({ type: 'site-input'; formId: string } & LoginSubmission)
    | { type: 'site-native-top' | 'site-native-action'; formId: string; submissionId: string; action: string; observedAt: number }
    | { type: 'site-username'; account: string; action?: string; edited?: boolean; fieldId?: string; marked?: boolean; observedAt?: number;
        continuation?: 'frame' | 'parent' | 'top' }
    | { type: 'site-frame-exit' }
    | { type: 'site-verification-progress'; submissionId: string }
    | { type: 'site-failed'; formId: string; submissionId: string }
    | { type: 'site-close'; hintId: string }
    | { type: 'site-pending'; submissionId?: string; manual?: boolean; outcome?: LoginOutcome }));

export type WidgetAttempt = { epoch: SiteEpoch; submittedAt: number; submissionId?: string };

export type ExtensionRequest = SiteRequest
  | { type: 'site-login-trace'; code: LoginPageTraceCode }
  | { type: 'login-hint-started' | 'login-hint-rendered'; hintId: string }
  | { type: 'site-script-navigation'; observationId: string; address: string; fingerprint: string; submissionId?: string; observedAt?: number;
      parentPost?: { childEntry: string; activationAt: number; widget?: WidgetAttempt };
      challenge?: boolean; nativeQuery?: boolean; paypalVerificationReturn?: boolean; paypalCodeSubmit?: true }
  | { type: 'site-script-navigation-aborted'; observationId: string; fingerprint?: string; submissionId?: string;
      paypalCodeInvalidated?: true }
  | { type: 'site-script-reload'; observationId: string; fingerprint: string; submissionId?: string; activationAt: number; aborted?: boolean }
  | { type: 'site-result-changed'; submissionId?: string; resultSubmissionId?: string }
  | { type: 'site-result-interrupted'; submissionId?: string; resultSubmissionId?: string;
      paypalManualInteraction?: true; reason?: ResultInterruption }
  | { type: 'site-save-offer-state'; submissionId: string; state: SaveOfferState }
  | { type: 'prepare-panel' }
  | { type: 'state'; captureTarget?: boolean }
  | { type: 'open-app'; bindingId: string }
  | { type: 'check-connection' }
  | { type: 'bind'; appOrigin: string }
  | { type: 'unbind' }
  | { type: 'lock' }
  | { type: 'unlock'; password: string; duration: Duration; hintId?: string; fillId?: string }
  | { type: 'items' }
  | { type: 'detail'; itemId: string }
  | { type: 'toolbar-fill'; itemId: string; target: Omit<Target, 'formId'>; manual?: ManualFill }
  | { type: 'toolbar-field'; target: Omit<Target, 'formId'>; field: ManualFillField }
  | { type: 'hint-generate'; hintId: string }
  | { type: 'open-pending' }
  | { type: 'hint-view'; hintId: string }
  | { type: 'hint-manage'; hintId: string }
  | { type: 'hint-edit'; hintId: string; edit: PromptEdit }
  | { type: 'hint-unlock'; hintId: string }
  | { type: 'hint-fill'; hintId: string; itemId: string }
  | { type: 'hint-save'; hintId: string; mode: SaveMode; itemId?: string }
  | { type: 'hint-dismiss'; hintId: string; reason?: SavePromptDismissal };

export type SavePanelCommand =
  | { type: 'save-panel-show'; hintId: string; panelId: string }
  | { type: 'save-panel-check'; panelId: string; visible: boolean }
  | { type: 'save-panel-close'; panelId: string };

export type PageCommand =
  | SavePanelCommand
  | { type: 'widget-manual-reminder'; sourceOrigin: string; epoch: SiteEpoch; expiresAt: number }
  | { type: 'login-trace-enable'; until: number }
  | { type: 'focused-frame' }
  | { type: 'form-target'; field?: ManualFillField }
  | { type: 'form-check'; formId: string; hintId?: string; automatic?: string; field?: ManualFillField }
  | { type: 'form-fill'; formId: string; itemId: string; hintId?: string; grantId?: string; credentials: Credentials;
      expiresAt: number; automatic?: string; field?: ManualFillField }
  | { type: 'generation-target'; formId: string; hintId: string }
  | { type: 'generation-fill'; formId: string; hintId: string; generatedId: string; password: string }
  | { type: 'hint-close'; hintId: string }
  | { type: 'hint-hold'; hintId: string }
  | { type: 'hint-refresh'; hintId: string }
  | { type: 'mark-saved'; submissionId: string; hintId: string }
  | { type: 'login-confirmed'; submissionId: string }
  | { type: 'reloaded-login-form'; signature: LoginSignature; verifiedWidgetReturn?: boolean }
  | { type: 'site-monitor' }
  | { type: 'site-clear-autofill'; bindingId: string }
  | { type: 'site-route'; submissionId: string; url: string; history?: boolean }
  | { type: 'site-request-completed'; submissionId: string; saveOffer?: true }
  | { type: 'save-offer-evidence'; submissionId: string; signature?: LoginSignature; inSource?: boolean; observeUntil?: number; httpStatus?: number;
      requireResponseStatus?: true }
  | { type: 'navigation-result'; signature?: LoginSignature;
      parentPost?: boolean; verifiedWidgetReturn?: boolean; verifiedFormPost?: boolean;
      requireAuthentication?: boolean; providerAuthenticated?: boolean; frameExit?: boolean; frameSubmittedAt?: number; verifySubmittedSource?: boolean;
      paypalDeveloperResult?: boolean; paypalAccountResult?: 'pending' | 'redirect' | 'destination' | 'same-document';
      paypalAccountHash?: string;
       submissionId?: string; resultSubmissionId?: string; observeUntil?: number; httpStatus?: number }
  | { type: 'paypal-manual-check'; fingerprint: string; epoch: SiteEpoch }
  | { type: 'pending-open'; manual?: boolean };

export type VaultCommand =
  | { type: 'bind'; appOrigin: string }
  | { type: 'prepare-app-launch' }
  | { type: 'policy-sync' }
  | { type: 'state'; tabId?: number }
  | { type: 'check-connection' }
  | { type: 'lock' }
  | { type: 'unlock'; password: string; duration: Duration }
  | { type: 'items' }
  | { type: 'detail'; itemId: string }
  | { type: 'prepare-accounts'; origin: string; epoch: SiteEpoch }
  | { type: 'toolbar-accounts'; origin: string; epoch: SiteEpoch }
  | { type: 'auto-fill-accounts'; origin: string; epoch: SiteEpoch }
  | { type: 'hint-create'; target: Target; epoch: SiteEpoch; focusId?: string; generate?: boolean }
  | { type: 'submission-stage'; target: Target; epoch: SiteEpoch; submission: LoginSubmission; stepAccount?: string }
  | { type: 'submission-progress'; target: Target; epoch: SiteEpoch; submissionId: string }
  | { type: 'submission-matches-saved'; target: Target; epoch: SiteEpoch; submissionId: string }
  | { type: 'submission-username'; target: Target; epoch: SiteEpoch; submissionId: string; stepAccount?: string }
  | { type: 'submission-confirm'; target: Target; epoch: SiteEpoch; submissionId: string; manual?: boolean; allowAutomatic?: boolean; activeManualHintId?: string;
      paypalVerifiedReturn?: true; saveOffer?: true }
  | { type: 'hint-pending'; target: Omit<Target, 'formId'>; epoch: SiteEpoch;
      submissionId?: string; manual?: boolean; outcome?: LoginOutcome }
  | { type: 'hint-view'; hintId: string }
  | { type: 'hint-edit'; hintId: string; edit: PromptEdit }
  | { type: 'hint-target'; hintId: string }
  | { type: 'hint-dismiss'; hintId: string }
  | { type: 'site-close'; target: Omit<Target, 'formId'>; hintId: string }
  | { type: 'site-failed'; target: Target; submissionId: string }
  | { type: 'pending-dismiss'; tabId: number; submissionId?: string }
  | { type: 'hint-save'; hintId: string; mode: SaveMode; itemId?: string }
  | { type: 'hint-generate'; hintId: string; length: number; account: string }
  | { type: 'generation-cancel'; generatedId: string }
  | { type: 'fill'; target: Target; itemId: string; hintId?: string; resume?: boolean; recordVersion?: string; manual?: ManualFill };

export type PanelLifecycle = { panel: 'open' | 'close'; documentId: string };
export type VaultRequest = { channel: 'vault'; policy: VaultPolicy; command: VaultCommand; panelId?: string };
export type WritePermission = { channel: 'write-permission'; binding: Binding; target: Target; epoch: SiteEpoch;
  submissionId: string; browser: boolean; automatic?: boolean; saveOfferHintId?: string };
export type AccountUseTimes = { channel: 'account-use-times'; keys: string[] };
export type Result<T> = { value: T; error?: never } | { value?: never; error: string };

export function sameBinding(left: Binding | null, right: Binding | null) {
  return left?.appOrigin === right?.appOrigin && left?.userId === right?.userId && left?.bindingId === right?.bindingId;
}

export async function within<T>(operation: Promise<T>, duration: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), duration);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function ask<T>(message: ExtensionRequest): Promise<T> {
  const reply = await chrome.runtime.sendMessage(message) as Result<T> | undefined;
  if (!reply) throw new Error('扩展后台不可用，请重试');
  if (reply.error !== undefined) throw new Error(reply.error);
  return reply.value;
}

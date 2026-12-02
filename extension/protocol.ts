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

export type LoginSignature = { action?: string; accountField?: string; passwordField?: string };
export type LoginSubmission = { id: string; submittedAt: number; credentials: Credentials;
  actions: string[]; input?: boolean; navigationOnly?: boolean; currentPassword?: string; signature?: LoginSignature };
export type PromptEdit = Partial<Credentials>;
export type LoginOutcome = 'authenticated' | 'login-form';
export type NavigationResult = 'success' | 'failure' | 'continue';
export type NavigationEvidence = { state: NavigationResult; challengeRoutes?: string[] };

export const loginPageTraceCodes = [
  'page-monitor-ready', 'page-monitor-unavailable', 'login-form-unmatched', 'login-control-unmatched',
  'login-fields-rejected', 'navigation-observation-unsupported',
  'navigation-source-unmatched', 'result-awaiting-auth-evidence',
] as const;
export type LoginPageTraceCode = typeof loginPageTraceCodes[number];
export type SubmissionConfirmation = { kind: 'hint'; id: string } | { kind: 'duplicate' | 'unavailable' };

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

export function textFingerprint(value: string) {
  const bytes = new TextEncoder().encode(value);
  return btoa(String.fromCharCode(...sha256(bytes)));
}

export type FillGrant = { credentials: Credentials; expiresAt: number };
export type FillDecision = { kind: 'locked' } | ({ kind: 'ready' } & FillGrant);

export type Duration = 5 | 15 | 30 | 60;
export type SaveMode = 'new' | 'update';
export type SaveResult = { state: 'saved' | 'failed' | 'unknown'; message: string; retry?: SaveMode };
export type PasswordDetail = { summary: ItemSummary; secret: PasswordSecret };
export type PopupItems =
  | { locked: true; items: LockedPasswordItem[] }
  | { locked: false; items: ItemSummary[] };
export type VaultSessionReset = {
  channel: 'vault-session-reset';
  bindingId: string | undefined;
  connectionInvalid: boolean;
};
export type AccountChoice = Pick<ItemSummary, 'id' | 'name' | 'account' | 'tag'>;
export const HINT_TTL = 2 * 60_000;
export const INPUT_TTL = 90_000;
export type HintQuery = { type: 'secret-box-query'; hintId: string; prefix: string; revision: number };
export type HintState = { type: 'secret-box-state'; revision: number; hasSuggestions: boolean };

export type HintView =
  | { kind: 'accounts'; accounts: AccountChoice[] }
  | { kind: 'save'; account: string; origin: string; action: 'new' | 'update' | 'unlock' | 'unavailable' | 'none';
      updates: AccountChoice[]; canEditPassword?: boolean; result?: SaveResult };

export interface PopupState {
  binding: Binding | null;
  expiresAt: number;
  pendingSite?: string;
  toolbarTarget?: Omit<Target, 'formId'>;
}

export type SiteRequest =
  | { type: 'site-status' }
  | ({ epoch: SiteEpoch } & (
    | { type: 'site-focus'; formId: string; focusId: string }
    | { type: 'site-fill-check'; grantId: string }
    | ({ type: 'site-submit'; formId: string } & LoginSubmission)
    | ({ type: 'site-input'; formId: string } & LoginSubmission)
    | { type: 'site-username'; account: string; action?: string }
    | { type: 'site-username-read' }
    | { type: 'site-frame-exit' }
    | { type: 'site-failed'; formId: string; submissionId: string }
    | { type: 'site-close'; hintId: string }
    | { type: 'site-pending'; submissionId?: string; manual?: boolean; outcome?: LoginOutcome }));

export type ExtensionRequest = SiteRequest
  | { type: 'site-login-trace'; code: LoginPageTraceCode }
  | { type: 'login-hint-rendered'; hintId: string }
  | { type: 'site-script-navigation'; observationId: string; address: string; fingerprint: string; submissionId?: string;
      challenge?: boolean; nativeQuery?: boolean }
  | { type: 'site-script-navigation-aborted'; observationId: string; fingerprint?: string; submissionId?: string }
  | { type: 'site-result-changed' }
  | { type: 'site-result-interrupted' }
  | { type: 'state'; captureTarget?: boolean }
  | { type: 'check-connection' }
  | { type: 'bind'; appOrigin: string }
  | { type: 'unbind' }
  | { type: 'lock' }
  | { type: 'unlock'; password: string; duration: Duration; hintId?: string; fillId?: string }
  | { type: 'items' }
  | { type: 'detail'; itemId: string }
  | { type: 'toolbar-fill'; itemId: string; target: Omit<Target, 'formId'> }
  | { type: 'open-pending' }
  | { type: 'hint-view'; hintId: string }
  | { type: 'hint-edit'; hintId: string; edit: PromptEdit }
  | { type: 'hint-unlock'; hintId: string }
  | { type: 'hint-fill'; hintId: string; itemId: string }
  | { type: 'hint-save'; hintId: string; mode: SaveMode; itemId?: string }
  | { type: 'hint-dismiss'; hintId: string };

export type PageCommand =
  | { type: 'login-trace-enable'; until: number }
  | { type: 'form-target' }
  | { type: 'form-check'; formId: string; hintId?: string }
  | { type: 'form-fill'; formId: string; itemId: string; hintId?: string; grantId?: string; credentials: Credentials; expiresAt: number }
  | { type: 'hint-close'; hintId: string }
  | { type: 'hint-hold'; hintId: string }
  | { type: 'hint-refresh'; hintId: string }
  | { type: 'mark-saved'; submissionId: string; hintId: string }
  | { type: 'site-monitor' }
  | { type: 'site-route'; submissionId: string; url: string }
  | { type: 'navigation-result'; frameExit?: boolean; signature?: LoginSignature;
      requireAuthentication?: boolean; providerAuthenticated?: boolean; observeUntil?: number }
  | { type: 'pending-open'; manual?: boolean };

export type VaultCommand =
  | { type: 'bind'; appOrigin: string }
  | { type: 'policy-sync' }
  | { type: 'state'; tabId?: number }
  | { type: 'check-connection' }
  | { type: 'lock' }
  | { type: 'unlock'; password: string; duration: Duration }
  | { type: 'items' }
  | { type: 'detail'; itemId: string }
  | { type: 'hint-create'; target: Target; epoch: SiteEpoch; focusId?: string }
  | { type: 'submission-stage'; target: Target; epoch: SiteEpoch; submission: LoginSubmission }
  | { type: 'submission-confirm'; target: Target; epoch: SiteEpoch; submissionId: string }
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
  | { type: 'fill'; target: Target; itemId: string; hintId?: string; resume?: boolean };

export type VaultRequest = { channel: 'vault'; policy: VaultPolicy; command: VaultCommand };
export type WritePermission = { channel: 'write-permission'; binding: Binding; target: Target; epoch: SiteEpoch;
  submissionId: string; browser: boolean };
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

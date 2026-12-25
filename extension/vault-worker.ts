import { newUuid, sealRecord, verifyPublicKeyFingerprint } from '../shared/vault/crypto';
import { VaultError } from '../shared/vault/errors';
import { vaultBucketId } from '../shared/vault/identity';
import { buildSecret, buildSummary } from '../shared/vault/items';
import { VaultSession } from '../shared/vault/session';
import { PanelAccess } from './panel-access';
import type { PointerHead, VaultStorage, WriteConditions } from '../shared/vault/storage';
import type { ItemContainer, PasswordInput, StoredPointer } from '../shared/vault/types';
import { originOf, passwordOriginMatch } from './credential-origin';
import { MetadataSnapshotCache, pointerHead, sameHead, type SnapshotEntry, type SnapshotVersion } from './metadata-snapshot';
import { IndexedDbSnapshotPersistence } from './snapshot-store';
import { VaultCache, pointerHeadOf } from './vault-cache';
import { IndexedDbVaultCachePersistence } from './vault-cache-store';
import { pendingSiteCandidates, resolvePendingMatches, siteAccountCandidates } from './site-match';
import type {
  AccountChoice, AutomaticFillChoice, Binding, Credentials, FillDecision, HintView, PasswordDetail, PopupItems, RankedAccountChoice, Result, SaveMode, SaveResult, SiteEpoch, Target,
  PanelLifecycle, VaultCommand, VaultPolicy, VaultRequest, VaultSessionReset,
} from './protocol';
import { accountSuggestionText, accountUseKey, HINT_TTL, INPUT_TTL, MINIMUM_GENERATED_PASSWORD_LENGTH,
  sameBinding, sameSiteEpoch, siteEpoch, validLoginCredentials } from './protocol';
import { isAuthorizationFailure, isZoneUnreachable, ZoneAccess, ZoneAuthorizationError } from './zone';

type SessionSource = 'cache' | 'remote';

function isGenerationConflict(error: unknown): boolean {
  return error instanceof VaultError && error.code === 'conflict' && /代际/.test(error.message);
}

function isRetryableConflict(error: unknown): boolean {
  return error instanceof VaultError && error.code === 'conflict' && /正在更新/.test(error.message);
}

type PreparedWrite = { record: ItemContainer; conditions: WriteConditions };
type HintAccount = AutomaticFillChoice;
type GeneratedDraft = { id: string; target: Target; epoch: SiteEpoch; account: string; password: string;
  expiresAt: number; prepared: PreparedWrite };
type AutomaticSave = { generated: GeneratedDraft };

interface Pending {
  id: string;
  target: Target;
  credentials: Credentials;
  currentPassword?: string;
  filledItemId?: string;
  onlyForFallback?: boolean;
  succeeded?: boolean;
  usernameEdited?: boolean;
  promptEdited?: boolean;
  accountBeforeStep?: string;
  generatedId?: string;
  epoch: SiteEpoch;
  createdAt: number;
  expiresAt: number;
  sealed?: PreparedWrite;
  result?: SaveResult;
  mode?: SaveMode;
}

interface Hint {
  target: Target;
  epoch: SiteEpoch;
  focusId?: string;
  createdAt: number;
  expiresAt: number;
  pending?: Pending;
  accounts?: HintAccount[];
  selectedAccount?: HintAccount;
  versions?: Map<string, string>;
  browser?: boolean;
  generate?: boolean;
  saveOfferId?: string;
}

let binding: Binding | null = null;
let policy: VaultPolicy = { revision: -1, binding: null };
let access: ZoneAccess | undefined;
let session: VaultSession | undefined;
const panels = new PanelAccess();
let expiresAt = 0;
let lockTimer: ReturnType<typeof setTimeout> | undefined;
let revision = 0;
const hints = new Map<string, Hint>();
const pendingByTab = new Map<number, Pending>();
const staging = new Set<Extract<VaultCommand, { type: 'submission-stage' }>>();
const generatedDrafts = new Map<string, GeneratedDraft>();
const permits = new Map<number, (allowed: boolean) => void>();
let permitCounter = 0;
const accountUseRequests = new Map<number, (uses: Record<string, unknown>) => void>();
let accountUseCounter = 0;
let metadataCache: MetadataSnapshotCache | undefined;
let vaultCache: VaultCache | undefined;
let sessionSource: SessionSource | undefined;
let verification: Promise<StoredPointer> | undefined;
const snapshotPersistence = new IndexedDbSnapshotPersistence();
const vaultCachePersistence = new IndexedDbVaultCachePersistence();

function createMetadataCache(bindingId: string): MetadataSnapshotCache {
  return new MetadataSnapshotCache({
    bindingId,
    persistence: snapshotPersistence,
    source: {
      readHead: async () => {
        const storage = await authorizedStorage();
        return await storage.readPointerHead();
      },
      readListing: async () => {
        const storage = await authorizedStorage();
        return await readListing(storage);
      },
    },
  });
}

async function readListing(storage: VaultStorage): Promise<{ version: SnapshotVersion; entries: SnapshotEntry[] } | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await storage.readPointer();
    if (!before) return null;
    const rows = await storage.listPasswordMetadata();
    const after = await storage.readPointer();
    if (after && after.value.generation === before.value.generation && sameHead(before, after)) {
      return {
        version: { generation: before.value.generation, ...pointerHead(before) },
        entries: rows.map(({ metadata, recordVersion }) => ({ metadata, recordVersion })),
      };
    }
  }
  throw new VaultError('conflict', '保险箱列表正在更新，请重试');
}

function reset(connectionInvalid = false, generationChanged = false) {
  const revokedExpiry = expiresAt;
  revision++;
  clearTimeout(lockTimer);
  session?.lock();
  session = undefined;
  sessionSource = undefined;
  verification = undefined;
  expiresAt = 0;
  access = binding ? new ZoneAccess(binding.appOrigin) : undefined;
  hints.clear();
  staging.clear();
  generatedDrafts.clear();
  for (const id of pendingByTab.keys()) clearTab(id);
  for (const respond of permits.values()) respond(false);
  permits.clear();
  for (const respond of accountUseRequests.values()) respond({});
  accountUseRequests.clear();
  if (binding && (revokedExpiry || connectionInvalid || generationChanged)) {
    self.postMessage({
      channel: 'vault-session-reset', bindingId: binding.bindingId, connectionInvalid,
      ...(generationChanged ? { generationChanged: true } : {}),
    } satisfies VaultSessionReset);
  }
}

async function invalidateLocalCaches(): Promise<void> {
  const failures: unknown[] = [];
  try {
    await vaultCache?.invalidate();
  } catch (error) {
    failures.push(error);
  }
  try {
    await metadataCache?.invalidate();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length) throw failures[0];
}

async function secureReset(connectionInvalid = false, generationChanged = false): Promise<void> {
  let failure: unknown;
  try {
    await invalidateLocalCaches();
  } catch (error) {
    failure = error;
  }
  reset(connectionInvalid, generationChanged);
  if (failure) throw failure instanceof Error ? failure : new Error('本地密文缓存清除失败');
}

function expireSession(now = Date.now()) {
  if (expiresAt && now >= expiresAt) reset();
}

function scheduleLock() {
  clearTimeout(lockTimer);
  expireSession();
  if (expiresAt) lockTimer = setTimeout(scheduleLock, Math.max(0, expiresAt - Date.now()));
}

function canRead(panelId?: string) {
  const now = Date.now();
  expireSession(now);
  return panels.allows(panelId, expiresAt, now);
}

function sessionExpiry(panelId?: string) {
  return canRead(panelId) ? expiresAt : 0;
}

function createVaultCache(next: Binding): VaultCache | undefined {
  if (!next.bindingId) return undefined;
  return new VaultCache({
    bindingId: next.bindingId,
    bucketId: vaultBucketId(next.userId),
    persistence: vaultCachePersistence,
  });
}

function setBinding(next: Binding | null) {
  if (sameBinding(binding, next)) return;
  if (binding?.bindingId !== next?.bindingId) {
    const previous = metadataCache;
    metadataCache = next?.bindingId ? createMetadataCache(next.bindingId) : undefined;
    void previous?.invalidate().catch(() => undefined);
    const previousVault = vaultCache;
    vaultCache = next ? createVaultCache(next) : undefined;
    // Rebinding rotates bindingId, so the old cache key can never be loaded again; invalidate retries and clears it best-effort.
    void previousVault?.invalidate().catch(() => undefined);
  }
  reset();
  binding = next;
  access = next ? new ZoneAccess(next.appOrigin) : undefined;
  if (next) prefetchVaultCache();
}

function prefetchVaultCache() {
  const context = captureContext();
  const cache = context.cache;
  if (!cache) return;
  void (async () => {
    try {
      await cache.ready();
      if (!contextCurrent(context) || cache.snapshot) return;
      const storage = await authorizedStorage();
      if (!contextCurrent(context) || cache.snapshot) return;
      await cache.refreshOnline(storage);
    } catch (error) {
      if (!contextCurrent(context)) return;
      if (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError) await secureReset(true);
    }
  })().catch(() => undefined);
}

function applyPolicy(next: VaultPolicy) {
  if (next.revision < policy.revision) throw new Error('密匣授权状态已变化');
  if (next.revision === policy.revision) return;
  policy = next;
  setBinding(next.binding);
  for (const [tabId, pending] of pendingByTab) {
    if (!sameSiteEpoch(pending.epoch, siteEpoch(policy, pending.target.origin))) clearTab(tabId);
  }
  for (const [id, hint] of hints) {
    if (!sameSiteEpoch(hint.epoch, siteEpoch(policy, hint.target.origin))) hints.delete(id);
  }
}

function checkRevision(expected: number) {
  expireSession();
  if (revision !== expected) throw new Error('操作已失效，请重新开始');
}

async function authorizedStorage(): Promise<VaultStorage> {
  const current = binding;
  const currentAccess = access;
  const expected = revision;
  const context = captureContext();
  if (!current || !currentAccess) throw new Error('请先连接 BuckyOS 保险箱');
  let account: Binding;
  try {
    account = await currentAccess.account();
  } catch (error) {
    if (contextCurrent(context) && (error instanceof ZoneAuthorizationError || isAuthorizationFailure(error))) {
      await secureReset(true);
    }
    throw error;
  }
  if (account.userId !== current.userId) {
    if (contextCurrent(context)) await secureReset(true);
    throw new Error('BuckyOS 账号已切换，请重新绑定');
  }
  checkRevision(expected);
  return currentAccess.storage(current.userId);
}

async function readKeyring(storage: VaultStorage) {
  const pointer = await storage.readPointer();
  if (!pointer) throw new Error('请先打开网页 App 创建保险箱');
  const keyring = await storage.readKeyring(pointer.value.generation);
  if (pointer.value.generation !== keyring.value.generation_id) throw new Error('保险箱代际已变更，请重试');
  await verifyPublicKeyFingerprint(keyring.value);
  return { pointer, keyring };
}

async function unlockedSession(panelId?: string): Promise<VaultSession> {
  expireSession();
  const current = session;
  if (!current || current.isLocked || !canRead(panelId)) throw new Error('请先解锁保险箱');
  await verifyCurrentSession(current);
  if (!canRead(panelId)) throw new Error('保险箱已锁定');
  return current;
}

function cachedPointerFor(current: VaultSession): StoredPointer | undefined {
  const snapshot = vaultCache?.snapshot;
  if (!snapshot || snapshot.pointer.value.generation !== current.currentGeneration) return undefined;
  return {
    value: snapshot.pointer.value,
    version: snapshot.pointer.head.version,
    etag: snapshot.pointer.head.etag,
    objId: snapshot.pointer.head.objId,
  };
}

async function recoverVaultCache(current: VaultSession): Promise<StoredPointer | undefined> {
  const expected = revision;
  const context = captureContext();
  const cache = context.cache;
  if (!cache) return undefined;
  let storage: VaultStorage;
  try {
    storage = await authorizedStorage();
  } catch (error) {
    if (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError) {
      if (contextCurrent(context)) await secureReset(true);
      throw error;
    }
    if (isZoneUnreachable(error)) {
      if (contextCurrent(context)) return undefined;
      throw error;
    }
    throw error;
  }
  if (current !== session || current.isLocked || revision !== expected) throw new Error('操作已失效，请重新开始');
  let snapshot;
  try {
    snapshot = await cache.refreshOnline(storage);
  } catch (error) {
    if (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError) {
      if (contextCurrent(context)) await secureReset(true);
      throw error;
    }
    if (isZoneUnreachable(error)) {
      if (contextCurrent(context)) return undefined;
      throw error;
    }
    throw error;
  }
  if (!snapshot) return undefined;
  if (snapshot.pointer.value.generation !== current.currentGeneration) {
    if (contextCurrent(context)) await secureReset(false, true);
    throw new VaultError('conflict', '保险箱代际已变更，请重新加载并解锁');
  }
  if (current !== session || current.isLocked || revision !== expected) throw new Error('操作已失效，请重新开始');
  metadataCache?.observePointer({
    value: snapshot.pointer.value, version: snapshot.pointer.head.version,
    etag: snapshot.pointer.head.etag, objId: snapshot.pointer.head.objId,
  });
  return cachedPointerFor(current);
}

async function runOnlineVerificationNow(current: VaultSession): Promise<StoredPointer> {
  if (current !== session || current.isLocked) throw new Error('请先解锁保险箱');
  if (verification) {
    const pointer = await verification;
    if (current !== session || current.isLocked) throw new Error('保险箱已锁定');
    return pointer;
  }
  const task = performOnlineVerification(current);
  const tracked = task.finally(() => {
    if (verification === tracked) verification = undefined;
  });
  verification = tracked;
  void tracked.catch(() => undefined);
  return await task;
}

async function performOnlineVerification(current: VaultSession): Promise<StoredPointer> {
  const expected = revision;
  const context = captureContext();
  let storage: VaultStorage;
  try {
    storage = await authorizedStorage();
  } catch (error) {
    if (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError) {
      if (contextCurrent(context)) await secureReset(true);
    }
    throw error;
  }
  if (current !== session || current.isLocked || revision !== expected) throw new Error('操作已失效，请重新开始');
  let pointer: StoredPointer;
  try {
    pointer = await storage.requireActivePointer(current.currentGeneration);
    if (pointer.value.generation !== current.currentGeneration) {
      throw new VaultError('conflict', '保险箱代际已变更，请重新加载并解锁');
    }
  } catch (error) {
    if (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError) {
      if (contextCurrent(context)) await secureReset(true);
      throw error instanceof ZoneAuthorizationError ? error : new ZoneAuthorizationError('BuckyOS 登录已失效，请重新登录后再连接');
    }
    if (error instanceof VaultError && error.code === 'conflict') {
      if (contextCurrent(context) && isGenerationConflict(error)) await secureReset(false, true);
      throw error;
    }
    throw error;
  }
  if (current !== session || current.isLocked || revision !== expected) throw new Error('保险箱已锁定');
  metadataCache?.observePointer(pointer);
  return pointer;
}

async function verifyCurrentSession(current: VaultSession): Promise<StoredPointer> {
  const expected = revision;
  if (current !== session || current.isLocked) throw new Error('请先解锁保险箱');
  if (sessionSource === 'cache') {
    let cached = cachedPointerFor(current);
    if (!cached) {
      cached = await recoverVaultCache(current);
      if (!cached) throw new Error('本地缓存已清除，请联网后重试');
    }
    checkRevision(expected);
    if (current !== session || current.isLocked) throw new Error('保险箱已锁定');
    return cached;
  }
  return await runOnlineVerificationNow(current);
}

async function prioritizeAccounts<T extends HintAccount>(accounts: T[], epoch: SiteEpoch): Promise<T[]> {
  if (accounts.length < 2) return accounts;
  const keys = accounts.map(({ id }) => accountUseKey(epoch.bindingId, id));
  const accountUseRequest = ++accountUseCounter;
  const uses = await new Promise<Record<string, unknown>>((resolve) => {
    const timer = setTimeout(() => {
      accountUseRequests.delete(accountUseRequest);
      resolve({});
    }, 5000);
    accountUseRequests.set(accountUseRequest, (values) => {
      clearTimeout(timer);
      resolve(values);
    });
    self.postMessage({ accountUseRequest, keys });
  });
  const ranked = accounts.map((account, index) => {
    const used = uses[keys[index]];
    const time = typeof used === 'number' && Number.isFinite(used) ? used : Date.parse(account.updatedAt ?? '') || 0;
    return { account, time };
  });
  ranked.sort((left, right) => Number(!!left.account.sourceOrigin) - Number(!!right.account.sourceOrigin) ||
    right.time - left.time || left.account.account.localeCompare(right.account.account));
  return ranked.map(({ account }) => account);
}

function bestPerUsername<T extends HintAccount>(accounts: T[]): T[] {
  const usernames = new Set<string>();
  return accounts.filter(({ account }) => {
    if (usernames.has(account)) return false;
    usernames.add(account);
    return true;
  });
}

async function suggestionAccounts(accounts: HintAccount[], epoch: SiteEpoch) {
  const [preferred, ...rest] = bestPerUsername(await prioritizeAccounts(accounts, epoch));
  if (!preferred) return [];
  return [preferred, ...rest.sort((left, right) => {
    const first = accountSuggestionText(left.account);
    const second = accountSuggestionText(right.account);
    return first === second ? 0 : first < second ? -1 : 1;
  })];
}

async function currentSiteMetadata(): Promise<SnapshotEntry[]> {
  const cache = metadataCache;
  if (!cache) throw new Error('请先连接 BuckyOS 保险箱');
  return await cache.read();
}

async function freshSiteMetadata(cache = metadataCache): Promise<SnapshotEntry[]> {
  if (!cache) throw new Error('请先连接 BuckyOS 保险箱');
  return await cache.readFresh();
}

interface BindingContext {
  revision: number;
  binding: Binding | null;
  cache: VaultCache | undefined;
  metadata: MetadataSnapshotCache | undefined;
}

function captureContext(): BindingContext {
  return { revision, binding, cache: vaultCache, metadata: metadataCache };
}

function contextCurrent(context: BindingContext): boolean {
  return binding === context.binding && vaultCache === context.cache && metadataCache === context.metadata;
}

async function invalidateContextCache(context: BindingContext): Promise<void> {
  if (!contextCurrent(context) || !context.cache) return;
  await context.cache.invalidate();
}

async function matches(pending: Pending, rows?: SnapshotEntry[]): Promise<{ matchedId?: string; choices: HintAccount[]; preferredUpdateId?: string }> {
  const entries = pendingSiteCandidates(rows ?? await currentSiteMetadata(), pending.target.origin, {
    allowPublicSuffix: (source) => !!siteEpoch(policy, source),
  });
  const ordered = await prioritizeAccounts(entries, pending.epoch);
  return resolvePendingMatches(ordered, {
    account: pending.credentials.account,
    usernameEdited: !!pending.usernameEdited,
    hasCurrentPassword: !!pending.currentPassword,
    filledItemId: pending.filledItemId,
  });
}

async function classify(pending: Pending, rows?: SnapshotEntry[]): Promise<{ action: 'new' | 'update' | 'none';
  updates: HintAccount[]; matchedId?: string; preferredUpdateId?: string }> {
  const { matchedId, choices, preferredUpdateId } = await matches(pending, rows);
  if (matchedId) return { action: 'none', updates: [] };
  return { action: choices.length ? 'update' : 'new', updates: choices, preferredUpdateId };
}

function accountChoice({ id, name, account, tag, sourceOrigin }: HintAccount): AccountChoice {
  return { id, name, account, tag, sourceOrigin };
}

function rankedAccountChoice(account: HintAccount): RankedAccountChoice {
  return { ...accountChoice(account), updatedAt: account.updatedAt };
}

function getHint(id: string): Hint {
  const hint = hints.get(id);
  if (!hint || hint.expiresAt <= Date.now() || !sameSiteEpoch(hint.epoch, siteEpoch(policy, hint.target.origin)) ||
      (hint.pending && pendingByTab.get(hint.target.tabId) !== hint.pending)) {
    throw new Error('提示已失效，请重新操作');
  }
  return hint;
}

function hintFor(target: Target, epoch: SiteEpoch, pending?: Pending, focusId?: string, browser?: boolean, generate?: boolean,
  saveOffer = false): string {
  for (const [id, hint] of hints) {
    if (hint.target.tabId === target.tabId && hint.target.documentId === target.documentId &&
        hint.target.origin === target.origin && hint.target.formId === target.formId && hint.pending === pending && hint.focusId === focusId && hint.browser === browser &&
        hint.generate === generate && !!hint.saveOfferId === saveOffer && hint.expiresAt > Date.now() && sameSiteEpoch(hint.epoch, epoch)) return id;
  }
  const id = newUuid();
  const createdAt = Date.now();
  const expires = pending?.expiresAt ?? createdAt + HINT_TTL;
  hints.set(id, { target, epoch, pending, focusId, createdAt, expiresAt: expires, browser, generate,
    saveOfferId: saveOffer ? id : undefined });
  setTimeout(() => hints.delete(id), Math.max(0, expires - Date.now()));
  return id;
}

async function siteAccounts(origin: string, automatic = false): Promise<HintAccount[]> {
  const unlocked = session && !session.isLocked && canRead();
  if (automatic && !unlocked) return [];
  return siteAccountCandidates(await currentSiteMetadata(), origin, {
    automatic,
    allowPublicSuffix: (source) => !!siteEpoch(policy, source),
  });
}

async function hintView(hint: Hint): Promise<HintView> {
  const { pending, target } = hint;
  if (!pending) {
    if (hint.generate) return { kind: 'accounts', accounts: [], canGenerate: true };
    hint.accounts = await suggestionAccounts(await siteAccounts(target.origin), hint.epoch);
    return { kind: 'accounts', accounts: hint.accounts.map(rankedAccountChoice) };
  }
  if (pending.result?.state === 'unknown' || pending.result?.state === 'saved') {
    return { kind: 'save', action: pending.mode ?? 'new', updates: [], account: pending.credentials.account,
      origin: target.origin, result: pending.result, saveOffer: hint.saveOfferId ? true : undefined };
  }
  const { action, updates, preferredUpdateId } = await classify(pending);
  checkPending(hint, revision);
  hint.versions = new Map(updates.map(({ id, recordVersion }) => [id, recordVersion]));
  return { kind: 'save', action, updates: updates.map(accountChoice), preferredUpdateId,
    canEditPassword: !!session && !session.isLocked && canRead(),
    account: pending.credentials.account, origin: target.origin, result: pending.result, saveOffer: hint.saveOfferId ? true : undefined };
}

function clearPending(id: number) {
  const pending = pendingByTab.get(id);
  if (pending) {
    pending.credentials.password = '';
    pending.credentials.account = '';
    pending.currentPassword = undefined;
    pending.filledItemId = undefined;
    pending.sealed = undefined;
  }
  pendingByTab.delete(id);
  for (const [key, hint] of hints) if (hint.target.tabId === id && hint.pending) hints.delete(key);
}

function expirePending(pending: Pending) {
  const tabId = pending.target.tabId;
  if (pendingByTab.get(tabId) !== pending) return;
  const remaining = pending.expiresAt - Date.now();
  if (remaining <= 0) clearPending(tabId);
  else setTimeout(() => expirePending(pending), remaining);
}

function clearTab(id: number) {
  clearPending(id);
  for (const [key, hint] of hints) if (hint.target.tabId === id) hints.delete(key);
}

function checkPending(hint: Hint, expected: number) {
  checkRevision(expected);
  if (!hint.pending || pendingByTab.get(hint.target.tabId) !== hint.pending || hint.expiresAt <= Date.now() ||
      !sameSiteEpoch(hint.epoch, siteEpoch(policy, hint.target.origin))) throw new Error('待保存信息已失效');
}

async function authorizeWrite(hint: Hint, expected: number, automatic: boolean) {
  checkPending(hint, expected);
  const pending = hint.pending;
  if (!binding || !pending) throw new Error('请先连接 BuckyOS 保险箱');
  const permit = ++permitCounter;
  const allowed = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { permits.delete(permit); resolve(false); }, 5000);
    permits.set(permit, (value) => { clearTimeout(timer); resolve(value); });
    self.postMessage({ permit, binding, target: hint.target, epoch: hint.epoch,
      submissionId: pending.id, browser: !!hint.browser, automatic, saveOfferHintId: hint.saveOfferId });
  });
  checkPending(hint, expected);
  if (!allowed) throw new Error('站点授权或原登录页面已变化');
  await authorizedStorage();
  checkPending(hint, expected);
}

async function prepareNew(storage: VaultStorage, pending: Pick<Pending, 'target' | 'credentials'>): Promise<PreparedWrite> {
  const { keyring } = await readKeyring(storage);
  const input: PasswordInput = {
    type: 'password', name: new URL(pending.target.origin).hostname, account: pending.credentials.account,
    password: pending.credentials.password, url: pending.target.origin, note: '', tag: '',
  };
  return {
    record: await sealRecord(keyring.value, buildSummary(newUuid(), input), buildSecret(input)),
    conditions: { ifNoneMatch: '*' },
  };
}

function generatePassword(length: number) {
  const groups = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%&*+-_'];
  const random = new Uint32Array(1);
  function index(size: number) {
    const limit = 2 ** 32 - (2 ** 32 % size);
    do { crypto.getRandomValues(random); } while (random[0] >= limit);
    return random[0] % size;
  }
  const alphabet = groups.join('');
  const characters = groups.map((group) => group[index(group.length)]);
  while (characters.length < length) characters.push(alphabet[index(alphabet.length)]);
  for (let last = characters.length - 1; last > 0; last--) {
    const choice = index(last + 1);
    [characters[last], characters[choice]] = [characters[choice], characters[last]];
  }
  return characters.join('');
}

function generatedFor(pending: Pending) {
  const draft = pending.generatedId && generatedDrafts.get(pending.generatedId);
  if (draft && draft.expiresAt > Date.now() && draft.password === pending.credentials.password &&
      draft.target.tabId === pending.target.tabId && draft.target.documentId === pending.target.documentId &&
      sameSiteEpoch(draft.epoch, pending.epoch)) return draft;
}

async function writePrepared(storage: VaultStorage, prepared: PreparedWrite, pending: Pending,
  beforeCommit: () => Promise<void>, mode: SaveMode, context: BindingContext): Promise<SaveResult> {
  const { record, conditions } = prepared;
  const saved: SaveResult = { state: 'saved', message: mode === 'new' ? '已加密保存' : '密码已更新' };
  async function confirmed() {
    try {
      const existing = await storage.readContainer(record.generation_id, record.item_id);
      return existing?.value.record_version_id === record.record_version_id;
    } catch (error) {
      if (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError) {
        if (contextCurrent(context)) await secureReset(true);
        throw error;
      }
      return false;
    }
  }
  async function invalidateWithWarning(): Promise<string> {
    try {
      await invalidateContextCache(context);
      return saved.message;
    } catch {
      return `${saved.message}；本地缓存清理失败，请重新解锁`;
    }
  }
  if (pending.result?.state === 'unknown' && await confirmed()) {
    if (contextCurrent(context)) context.metadata?.scheduleRevalidate(true);
    return { ...saved, message: await invalidateWithWarning() };
  }
  try {
    const written = await storage.writeActiveContainer(record.generation_id, record, conditions, false, beforeCommit);
    if (!contextCurrent(context)) return saved;
    await applyWrittenSnapshot(context.metadata, record, written.pointer);
    if (!context.cache) return saved;
    const applied = await context.cache.applyWrite(record, written).catch(() => false);
    if (!applied) return { ...saved, message: await invalidateWithWarning() };
    return saved;
  } catch (error) {
    if (error instanceof VaultError && error.code === 'conflict') {
      if (await confirmed()) {
        if (contextCurrent(context)) context.metadata?.scheduleRevalidate(true);
        return { ...saved, message: await invalidateWithWarning() };
      }
      if (pending.result?.state === 'unknown') {
        let pointer: StoredPointer | null;
        try {
          pointer = await storage.readPointer();
        } catch (readError) {
          if (isAuthorizationFailure(readError) || readError instanceof ZoneAuthorizationError) {
            if (contextCurrent(context)) await secureReset(true);
            throw readError;
          }
          await invalidateContextCache(context).catch(() => undefined);
          return { state: 'unknown', message: '代际或条目已变化。无法确认原写入，请在网页 App 核对。' };
        }
        if (!pointer || pointer.value.generation !== record.generation_id) {
          if (contextCurrent(context)) await secureReset(false, true);
          throw new VaultError('conflict', '保险箱代际已变更，请重新加载并解锁');
        }
        return { state: 'unknown', message: `代际或条目已变化。无法确认原写入，请在网页 App 核对。${await invalidateContextCache(context).then(() => '', () => '；本地缓存清理失败，请重新解锁')}` };
      }
      if (mode === 'update') pending.sealed = undefined;
    }
    throw error;
  }
}

async function applyWrittenSnapshot(cache: MetadataSnapshotCache | undefined, record: ItemContainer, pointer: PointerHead | undefined): Promise<void> {
  if (!cache) return;
  if (record.container_version !== 2 || !pointer) {
    cache.scheduleRevalidate(true);
    return;
  }
  const head: SnapshotVersion = { generation: record.generation_id, ...pointer };
  const applied = await cache.applyWrite(record.metadata, record.record_version_id, head).catch(() => false);
  if (!applied) cache.scheduleRevalidate(true);
}

async function refreshCacheForWrite(current: VaultSession): Promise<void> {
  if (sessionSource !== 'cache') return;
  const expected = revision;
  const context = captureContext();
  let storage: VaultStorage;
  try {
    storage = await authorizedStorage();
  } catch (error) {
    if (contextCurrent(context) && (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError)) {
      await secureReset(true);
    }
    throw error;
  }
  if (current !== session || current.isLocked || revision !== expected) throw new Error('操作已失效，请重新开始');
  let pointer: StoredPointer;
  try {
    pointer = await storage.requireActivePointer(current.currentGeneration);
  } catch (error) {
    if (contextCurrent(context) && (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError)) {
      await secureReset(true);
    } else if (contextCurrent(context) && isGenerationConflict(error)) {
      await secureReset(false, true);
    }
    throw error;
  }
  const cached = cachedPointerFor(current);
  if (cached && cached.version === pointer.version && cached.etag === pointer.etag && cached.objId === pointer.objId) return;
  try {
    const snapshot = await vaultCache?.refreshOnline(storage);
    if (!snapshot) throw new Error('本地缓存不可用，请联网后重试');
    if (snapshot.pointer.value.generation !== current.currentGeneration) {
      throw new VaultError('conflict', '保险箱代际已变更，请重新加载并解锁');
    }
  } catch (error) {
    if (contextCurrent(context) && (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError)) {
      await secureReset(true);
    } else if (contextCurrent(context) && isGenerationConflict(error)) {
      await secureReset(false, true);
    }
    throw error;
  }
  if (current !== session || current.isLocked || revision !== expected) throw new Error('操作已失效，请重新开始');
}

async function prepareUpdate(pending: Pending, choice: HintAccount): Promise<PreparedWrite> {
  const current = await unlockedSession();
  await current.loadList({ cleanup: false });
  const { summary, secret } = await current.readCurrentItem(choice.id, choice.recordVersion);
  if (summary.deleted || secret.type !== 'password' || summary.account !== choice.account) throw new Error('条目已修改，请重新确认');
  const source = originOf(secret.url);
  if (source !== pending.target.origin &&
      !(source && choice.sourceOrigin === source && siteEpoch(policy, source) && !!pending.currentPassword &&
        passwordOriginMatch(pending.target.origin, source) === 'psl')) throw new Error('条目已修改，请重新确认');
  return current.prepareUpdate(summary.id, {
    type: 'password', name: summary.name, tag: summary.tag, account: pending.credentials.account || choice.account,
    password: pending.credentials.password, url: secret.url, note: secret.note,
  }, choice.recordVersion);
}

async function save(hint: Hint, mode: SaveMode, itemId?: string, automatic?: AutomaticSave): Promise<SaveResult> {
  const pending = hint.pending;
  if (!pending) throw new Error('没有可保存的登录信息');
  const generated = automatic?.generated;
  if (pending.result?.state === 'saved') return pending.result;
  if (pending.result?.state === 'unknown' && pending.mode !== mode) {
    throw new Error('请先核对上次提交结果');
  }
  if (pending.result?.state === 'unknown' && !pending.result.retry) return pending.result;
  const context = captureContext();
  const expected = context.revision;
  const beforeCommit = async () => {
    if (!contextCurrent(context)) throw new Error('操作已失效，请重新开始');
    // The storage method has captured its conditional pointer by this point.
    const current = await classify(pending, await freshSiteMetadata(context.metadata));
    if (!contextCurrent(context)) throw new Error('操作已失效，请重新开始');
    if (current.action !== mode || (mode === 'update' && !current.updates.some((choice) =>
      choice.id === pending.sealed?.record.item_id))) {
      throw new VaultError('conflict', '已有账号或保险箱状态已变化，请重新确认');
    }
    await authorizeWrite(hint, expected, !!automatic);
    if (generated && generatedFor(pending) !== generated) throw new VaultError('conflict', '生成的密码已失效，请重新确认');
  };
  if (pending.mode !== mode || (mode === 'update' && itemId && pending.sealed?.record.item_id !== itemId && pending.result?.state !== 'unknown')) {
    pending.sealed = undefined;
  }
  pending.mode = mode;
  try {
    checkPending(hint, expected);
    const storage = await authorizedStorage();
    if (!contextCurrent(context)) throw new Error('操作已失效，请重新开始');
    if (session && !session.isLocked && sessionSource === 'cache') {
      await refreshCacheForWrite(await unlockedSession());
    }
    let prepared = pending.sealed;
    if (!prepared) {
      const { action, updates } = await classify(pending, await freshSiteMetadata(context.metadata));
      if (!contextCurrent(context)) throw new Error('操作已失效，请重新开始');
      if (action === 'none') throw new Error('凭据已保存，无需再次写入');
      if (mode === 'new') {
        if (action !== 'new') throw new Error('账号已存在，请重新确认');
        prepared = generated && generated.account === pending.credentials.account
          ? generated.prepared : await prepareNew(storage, pending);
      } else {
        const choice = updates.find(({ id }) => id === itemId);
        if (!choice || hint.versions?.get(choice.id) !== choice.recordVersion) throw new Error('条目已修改，请重新确认');
        prepared = await prepareUpdate(pending, choice);
      }
    }
    checkPending(hint, expected);
    pending.sealed = prepared;
    pending.result = await writePrepared(storage, prepared, pending, beforeCommit, mode, context);
  } catch (error) {
    const authFailure = error instanceof ZoneAuthorizationError || isAuthorizationFailure(error);
    const generationConflict = isGenerationConflict(error);
    const retryableConflict = isRetryableConflict(error);
    if (authFailure && contextCurrent(context)) await secureReset(true);
    else if (generationConflict && contextCurrent(context) &&
      (session !== undefined || context.cache?.snapshot !== undefined || context.metadata?.entries !== undefined)) {
      await secureReset(false, true);
    }
    const unknown = error instanceof VaultError && error.code === 'uncertain_state';
    const retry = pending.result?.state === 'unknown';
    const unreachable = isZoneUnreachable(error) && !isAuthorizationFailure(error);
    pending.result = unknown || retry
      ? { state: 'unknown', retry: mode, message: '暂无法确认写入结果。可以重试同一操作或在网页 App 核对。' }
      : { state: 'failed', message: unreachable ? '尚未保存。需要联网后才能保存或更新'
        : `尚未保存。${error instanceof Error ? error.message : '请重试'}` };
    // Before the retry prompt refreshes, align the snapshot with the server state that rejected the write.
    const resetClearedCaches = revision !== expected &&
      (!context.cache || context.cache.snapshot === undefined) &&
      (!context.metadata || context.metadata.entries === undefined);
    if (contextCurrent(context) && !resetClearedCaches && !retryableConflict) {
      if (pending.result.state !== 'unknown') {
        await context.metadata?.revalidate({ force: true }).catch(() => undefined);
        if (error instanceof VaultError && error.code === 'conflict' && !generationConflict) {
          await invalidateContextCache(context).catch(() => {
            pending.result = { ...pending.result!, message: `${pending.result!.message}；本地缓存清理失败，请重新解锁` };
          });
        }
      } else {
        await invalidateContextCache(context).catch(() => {
          pending.result = { ...pending.result!, message: `${pending.result!.message}；本地缓存清理失败，请重新解锁` };
        });
      }
    }
  }
  checkPending(hint, expected);
  if (pending.result.state === 'saved' || pending.result.state === 'unknown' && !pending.result.retry) {
    pending.credentials.password = '';
    pending.sealed = undefined;
  }
  return pending.result;
}

async function handle(command: VaultCommand, panelId?: string): Promise<unknown> {
  switch (command.type) {
    case 'bind': {
      const next = new ZoneAccess(command.appOrigin);
      const account = await next.account();
      const storage = next.storage(account.userId);
      const pointer = await storage.readPointer();
      if (pointer) {
        const { keyring } = await readKeyring(storage);
        account.publicKey = keyring.value.public_key;
      }
      return account;
    }
    case 'state': {
      const expiry = sessionExpiry(panelId);
      const cacheBacked = expiry > 0 && sessionSource === 'cache';
      const pending = command.tabId === undefined ? undefined : pendingByTab.get(command.tabId);
      if (!pending || pending.expiresAt <= Date.now()) return { expiresAt: expiry, cacheBacked };
      const credentials = pending.credentials;
      const duplicate = !pending.result && canRead() &&
        (await classify(pending).catch(() => undefined))?.action === 'none' &&
        canRead() && pending.credentials === credentials;
      const pendingTab = !duplicate && pendingByTab.get(pending.target.tabId) === pending &&
        pending.expiresAt > Date.now() && pending.result?.state !== 'saved'
        ? { tabId: pending.target.tabId, origin: pending.target.origin } : undefined;
      return { expiresAt: expiry, pendingTab, cacheBacked };
    }
    case 'prepare-app-launch': {
      if (!binding || !access) throw new Error('请先连接密匣');
      const context = captureContext();
      try {
        return await access.prepareAppLaunch(binding);
      } catch (error) {
        if (contextCurrent(context) && (error instanceof ZoneAuthorizationError || isAuthorizationFailure(error))) {
          await secureReset(true);
        }
        throw error;
      }
    }
    case 'check-connection': {
      const expiry = sessionExpiry(panelId);
      return { expiresAt: expiry, cacheBacked: expiry > 0 && sessionSource === 'cache' };
    }
    case 'lock': reset(); return null;
    case 'unlock': {
      if (![5, 15, 30, 60].includes(command.duration)) throw new Error('请选择有效的解锁时长');
      const context = captureContext();
      const expected = context.revision;
      const cache = context.cache;
      let next: VaultSession | undefined;
      let source: SessionSource = 'remote';
      let active: StoredPointer | undefined;
      let localHit = false;
      let unlockFailed: unknown;
      if (cache) {
        await cache.ready();
        checkRevision(expected);
        const snapshot = cache.snapshot;
        if (snapshot) {
          const pointer: StoredPointer = {
            value: snapshot.pointer.value, version: snapshot.pointer.head.version,
            etag: snapshot.pointer.head.etag, objId: snapshot.pointer.head.objId,
          };
          const keyring = {
            value: snapshot.keyring.value, version: snapshot.keyring.head.version, etag: snapshot.keyring.head.etag,
          };
          try {
            next = await VaultSession.unlock(cache.storage(), pointer, keyring, command.password);
            if (!contextCurrent(context)) {
              next.lock();
              throw new Error('操作已失效，请重新开始');
            }
            source = 'cache';
            active = pointer;
            localHit = true;
          } catch (error) {
            if (error instanceof VaultError && error.code === 'unlock_failed') unlockFailed = error;
            else if (error instanceof VaultError && (error.code === 'invalid_envelope' || error.code === 'storage_unavailable')) {
              if (contextCurrent(context)) await cache.invalidate();
            } else throw error;
          }
        }
      }
      if (!next) {
        try {
          const storage = await authorizedStorage();
          const { pointer, keyring } = await readKeyring(storage);
          checkRevision(expected);
          const cacheNow = context.cache;
          let snapshot = null;
          if (cacheNow) {
            try {
              snapshot = await cacheNow.refreshOnline(storage);
            } catch (error) {
              if (isAuthorizationFailure(error) || error instanceof ZoneAuthorizationError) {
                if (contextCurrent(context)) await secureReset(true);
                throw error;
              }
              if (error instanceof VaultError && error.code === 'conflict' && contextCurrent(context)) {
                await cacheNow.invalidate();
              }
            }
            checkRevision(expected);
          }
          if (snapshot && cacheNow) {
            const pointerNow: StoredPointer = {
              value: snapshot.pointer.value, version: snapshot.pointer.head.version,
              etag: snapshot.pointer.head.etag, objId: snapshot.pointer.head.objId,
            };
            const keyringNow = {
              value: snapshot.keyring.value, version: snapshot.keyring.head.version, etag: snapshot.keyring.head.etag,
            };
            next = await VaultSession.unlock(cacheNow.storage(), pointerNow, keyringNow, command.password);
            if (!contextCurrent(context)) {
              next.lock();
              throw new Error('操作已失效，请重新开始');
            }
            source = 'cache';
            active = pointerNow;
          } else {
            next = await VaultSession.unlock(storage, pointer, keyring, command.password);
            source = 'remote';
            let activePointer: StoredPointer;
            try {
              await authorizedStorage();
              checkRevision(expected);
              activePointer = await storage.requireActivePointer(next.currentGeneration);
              checkRevision(expected);
            } catch (error) {
              next.lock();
              throw error;
            }
            active = activePointer;
          }
        } catch (error) {
          if (unlockFailed && isZoneUnreachable(error) && !isAuthorizationFailure(error)) throw unlockFailed;
          throw error;
        }
      }
      checkRevision(expected);
      if (!contextCurrent(context)) throw new Error('操作已失效，请重新开始');
      if (!next || !active) throw new Error('操作已失效，请重新开始');
      session?.lock();
      session = next;
      sessionSource = source;
      expiresAt = Date.now() + command.duration * 60_000;
      scheduleLock();
      if (!localHit) metadataCache?.observePointer(active);
      return { expiresAt };
    }
    case 'items': {
      if (!canRead(panelId)) return { locked: true, items: [] } satisfies PopupItems;
      const current = await unlockedSession(panelId);
      const summaries = await current.loadList({ cleanup: false });
      await verifyCurrentSession(current);
      if (!canRead(panelId)) throw new Error('保险箱已锁定');
      return { locked: false, items: summaries.filter((item) => item.type === 'password' && !item.deleted) } satisfies PopupItems;
    }
    case 'detail': {
      const current = await unlockedSession(panelId);
      const { summary, secret, recordVersion } = await current.readCurrentItem(command.itemId);
      if (summary.deleted || secret.type !== 'password') throw new Error('条目已变化，请重新选择');
      await verifyCurrentSession(current);
      if (!canRead(panelId)) throw new Error('保险箱已锁定');
      return { summary, secret, recordVersion } satisfies PasswordDetail;
    }
    case 'prepare-accounts':
      if (!sameSiteEpoch(command.epoch, siteEpoch(policy, command.origin))) return [];
      return [...new Set((await siteAccounts(command.origin)).map(({ account }) => account.toLowerCase()).filter(Boolean))];
    case 'toolbar-accounts':
      return canRead(panelId) && sameSiteEpoch(command.epoch, siteEpoch(policy, command.origin))
        ? (await suggestionAccounts(await siteAccounts(command.origin), command.epoch)).map(({ id }) => id) : [];
    case 'auto-fill-accounts':
      return sameSiteEpoch(command.epoch, siteEpoch(policy, command.origin))
        ? suggestionAccounts(await siteAccounts(command.origin, true), command.epoch) : [];
    case 'hint-create': {
      const { target, epoch, focusId } = command;
      if (!sameSiteEpoch(epoch, siteEpoch(policy, target.origin))) return null;
      return hintFor(target, epoch, undefined, focusId, undefined, command.generate);
    }
    case 'hint-generate': {
      const hint = getHint(command.hintId);
      const { length } = command;
      if (!hint.generate || hint.pending || !Number.isInteger(length) || length < MINIMUM_GENERATED_PASSWORD_LENGTH || length > 128) {
        throw new Error('当前字段无法生成密码');
      }
      const account = command.account.trim();
      const password = generatePassword(length);
      const credentials = { account, password };
      if (!validLoginCredentials(credentials)) throw new Error('当前字段无法生成密码');
      const expected = revision;
      const prepared = await prepareNew(await authorizedStorage(), { target: hint.target, credentials });
      checkRevision(expected);
      getHint(command.hintId);
      const id = newUuid();
      const expiresAt = Date.now() + 15 * 60_000;
      generatedDrafts.set(id, { id, target: hint.target, epoch: hint.epoch, account, password, prepared, expiresAt });
      setTimeout(() => generatedDrafts.delete(id), expiresAt - Date.now());
      return { id, password };
    }
    case 'submission-stage': {
      const { target, epoch, submission, stepAccount } = command;
      const { id, submittedAt, input, currentPassword, onlyForFallback } = submission;
      const credentials = stepAccount === undefined ? submission.credentials : { ...submission.credentials, account: stepAccount };
      const expires = submittedAt + (input ? INPUT_TTL : HINT_TTL);
      const filledItemId = typeof submission.filledItemId === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(submission.filledItemId)
        ? submission.filledItemId : undefined;
      const currentAttempt = () => staging.has(command) && sameSiteEpoch(epoch, siteEpoch(policy, target.origin)) &&
        Date.now() < expires && (pendingByTab.get(target.tabId)?.createdAt ?? 0) <= submittedAt;
      if (!Number.isFinite(submittedAt) || !validLoginCredentials(credentials, currentPassword) || !currentAttempt()) return false;
      if (input) {
        await currentSiteMetadata();
        if (!currentAttempt()) return false;
      }
      clearPending(target.tabId);
      const pending: Pending = { id, credentials, currentPassword, filledItemId, onlyForFallback, target, epoch,
        accountBeforeStep: submission.usernameStep ? submission.credentials.account : undefined,
        generatedId: submission.generatedId, createdAt: submittedAt, expiresAt: expires };
      pendingByTab.set(target.tabId, pending);
      expirePending(pending);
      return true;
    }
    case 'submission-progress': {
      const { target, epoch, submissionId } = command;
      const pending = pendingByTab.get(target.tabId);
      const now = Date.now();
      if (!pending || pending.id !== submissionId || pending.expiresAt <= now || pending.result ||
          pending.target.documentId !== target.documentId || pending.target.formId !== target.formId ||
          !sameSiteEpoch(epoch, pending.epoch) || !sameSiteEpoch(epoch, siteEpoch(policy, target.origin))) return null;
      // Only the background can report an associated navigation or a verified result.
      // Multiple redirects must not keep plaintext alive indefinitely.
      pending.expiresAt = Math.min(pending.createdAt + 5 * 60_000, Math.max(pending.expiresAt, now + HINT_TTL));
      return pending.expiresAt;
    }
    case 'submission-username': {
      const { target, epoch, submissionId, stepAccount } = command;
      const pending = pendingByTab.get(target.tabId);
      if (!pending || pending.id !== submissionId || pending.result || pending.succeeded ||
          pending.accountBeforeStep === undefined || pending.expiresAt <= Date.now() ||
          pending.target.documentId !== target.documentId || pending.target.formId !== target.formId ||
          !sameSiteEpoch(epoch, pending.epoch) || !sameSiteEpoch(epoch, siteEpoch(policy, target.origin))) return false;
      const account = stepAccount ?? pending.accountBeforeStep;
      if (account.length > 4096) return false;
      if (pending.credentials.account !== account) {
        pending.credentials = { ...pending.credentials, account };
        for (const [id, hint] of hints) {
          if (hint.pending === pending) hints.delete(id);
        }
      }
      return true;
    }
    case 'hint-pending': {
      const pending = pendingByTab.get(command.target.tabId);
      if (!pending || pending.expiresAt <= Date.now() || pending.result?.state === 'saved') return null;
      if (pending.target.origin !== command.target.origin ||
          !sameSiteEpoch(command.epoch, pending.epoch) || !sameSiteEpoch(command.epoch, siteEpoch(policy, command.target.origin))) return null;
      const sameDocument = pending.target.documentId === command.target.documentId;
      if ((command.submissionId !== undefined && command.submissionId !== pending.id) ||
          (command.manual && !sameDocument && !command.submissionId)) return null;
      if (!sameDocument && command.outcome === 'login-form') {
        clearTab(command.target.tabId);
        return null;
      }
      if (!command.manual) {
        if (pending.onlyForFallback || command.outcome !== 'authenticated') return null;
        if (command.submissionId !== undefined) {
          if (pending.id !== command.submissionId || !sameDocument) return null;
          pending.succeeded = true;
        } else if (sameDocument && !pending.succeeded) return null;
        else pending.succeeded = true;
      }
      if (!pending.result && (await classify(pending)).action === 'none') {
        if (pendingByTab.get(command.target.tabId) === pending) clearTab(command.target.tabId);
        return null;
      }
      if (pendingByTab.get(command.target.tabId) !== pending || Date.now() >= pending.expiresAt) return null;
      return hintFor({ ...command.target, formId: '' }, command.epoch, pending);
    }
    case 'submission-matches-saved':
    case 'submission-confirm': {
      const { target, epoch, submissionId } = command;
      const pending = pendingByTab.get(target.tabId);
      if (!pending || pending.id !== submissionId || pending.expiresAt <= Date.now() ||
          pending.target.documentId !== target.documentId || pending.target.origin !== target.origin || pending.target.formId !== target.formId ||
          !sameSiteEpoch(epoch, pending.epoch) || !sameSiteEpoch(epoch, siteEpoch(policy, target.origin))) {
        return command.type === 'submission-matches-saved' ? false : { kind: 'unavailable' };
      }
      if (command.type === 'submission-matches-saved') {
        if (pending.onlyForFallback || pending.result || pending.promptEdited) return false;
        const { action } = await classify(pending);
        return pendingByTab.get(target.tabId) === pending && Date.now() < pending.expiresAt && action === 'none';
      }
      const { saveOffer } = command;
      if (pending.onlyForFallback && !command.manual) return { kind: 'unavailable' };
      if (pending.result?.state === 'saved') return { kind: 'duplicate' };
      const manualHint = command.activeManualHintId && hints.get(command.activeManualHintId);
      if (!command.manual && ((manualHint && manualHint.pending === pending && !manualHint.browser && manualHint.expiresAt > Date.now()) ||
          (saveOffer && (pending.result || pending.promptEdited)))) return { kind: 'manual-pending' };
      const { action, matchedId } = await classify(pending);
      if (pendingByTab.get(target.tabId) !== pending || Date.now() >= pending.expiresAt) return { kind: 'unavailable' };
      if (action === 'none') {
        if (pendingByTab.get(target.tabId) === pending) clearTab(target.tabId);
        return { kind: 'duplicate', itemId: matchedId };
      }
      if (command.saveOffer) return { kind: 'hint', id: hintFor(target, epoch, pending, undefined, true, undefined, true) };
      pending.succeeded = true;
      const id = hintFor(target, epoch, pending, undefined, true);
      const generated = generatedFor(pending);
      if (action === 'new' && generated && command.allowAutomatic && !command.manual && !pending.promptEdited && !pending.result) {
        const result = await save(getHint(id), 'new', undefined, { generated });
        if (result.state === 'saved') {
          generatedDrafts.delete(generated.id);
          return { kind: 'generated' };
        }
      }
      return { kind: 'hint', id };
    }
    case 'hint-view': return hintView(getHint(command.hintId));
    case 'hint-edit': {
      const hint = getHint(command.hintId);
      const pending = hint.pending;
      if (!pending || (pending.result && pending.result.state !== 'failed')) throw new Error('当前提示无法修改');
      const { account, password } = command.edit;
      if ((account !== undefined && (typeof account !== 'string' || account.length > 4096)) ||
          (password !== undefined && (typeof password !== 'string' || !password || password.length > 16_384))) {
        throw new Error('请填写有效的账号和密码');
      }
      if (password !== undefined) await verifyCurrentSession(await unlockedSession());
      checkPending(hint, revision);
      if (account !== undefined) {
        pending.accountBeforeStep = undefined;
        pending.usernameEdited = true;
      }
      if ((account !== undefined && account.trim() !== pending.credentials.account) ||
          (password !== undefined && password !== pending.credentials.password)) pending.promptEdited = true;
      pending.credentials = { account: account?.trim() ?? pending.credentials.account,
        password: password ?? pending.credentials.password };
      pending.result = undefined;
      pending.mode = undefined;
      pending.sealed = undefined;
      hint.versions = undefined;
      return hintView(hint);
    }
    case 'hint-target': {
      const { target, epoch, pending, selectedAccount, browser } = getHint(command.hintId);
      return { target, epoch, save: !!pending, submissionId: pending?.id, selectedItemId: selectedAccount?.id, browser };
    }
    case 'hint-dismiss': {
      const hint = getHint(command.hintId);
      if (hint.pending) clearTab(hint.target.tabId);
      else hints.delete(command.hintId);
      return null;
    }
    case 'hint-save': return save(getHint(command.hintId), command.mode, command.itemId);
    case 'fill': {
      const hint = command.hintId ? getHint(command.hintId) : undefined;
      const choice = command.resume ? hint?.selectedAccount : hint?.accounts?.find(({ id }) => id === command.itemId);
      if (hint || command.resume) {
        if (!hint || !choice || choice.id !== command.itemId || hint.target.tabId !== command.target.tabId ||
            hint.target.documentId !== command.target.documentId || hint.target.origin !== command.target.origin ||
            hint.target.formId !== command.target.formId) throw new Error('账号提示已变化，请重新选择');
        if (!session || session.isLocked || !canRead()) {
          if (command.resume) throw new Error('保险箱已锁定，请重新选择账号');
          hint.selectedAccount = choice;
          return { kind: 'locked' } satisfies FillDecision;
        }
      }
      const current = await unlockedSession();
      const { summary, secret } = await current.readCurrentItem(command.itemId,
        choice?.recordVersion ?? command.manual?.recordVersion ?? command.recordVersion);
      if (summary.deleted || secret.type !== 'password' || (choice && summary.account !== choice.account)) {
        throw new Error('条目已变化，请重新选择');
      }
      const source = originOf(secret.url);
      const related = source && choice?.sourceOrigin === source && siteEpoch(policy, source) &&
        passwordOriginMatch(command.target.origin, source) === 'psl';
      const manual = source && command.manual?.sourceOrigin === source;
      if (source !== command.target.origin && !related && !manual) throw new Error('条目网址与当前站点不匹配');
      await verifyCurrentSession(current);
      if (!canRead()) throw new Error('保险箱已锁定，请重新操作');
      if (command.hintId) getHint(command.hintId);
      const credentials = { account: summary.account, password: secret.password };
      if (command.manual) {
        if (!manual) throw new Error('条目网址已变化，请重新确认');
        if (command.manual.field === 'account') credentials.password = '';
        else credentials.account = '';
      }
      return { kind: 'ready', credentials, expiresAt } satisfies FillDecision;
    }
  }
}

function invalidate(command: VaultCommand): boolean {
  switch (command.type) {
    case 'policy-sync': return true;
    case 'lock':
      reset();
      return true;
    case 'generation-cancel':
      generatedDrafts.delete(command.generatedId);
      return true;
    case 'pending-dismiss':
      for (const stage of staging) {
        if (stage.target.tabId === command.tabId && (!command.submissionId || stage.submission.id === command.submissionId)) {
          staging.delete(stage);
        }
      }
      if (!command.submissionId) clearTab(command.tabId);
      else if (pendingByTab.get(command.tabId)?.id === command.submissionId) clearPending(command.tabId);
      return true;
    case 'site-failed': {
      for (const stage of staging) {
        if (stage.target.tabId === command.target.tabId && stage.target.documentId === command.target.documentId &&
            stage.target.formId === command.target.formId && stage.submission.id === command.submissionId) staging.delete(stage);
      }
      const pending = pendingByTab.get(command.target.tabId);
      const current = pending?.target;
      if (pending?.id === command.submissionId && current?.documentId === command.target.documentId &&
          current.formId === command.target.formId) clearPending(current.tabId);
      return true;
    }
    case 'site-close': {
      const hint = hints.get(command.hintId);
      if (hint && !hint.pending && hint.target.tabId === command.target.tabId &&
          hint.target.documentId === command.target.documentId) hints.delete(command.hintId);
      return true;
    }
    default: return false;
  }
}

let queue = Promise.resolve();
self.addEventListener('message', (event: MessageEvent<{ id: number; request: VaultRequest } | PanelLifecycle |
  { permit: number; allowed: boolean } | { accountUseRequest: number; uses: Record<string, unknown> }>) => {
  if ('panel' in event.data) {
    expireSession();
    return;
  }
  if ('accountUseRequest' in event.data) {
    accountUseRequests.get(event.data.accountUseRequest)?.(event.data.uses);
    accountUseRequests.delete(event.data.accountUseRequest);
    return;
  }
  if ('permit' in event.data) {
    permits.get(event.data.permit)?.(event.data.allowed);
    permits.delete(event.data.permit);
    return;
  }
  const { id, request } = event.data;
  try {
    applyPolicy(request.policy);
  } catch (error) {
    self.postMessage({ id, result: { error: error instanceof Error ? error.message : '密匣授权状态已变化' } });
    return;
  }
  expireSession();
  if (invalidate(request.command)) {
    self.postMessage({ id, result: { value: null } });
    return;
  }
  const expected = revision;
  const commandContext = captureContext();
  // A dismissal can arrive while the stage is queued or while its metadata read is pending.
  if (request.command.type === 'submission-stage') staging.add(request.command);
  async function execute() {
    let result: Result<unknown>;
    try {
      checkRevision(expected);
      result = { value: await handle(request.command, request.panelId) };
      checkRevision(expected);
    } catch (error) {
      if (contextCurrent(commandContext) && (error instanceof ZoneAuthorizationError || isAuthorizationFailure(error))) {
        await secureReset(true).catch(() => undefined);
      }
      result = { error: error instanceof Error ? error.message : '保险箱操作失败' };
    } finally {
      if (request.command.type === 'submission-stage') staging.delete(request.command);
    }
    self.postMessage({ id, result });
  }
  if (request.command.type === 'state' || request.command.type === 'check-connection') void execute();
  else queue = queue.then(execute);
});

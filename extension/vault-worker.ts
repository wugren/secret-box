import { newUuid, sealRecord, verifyPublicKeyFingerprint } from '../shared/vault/crypto';
import { VaultError } from '../shared/vault/errors';
import { buildSecret, buildSummary } from '../shared/vault/items';
import { VaultSession } from '../shared/vault/session';
import { itemIdFromBinding } from '../shared/vault/storage';
import type { VaultStorage, WriteConditions } from '../shared/vault/storage';
import type { ItemContainer, PasswordInput } from '../shared/vault/types';
import { originOf, passwordOriginMatch } from './credential-origin';
import type {
  AccountChoice, AutomaticFillChoice, Binding, Credentials, FillDecision, HintView, PasswordDetail, PopupItems, RankedAccountChoice, Result, SaveMode, SaveResult, SiteEpoch, Target,
  VaultCommand, VaultPolicy, VaultRequest, VaultSessionReset,
} from './protocol';
import { accountSuggestionText, accountUseKey, HINT_TTL, INPUT_TTL, MINIMUM_GENERATED_PASSWORD_LENGTH,
  sameBinding, sameSiteEpoch, siteEpoch, validLoginCredentials } from './protocol';
import { updateTarget } from './update-target';
import { ZoneAccess, ZoneAuthorizationError } from './zone';

type PreparedWrite = { record: ItemContainer; conditions: WriteConditions };
type HintAccount = AutomaticFillChoice;
type GeneratedDraft = { id: string; target: Target; epoch: SiteEpoch; account: string; password: string;
  expiresAt: number; prepared: PreparedWrite };
type AutomaticSave = { weakMatch: HintAccount } | { generated: GeneratedDraft };

interface Pending {
  id: string;
  target: Target;
  credentials: Credentials;
  currentPassword?: string;
  newPasswordOnly?: boolean;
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
type AccountMetadata = {
  pointer: Awaited<ReturnType<VaultStorage['readPointer']>>;
  items: Awaited<ReturnType<VaultStorage['listPasswordMetadata']>>;
};
let accountMetadata: { expiresAt: number; value: Promise<AccountMetadata> } | undefined;

function reset(connectionInvalid = false) {
  const revokedExpiry = expiresAt;
  revision++;
  clearTimeout(lockTimer);
  session?.lock();
  session = undefined;
  access = binding ? new ZoneAccess(binding.appOrigin) : undefined;
  expiresAt = 0;
  hints.clear();
  staging.clear();
  generatedDrafts.clear();
  accountMetadata = undefined;
  for (const id of pendingByTab.keys()) clearTab(id);
  for (const respond of permits.values()) respond(false);
  permits.clear();
  for (const respond of accountUseRequests.values()) respond({});
  accountUseRequests.clear();
  if (binding && (revokedExpiry || connectionInvalid)) {
    self.postMessage({
      channel: 'vault-session-reset', bindingId: binding.bindingId, connectionInvalid,
    } satisfies VaultSessionReset);
  }
}

function setBinding(next: Binding | null) {
  if (sameBinding(binding, next)) return;
  reset();
  binding = next;
  access = next ? new ZoneAccess(next.appOrigin) : undefined;
}

function applyPolicy(next: VaultPolicy) {
  if (next.revision < policy.revision) throw new Error('密匣授权状态已变化');
  if (next.revision === policy.revision) return;
  accountMetadata = undefined;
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
  if (expiresAt && Date.now() >= expiresAt) reset();
  if (revision !== expected) throw new Error('操作已失效，请重新开始');
}

async function authorizedStorage(): Promise<VaultStorage> {
  const current = binding;
  const currentAccess = access;
  const expected = revision;
  if (!current || !currentAccess) throw new Error('请先连接 BuckyOS 保险箱');
  let account: Binding;
  try {
    account = await currentAccess.account();
  } catch (error) {
    if (expected === revision && error instanceof ZoneAuthorizationError) reset(true);
    throw error;
  }
  checkRevision(expected);
  if (account.userId !== current.userId) {
    reset(true);
    throw new Error('BuckyOS 账号已切换，请重新绑定');
  }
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

async function unlockedSession(): Promise<VaultSession> {
  if (expiresAt && Date.now() >= expiresAt) reset();
  const current = session;
  if (!current || current.isLocked) throw new Error('请先解锁保险箱');
  await verifyCurrentSession(current);
  return current;
}

async function verifyCurrentSession(current: VaultSession) {
  const expected = revision;
  const storage = await authorizedStorage();
  if (current !== session || current.isLocked) throw new Error('请先解锁保险箱');
  try {
    await storage.requireActivePointer(current.currentGeneration);
  } catch (error) {
    if (error instanceof VaultError && error.code === 'conflict') reset();
    throw error;
  }
  checkRevision(expected);
  if (current !== session || current.isLocked) throw new Error('保险箱已锁定');
}

function passwordItems(current: VaultSession) {
  return current.summaries.filter((item) => item.type === 'password' && !item.deleted);
}

async function readDetail(current: VaultSession, id: string): Promise<Omit<PasswordDetail, 'recordVersion'>> {
  const summary = passwordItems(current).find((item) => item.id === id);
  if (!summary) throw new Error('条目已变化，请重新选择');
  const secret = await current.openSecret(id, { cache: false });
  if (secret.type !== 'password') throw new Error('所选条目不是密码');
  return { summary, secret };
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

async function matches(current: VaultSession, pending: Pending) {
  await current.loadList({ cleanup: false });
  const account = pending.credentials.account.trim();
  const previousPassword = pending.newPasswordOnly ? undefined : pending.currentPassword ?? pending.credentials.password;
  const entries: (HintAccount & { passwordMatches: boolean; previousPasswordMatches: boolean })[] = [];
  for (const summary of passwordItems(current)) {
    if (account && account !== summary.account) continue;
    const recordVersion = current.recordVersion(summary.id);
    if (!recordVersion) continue;
    const { secret } = await readDetail(current, summary.id);
    const source = originOf(secret.url);
    const originMatch = passwordOriginMatch(pending.target.origin, source);
    if (!source || !originMatch || (originMatch === 'psl' && !siteEpoch(policy, source))) continue;
    const { id, name, account: username, tag } = summary;
    entries.push({ id, name, account: username, tag, recordVersion, updatedAt: summary.updated_at,
      sourceOrigin: originMatch === 'psl' ? source : undefined, passwordMatches: secret.password === pending.credentials.password,
      previousPasswordMatches: secret.password === previousPassword });
  }
  const ordered = await prioritizeAccounts(entries, pending.epoch);
  return updateTarget(ordered, bestPerUsername(ordered), account, !!pending.usernameEdited, !!pending.currentPassword);
}

async function needsUnlockForSave(storage: VaultStorage, pending: Pending) {
  if (!pending.credentials.account.trim()) return true;
  const pointer = await storage.readPointer();
  if (!pointer) return true;
  const bindings = await storage.listItemBindings(pointer.value.generation);
  for (const item of bindings) {
    const stored = await storage.readContainer(pointer.value.generation, itemIdFromBinding(item), item.version).catch((error: unknown) => {
      if (error instanceof VaultError && ['not_found', 'invalid_envelope'].includes(error.code)) return undefined;
      throw error;
    });
    if (!stored) return true;
    const { value } = stored;
    if (value.container_version !== 2) return true;
    const { metadata } = value;
    if (!metadata.deleted && metadata.account === pending.credentials.account.trim() &&
        passwordOriginMatch(pending.target.origin, originOf(metadata.url))) return true;
  }
  const current = await storage.readPointer();
  return current?.version !== pointer.version || current.objId !== pointer.objId;
}

async function classify(pending: Pending): Promise<{ action: 'new' | 'update' | 'unlock' | 'unavailable' | 'none';
  updates: HintAccount[]; matchedId?: string; weakMatch?: HintAccount; preferredUpdateId?: string }> {
  if (!session || session.isLocked || Date.now() >= expiresAt) {
    const needsUnlock = await needsUnlockForSave(await authorizedStorage(), pending);
    return { action: needsUnlock ? 'unlock' : 'new', updates: [] };
  }
  const current = await unlockedSession();
  const { matchedId, choices, weakMatch, preferredUpdateId } = await matches(current, pending);
  await verifyCurrentSession(current);
  if (!matchedId && current.loadIssues.length) return { action: 'unavailable', updates: [] };
  return { action: matchedId ? 'none' : choices.length ? 'update' : 'new', updates: choices, matchedId, weakMatch, preferredUpdateId };
}

function accountChoice({ id, name, account, tag, sourceOrigin }: HintAccount): AccountChoice {
  return { id, name, account, tag, sourceOrigin };
}

function rankedAccountChoice(account: HintAccount): RankedAccountChoice {
  return { ...accountChoice(account), updatedAt: account.updatedAt };
}

function siteAccountMetadata() {
  if (accountMetadata && accountMetadata.expiresAt > Date.now()) return accountMetadata.value;
  const lookup = {
    expiresAt: Infinity,
    value: authorizedStorage().then(async (storage) => ({
      pointer: await storage.readPointer(),
      items: await storage.listPasswordMetadata(),
    })),
  };
  accountMetadata = lookup;
  void lookup.value.then(() => {
    lookup.expiresAt = Date.now() + 5_000;
    setTimeout(() => {
      if (accountMetadata === lookup) accountMetadata = undefined;
    }, 5_000);
  }, () => {
    if (accountMetadata === lookup) accountMetadata = undefined;
  });
  return lookup.value;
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
  const unlocked = session && !session.isLocked && Date.now() < expiresAt;
  if (automatic && !unlocked) return [];
  function choiceFor(summary: AccountChoice & { updated_at: string }, recordVersion: string, url: string): HintAccount | null {
    const source = originOf(url);
    if (!source) return null;
    const match = passwordOriginMatch(origin, source);
    if (!match || (match === 'psl' && (automatic || !siteEpoch(policy, source)))) return null;
    return { ...accountChoice({ ...summary, recordVersion }), recordVersion, updatedAt: summary.updated_at,
      sourceOrigin: match === 'psl' ? source : undefined };
  }
  let { pointer, items } = await siteAccountMetadata();
  const currentPointer = await (await authorizedStorage()).readPointer();
  if (pointer?.objId !== currentPointer?.objId || pointer?.version !== currentPointer?.version) {
    accountMetadata = undefined;
    ({ pointer, items } = await siteAccountMetadata());
    if (pointer?.objId !== currentPointer?.objId || pointer?.version !== currentPointer?.version) {
      throw new VaultError('conflict', '保险箱状态已变化，请重新打开账号建议');
    }
  }
  const accounts = items.flatMap(({ metadata, recordVersion }) => {
    const choice = choiceFor(metadata, recordVersion, metadata.url);
    return choice ? [choice] : [];
  });
  if (unlocked) {
    const current = await unlockedSession();
    await current.loadList({ cleanup: false });
    if (automatic && current.loadIssues.length) return [];
    const listed = new Set(items.map(({ metadata }) => metadata.id));
    for (const summary of passwordItems(current)) {
      if (listed.has(summary.id)) continue;
      const recordVersion = current.recordVersion(summary.id);
      const { secret } = await readDetail(current, summary.id);
      const choice = recordVersion && choiceFor(summary, recordVersion, secret.url);
      if (choice) accounts.push(choice);
    }
    await verifyCurrentSession(current);
    return accounts;
  }
  await authorizedStorage();
  return accounts;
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
    canEditPassword: !!session && !session.isLocked && Date.now() < expiresAt,
    account: pending.credentials.account, origin: target.origin, result: pending.result, saveOffer: hint.saveOfferId ? true : undefined };
}

function clearPending(id: number) {
  const pending = pendingByTab.get(id);
  if (pending) {
    pending.credentials.password = '';
    pending.credentials.account = '';
    pending.currentPassword = undefined;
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

async function prepareNew(storage: VaultStorage, pending: Pick<Pending, 'target' | 'credentials'>,
  account = pending.credentials.account): Promise<PreparedWrite> {
  const { keyring } = await readKeyring(storage);
  const input: PasswordInput = {
    type: 'password', name: new URL(pending.target.origin).hostname, account,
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
  beforeCommit: () => Promise<void>, mode: SaveMode): Promise<SaveResult> {
  const { record, conditions } = prepared;
  const saved: SaveResult = { state: 'saved', message: mode === 'new' ? '已加密保存' : '密码已更新' };
  async function confirmed() {
    const existing = await storage.readContainer(record.generation_id, record.item_id).catch(() => null);
    return existing?.value.record_version_id === record.record_version_id;
  }
  if (pending.result?.state === 'unknown' && await confirmed()) return saved;
  try {
    await storage.writeActiveContainer(record.generation_id, record, conditions, false, beforeCommit);
    return saved;
  } catch (error) {
    if (error instanceof VaultError && error.code === 'conflict') {
      if (await confirmed()) return saved;
      if (pending.result?.state === 'unknown') {
        return { state: 'unknown', message: '代际或条目已变化。无法确认原写入，请在网页 App 核对。' };
      }
      if (mode === 'update') pending.sealed = undefined;
    }
    throw error;
  }
}

async function prepareUpdate(pending: Pending, choice: HintAccount): Promise<PreparedWrite> {
  const current = await unlockedSession();
  const { summary, secret } = await current.readCurrentItem(choice.id, choice.recordVersion);
  if (summary.deleted || secret.type !== 'password' || summary.account !== choice.account) throw new Error('条目已修改，请重新确认');
  const source = originOf(secret.url);
  if (source !== pending.target.origin &&
      !(source && choice.sourceOrigin === source && siteEpoch(policy, source) && secret.password === pending.currentPassword &&
        passwordOriginMatch(pending.target.origin, source) === 'psl')) throw new Error('条目已修改，请重新确认');
  if (secret.password === pending.credentials.password) throw new Error('凭据已保存，无需再次写入');
  return current.prepareUpdate(summary.id, {
    type: 'password', name: summary.name, tag: summary.tag, account: pending.credentials.account || choice.account,
    password: pending.credentials.password, url: secret.url, note: secret.note,
  }, choice.recordVersion);
}

async function save(hint: Hint, mode: SaveMode, itemId?: string, automatic?: AutomaticSave): Promise<SaveResult> {
  const pending = hint.pending;
  if (!pending) throw new Error('没有可保存的登录信息');
  const weakMatch = automatic && 'weakMatch' in automatic ? automatic.weakMatch : undefined;
  const generated = automatic && 'generated' in automatic ? automatic.generated : undefined;
  if (pending.result?.state === 'saved') return pending.result;
  if (pending.result?.state === 'unknown' && pending.mode !== mode) {
    throw new Error('请先核对上次提交结果');
  }
  if (pending.result?.state === 'unknown' && !pending.result.retry) return pending.result;
  const expected = revision;
  const beforeCommit = async () => {
    // The storage method has captured its conditional pointer by this point.
    const current = await classify(pending);
    if (current.action !== mode || (mode === 'update' && !current.updates.some((choice) =>
      choice.id === pending.sealed?.record.item_id)) || (weakMatch &&
      (current.weakMatch?.id !== weakMatch.id || current.weakMatch.recordVersion !== weakMatch.recordVersion))) {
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
    let prepared = pending.sealed;
    if (!prepared) {
      const { action, updates } = await classify(pending);
      if (action === 'unlock') throw new Error('请先解锁保险箱');
      if (action === 'unavailable') throw new Error('部分保险箱条目暂时无法读取，请重试');
      if (action === 'none') throw new Error('凭据已保存，无需再次写入');
      if (mode === 'new') {
        if (action !== 'new') throw new Error('账号已存在，请重新确认');
        prepared = generated && generated.account === pending.credentials.account
          ? generated.prepared : await prepareNew(storage, pending, weakMatch?.account);
      } else {
        const choice = updates.find(({ id }) => id === itemId);
        if (!choice || hint.versions?.get(choice.id) !== choice.recordVersion) throw new Error('条目已修改，请重新确认');
        prepared = await prepareUpdate(pending, choice);
      }
    }
    checkPending(hint, expected);
    pending.sealed = prepared;
    pending.result = await writePrepared(storage, prepared, pending, beforeCommit, mode);
    accountMetadata = undefined;
  } catch (error) {
    const unknown = error instanceof VaultError && error.code === 'uncertain_state';
    const retry = pending.result?.state === 'unknown';
    pending.result = unknown || retry
      ? { state: 'unknown', retry: mode, message: '暂无法确认写入结果。可以重试同一操作或在网页 App 核对。' }
      : { state: 'failed', message: `尚未保存。${error instanceof Error ? error.message : '请重试'}` };
  }
  checkPending(hint, expected);
  if (pending.result.state === 'saved' || pending.result.state === 'unknown' && !pending.result.retry) {
    pending.credentials.password = '';
    pending.sealed = undefined;
  }
  return pending.result;
}

async function handle(command: VaultCommand): Promise<unknown> {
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
      const pending = command.tabId === undefined ? undefined : pendingByTab.get(command.tabId);
      if (!pending || pending.expiresAt <= Date.now()) return { expiresAt };
      const current = session;
      const credentials = pending.credentials;
      const duplicate = !pending.result && current && !current.isLocked && Date.now() < expiresAt &&
        (await classify(pending).catch(() => undefined))?.action === 'none' &&
        current === session && !current.isLocked && Date.now() < expiresAt && pending.credentials === credentials;
      const pendingTab = !duplicate && pendingByTab.get(pending.target.tabId) === pending &&
        pending.expiresAt > Date.now() && pending.result?.state !== 'saved'
        ? { tabId: pending.target.tabId, origin: pending.target.origin } : undefined;
      return { expiresAt, pendingTab };
    }
    case 'check-connection':
      if (session && !session.isLocked) await verifyCurrentSession(session);
      else await authorizedStorage();
      return { expiresAt };
    case 'lock': reset(); return null;
    case 'unlock': {
      if (![5, 15, 30, 60].includes(command.duration)) throw new Error('请选择有效的解锁时长');
      const expected = revision;
      const storage = await authorizedStorage();
      const { pointer, keyring } = await readKeyring(storage);
      const next = await VaultSession.unlock(storage, pointer, keyring, command.password);
      try {
        await authorizedStorage();
        checkRevision(expected);
        await storage.requireActivePointer(next.currentGeneration);
        checkRevision(expected);
      } catch (error) {
        next.lock();
        throw error;
      }
      session?.lock();
      session = next;
      expiresAt = Date.now() + command.duration * 60_000;
      clearTimeout(lockTimer);
      lockTimer = setTimeout(reset, command.duration * 60_000);
      return { expiresAt };
    }
    case 'items': {
      if (expiresAt && Date.now() >= expiresAt) reset();
      if (session && !session.isLocked) {
        const current = await unlockedSession();
        const summaries = await current.loadList({ cleanup: false });
        await verifyCurrentSession(current);
        return { locked: false, items: summaries.filter((item) => item.type === 'password' && !item.deleted) } satisfies PopupItems;
      }
      const expected = revision;
      const storage = await authorizedStorage();
      const items = await storage.listLockedPasswordItems();
      await authorizedStorage();
      checkRevision(expected);
      return { locked: true, items } satisfies PopupItems;
    }
    case 'detail': {
      const current = await unlockedSession();
      const { summary, secret, recordVersion } = await current.readCurrentItem(command.itemId);
      if (summary.deleted || secret.type !== 'password') throw new Error('条目已变化，请重新选择');
      await verifyCurrentSession(current);
      return { summary, secret, recordVersion } satisfies PasswordDetail;
    }
    case 'prepare-accounts':
      if (!sameSiteEpoch(command.epoch, siteEpoch(policy, command.origin))) return [];
      return [...new Set((await siteAccounts(command.origin)).map(({ account }) => account.toLowerCase()).filter(Boolean))];
    case 'toolbar-accounts':
      return sameSiteEpoch(command.epoch, siteEpoch(policy, command.origin))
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
      const { id, submittedAt, input, currentPassword, newPasswordOnly, onlyForFallback } = submission;
      const credentials = stepAccount === undefined ? submission.credentials : { ...submission.credentials, account: stepAccount };
      const expires = submittedAt + (input ? INPUT_TTL : HINT_TTL);
      const currentAttempt = () => staging.has(command) && sameSiteEpoch(epoch, siteEpoch(policy, target.origin)) &&
        Date.now() < expires && (pendingByTab.get(target.tabId)?.createdAt ?? 0) <= submittedAt;
      if (!Number.isFinite(submittedAt) || !validLoginCredentials(credentials, currentPassword) || !currentAttempt()) return false;
      if (input) {
        await siteAccountMetadata();
        if (!currentAttempt()) return false;
      }
      clearPending(target.tabId);
      const pending: Pending = { id, credentials, currentPassword, newPasswordOnly, onlyForFallback, target, epoch,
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
        if (pending.onlyForFallback || pending.result || pending.promptEdited || !session || session.isLocked) return false;
        const { action, weakMatch } = await classify(pending);
        return pendingByTab.get(target.tabId) === pending && Date.now() < pending.expiresAt &&
          (action === 'none' || (action === 'new' && !!weakMatch));
      }
      const { saveOffer } = command;
      if (pending.onlyForFallback && !command.manual) return { kind: 'unavailable' };
      if (pending.result?.state === 'saved') return { kind: 'duplicate' };
      const manualHint = command.activeManualHintId && hints.get(command.activeManualHintId);
      if (!command.manual && ((manualHint && manualHint.pending === pending && !manualHint.browser && manualHint.expiresAt > Date.now()) ||
          ((command.paypalVerifiedReturn || saveOffer) && (pending.result || pending.promptEdited)))) return { kind: 'manual-pending' };
      const { action, matchedId, weakMatch } = await classify(pending);
      if (pendingByTab.get(target.tabId) !== pending || Date.now() >= pending.expiresAt) return { kind: 'unavailable' };
      if (action === 'unavailable') return { kind: 'unavailable' };
      if (action === 'none') {
        if (pendingByTab.get(target.tabId) === pending) clearTab(target.tabId);
        return { kind: 'duplicate', itemId: matchedId };
      }
      if (command.saveOffer) return { kind: 'hint', id: hintFor(target, epoch, pending, undefined, true, undefined, true) };
      pending.succeeded = true;
      const id = hintFor(target, epoch, pending, undefined, true);
      const generated = generatedFor(pending);
      const automatic = generated ? { generated } : weakMatch ? { weakMatch } : undefined;
      if (action === 'new' && automatic && command.allowAutomatic && !command.manual && !pending.promptEdited && !pending.result) {
        const result = await save(getHint(id), 'new', undefined, automatic);
        if (result.state === 'saved') {
          if (generated) generatedDrafts.delete(generated.id);
          return { kind: generated ? 'generated' : 'copied' };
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
        if (!session || session.isLocked) {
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
self.addEventListener('message', (event: MessageEvent<{ id: number; request: VaultRequest } |
  { permit: number; allowed: boolean } | { accountUseRequest: number; uses: Record<string, unknown> }>) => {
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
  if (expiresAt && Date.now() >= expiresAt) reset();
  if (invalidate(request.command)) {
    self.postMessage({ id, result: { value: null } });
    return;
  }
  const expected = revision;
  // A dismissal can arrive while the stage is queued or while its metadata read is pending.
  if (request.command.type === 'submission-stage') staging.add(request.command);
  async function execute() {
    let result: Result<unknown>;
    try {
      checkRevision(expected);
      result = { value: await handle(request.command) };
      checkRevision(expected);
    } catch (error) {
      result = { error: error instanceof Error ? error.message : '保险箱操作失败' };
    } finally {
      if (request.command.type === 'submission-stage') staging.delete(request.command);
    }
    self.postMessage({ id, result });
  }
  if (request.command.type === 'state' || request.command.type === 'check-connection') void execute();
  else queue = queue.then(execute);
});

import {
  assertGeneration,
  canonicalJson,
  createKeyring,
  newUuid,
  openRecordSection,
  sealRecord,
  unlockRecipient,
} from './crypto';
import {
  buildBackup,
  openItemRecord,
  parseAndValidateBackup,
  unlockBackup,
  validateSecret,
  validateSummary,
} from './backup';
import { messageOf, VaultError } from './errors';
import { listGenerationVersions, readGenerationRecords, writeReplacementGeneration } from './password-change';
import { itemIdFromBinding, VaultStorage, type WriteConditions } from './storage';
import type {
  HistoryEntry,
  HistoryVersionView,
  ImportResult,
  ItemContainer,
  ItemInput,
  ItemSecret,
  ItemSummary,
  Keyring,
  LoadIssue,
  PasswordChangeResult,
  Pointer,
  StagedGeneration,
  StoredObject,
  StoredPointer,
} from './types';

interface CacheEntry {
  summary: ItemSummary;
  container: ItemContainer;
  version: number;
  etag: string;
  secret?: ItemSecret;
}

function nowIso(): string {
  return new Date().toISOString();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeTag(tag: string): string {
  return tag.trim() || '未分类';
}

function normalizeName(name: string): string {
  const value = name.trim();
  if (!value) {
    throw new VaultError('invalid_envelope', '名称不能为空');
  }
  return value;
}

async function switchPointer(
  storage: VaultStorage,
  pointer: Pointer,
  generation: StagedGeneration,
  previous?: StoredPointer,
): Promise<StoredPointer> {
  try {
    return await storage.publishPointer(pointer, generation, previous);
  } catch (error) {
    let current: StoredPointer | null;
    try {
      current = await storage.readPointer();
    } catch (readError) {
      throw new VaultError(
        'uncertain_state',
        '指针切换结果不确定；新代际已保留，请重新加载确认',
        readError,
      );
    }
    if (current?.value.generation === pointer.generation) {
      return current;
    }
    if (!(error instanceof VaultError) || error.code === 'storage_unavailable' || error.code === 'uncertain_state') {
      throw new VaultError('uncertain_state', '指针切换结果不确定；新代际已保留，请重新加载确认', error);
    }
    return discardGeneration(storage, pointer.generation, error);
  }
}

async function discardGeneration(storage: VaultStorage, generation: string, error: unknown): Promise<never> {
  try {
    await storage.deleteGeneration(generation);
  } catch (cleanupError) {
    const code = error instanceof VaultError ? error.code : 'storage_unavailable';
    throw new VaultError(code, `${messageOf(error)}；暂存代际清理失败：${messageOf(cleanupError)}`, error);
  }
  throw error;
}

function buildSecret(input: ItemInput): ItemSecret {
  if (input.type === 'password') {
    if (!input.password) {
      throw new VaultError('invalid_envelope', '密码不能为空');
    }
    return {
      schema: 1,
      type: 'password',
      password: input.password,
      url: input.url.trim(),
      note: input.note.trim(),
    };
  }
  if (input.blocks.length === 0) {
    throw new VaultError('invalid_envelope', '文章正文不能为空');
  }
  return {
    schema: 1,
    type: 'article',
    blocks: input.blocks,
    ...(input.markdown === undefined ? {} : { markdown: input.markdown }),
  };
}

function buildSummary(id: string, input: ItemInput, existing?: ItemSummary): ItemSummary {
  const now = nowIso();
  return {
    schema: 1,
    id,
    type: input.type,
    name: normalizeName(input.name),
    account: input.type === 'password' ? input.account.trim() : '',
    tag: normalizeTag(input.tag),
    favorite: existing?.favorite ?? false,
    deleted: existing?.deleted ?? false,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
}

export class VaultSession {
  private entries = new Map<string, CacheEntry>();
  private issues: LoadIssue[] = [];
  private uncertain = false;
  private cleanupStarted = false;

  private constructor(
    private readonly storage: VaultStorage,
    private pointer: StoredPointer,
    private keyring: Keyring,
    private recipient: CryptoKey | null,
  ) {}

  static async create(storage: VaultStorage, password: string): Promise<VaultSession> {
    const generation = newUuid();
    const { keyring, recipient } = await createKeyring(password, newUuid(), generation);
    let staged: StagedGeneration;
    try {
      staged = await storage.writeKeyring(keyring);
      const written = await storage.readKeyring(generation);
      if (written.version !== staged.version || canonicalJson(written.value) !== canonicalJson(keyring)) {
        throw new VaultError('storage_unavailable', 'keyring 写入校验失败');
      }
    } catch (error) {
      return discardGeneration(storage, generation, error);
    }
    const pointer = await switchPointer(storage, {
      format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: keyring.created_at,
    }, staged);
    return new VaultSession(storage, pointer, keyring, recipient);
  }

  static async unlock(
    storage: VaultStorage,
    pointer: StoredPointer,
    stored: StoredObject<Keyring>,
    password: string,
  ): Promise<VaultSession> {
    const keyring = stored.value;
    if (keyring.generation_id !== pointer.value.generation) {
      throw new VaultError('invalid_envelope', '活动指针与 keyring 的代际不匹配');
    }
    const recipient = await unlockRecipient(password, keyring);
    await storage.requireActivePointer(keyring.generation_id);
    return new VaultSession(storage, pointer, keyring, recipient);
  }

  get summaries(): ItemSummary[] {
    return Array.from(this.entries.values(), (entry) => entry.summary);
  }

  get loadIssues(): LoadIssue[] {
    return this.issues;
  }

  get isLocked(): boolean {
    return this.recipient === null;
  }

  get currentGeneration(): string {
    return this.keyring.generation_id;
  }

  get pointerState(): StoredPointer {
    return this.pointer;
  }

  async loadList(): Promise<ItemSummary[]> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const generation = keyring.generation_id;
    await this.storage.requireActivePointer(generation);
    if (!this.cleanupStarted) {
      this.cleanupStarted = true;
      void this.storage.resumeCleanup().catch(() => undefined);
    }
    const bindings = await this.storage.listItemBindings(generation);
    const nextEntries = new Map<string, CacheEntry>();
    const issues: LoadIssue[] = [];
    for (const binding of bindings) {
      this.assertSameSession(keyring, recipient);
      const id = itemIdFromBinding(binding);
      if (nextEntries.has(id)) continue;
      try {
        const stored = await this.storage.readContainer(generation, id, binding.version);
        this.assertSameSession(keyring, recipient);
        const summary = await this.readSummary(stored.value, keyring, recipient);
        this.assertSameSession(keyring, recipient);
        nextEntries.set(id, { summary, container: stored.value, version: stored.version, etag: stored.etag });
      } catch (error) {
        this.assertSameSession(keyring, recipient);
        issues.push({ id, error });
      }
    }
    await this.storage.requireActivePointer(generation);
    this.assertSameSession(keyring, recipient);
    this.entries = nextEntries;
    this.issues = issues;
    return this.summaries.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  }

  async openSecret(id: string): Promise<ItemSecret> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const entry = await this.ensureEntry(id);
    this.assertSameSession(keyring, recipient);
    if (entry.secret) return entry.secret;
    const value = await openRecordSection(entry.container, recipient, 'secret');
    this.assertSameSession(keyring, recipient);
    if (this.entries.get(id) !== entry) throw new VaultError('conflict', '条目已变更，请重新加载');
    entry.secret = validateSecret(value, entry.summary.type);
    return entry.secret;
  }

  async createItem(input: ItemInput): Promise<ItemSummary> {
    this.activeRecipient();
    return this.save(buildSummary(newUuid(), input), buildSecret(input), { ifNoneMatch: '*' });
  }

  async updateItem(id: string, input: ItemInput): Promise<ItemSummary> {
    const entry = await this.ensureEntry(id);
    if (entry.summary.type !== input.type) throw new VaultError('invalid_envelope', '不能修改条目类型');
    return this.save(buildSummary(id, input, entry.summary), buildSecret(input), { ifMatch: entry.etag });
  }

  async updateSummary(id: string, patch: Partial<Pick<ItemSummary, 'favorite' | 'deleted' | 'tag' | 'name' | 'account'>>): Promise<ItemSummary> {
    const entry = await this.ensureEntry(id);
    const keyring = this.keyring;
    const recipient = this.activeRecipient();
    const summary: ItemSummary = {
      ...entry.summary,
      ...patch,
      name: patch.name ? normalizeName(patch.name) : entry.summary.name,
      tag: patch.tag !== undefined ? normalizeTag(patch.tag) : entry.summary.tag,
      updated_at: nowIso(),
    };
    const secret = entry.secret ?? validateSecret(await openRecordSection(entry.container, recipient, 'secret'), entry.summary.type);
    this.assertSameSession(keyring, recipient);
    return this.save(summary, secret, { ifMatch: entry.etag }, {
      cacheSecret: entry.secret !== undefined,
      releaseStagingSlot: summary.deleted && !entry.summary.deleted,
    });
  }

  async toggleFavorite(id: string): Promise<ItemSummary> {
    const entry = await this.ensureEntry(id);
    return this.updateSummary(id, { favorite: !entry.summary.favorite });
  }

  async setDeleted(id: string, deleted: boolean): Promise<ItemSummary> {
    return this.updateSummary(id, { deleted });
  }

  async permanentDelete(id: string): Promise<{ cleanupPending: boolean }> {
    const entry = await this.ensureEntry(id);
    this.activeRecipient();
    try {
      const result = await this.storage.deleteActiveContainer(this.currentGeneration, id, entry.etag);
      this.entries.delete(id);
      return result;
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  async listHistory(id: string): Promise<HistoryEntry[]> {
    this.activeRecipient();
    const versions = (await this.storage.listContainerVersions(this.currentGeneration, id))
      .filter((version) => !version.is_delete_marker)
      .sort((left, right) => right.version - left.version);
    return versions.map((version) => {
      const metadataTime = Date.parse(version.metadata?.updated_at ?? '');
      return { version: version.version, created_at: Number.isFinite(metadataTime) ? metadataTime : version.created_at, size: version.size };
    });
  }

  async readHistoryVersion(id: string, version: number): Promise<HistoryVersionView> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const stored = await this.storage.readContainer(keyring.generation_id, id, version);
    this.assertSameSession(keyring, recipient);
    assertGeneration(stored.value, keyring);
    const entry = await openItemRecord(stored.value, recipient);
    this.assertSameSession(keyring, recipient);
    return { version, ...entry };
  }

  async exportBackup(onProgress?: (done: number, total: number) => void): Promise<Blob> {
    this.activeRecipient();
    const keyring = this.keyring;
    const generation = keyring.generation_id;
    const before = await this.storage.requireActivePointer(generation);
    const archive = await buildBackup(this.storage, generation, keyring, onProgress);
    const after = await this.storage.requireActivePointer(generation);
    if (after.version !== before.version) throw new VaultError('conflict', '备份期间保险箱有变更，请重新导出');
    return archive;
  }

  async importBackup(archive: Blob, backupPassword: string, targetPassword: string, confirmed: boolean): Promise<ImportResult> {
    this.activeRecipient();
    if (!confirmed) throw new VaultError('import_failed', '需要显式确认导入会覆盖当前数据');
    const previous = await this.storage.requireActivePointer(this.currentGeneration);
    const targetKeyring = this.keyring;
    await unlockRecipient(targetPassword, targetKeyring);
    const backup = await parseAndValidateBackup(archive);
    const source = {
      keyring: backup.keyring,
      recipient: await unlockBackup(backup, backupPassword),
      records: backup.items.flatMap((item) => item.versions.map(({ container }) => container)),
    };
    const target = await createKeyring(targetPassword, targetKeyring.vault_id, newUuid());
    return this.replaceGeneration(previous, source, target);
  }

  async changePassword(
    currentPassword: string,
    newPassword: string,
    backupPromptAcknowledged: boolean,
    onProgress?: (done: number, total: number) => void,
  ): Promise<PasswordChangeResult> {
    this.activeRecipient();
    if (!backupPromptAcknowledged || !newPassword) {
      throw new VaultError('password_change_failed', '修改主密码需要确认备份提示并填写新主密码');
    }
    const keyring = this.keyring;
    const generation = keyring.generation_id;
    const previous = await this.storage.requireActivePointer(generation);
    const recipient = await unlockRecipient(currentPassword, keyring);
    const plan = await listGenerationVersions(this.storage, generation);
    const total = plan.reduce((count, item) => count + item.versions.length, 0);
    const target = await createKeyring(newPassword, keyring.vault_id, newUuid());
    let done = 0;
    return this.replaceGeneration(previous, { keyring, recipient, records: readGenerationRecords(this.storage, generation, plan) }, target, () => {
      done += 1;
      onProgress?.(done, total);
    });
  }

  async retryCleanup(generation: string): Promise<void> {
    this.activeRecipient();
    const active = await this.storage.requireActivePointer(this.currentGeneration);
    if (!UUID_RE.test(generation) || generation === active.value.generation) {
      throw new VaultError('invalid_envelope', '不能清理当前代际或非法代际');
    }
    await this.storage.cleanupRetiredGeneration(generation);
  }

  lock(): void {
    this.recipient = null;
    this.entries.clear();
    this.issues = [];
  }

  private activeRecipient(): CryptoKey {
    if (!this.recipient) throw new VaultError('locked', '保险箱已锁定');
    if (this.uncertain) throw new VaultError('uncertain_state', '保险箱状态不确定，请重新加载确认');
    return this.recipient;
  }

  private assertSameSession(keyring: Keyring, recipient: CryptoKey): void {
    if (this.activeRecipient() !== recipient || this.keyring !== keyring) {
      throw new VaultError('conflict', '保险箱代际已变更，请重新加载');
    }
  }

  private async readSummary(container: ItemContainer, keyring: Keyring, recipient: CryptoKey): Promise<ItemSummary> {
    assertGeneration(container, keyring);
    const summary = validateSummary(await openRecordSection(container, recipient, 'summary'), container.item_id);
    if (summary.updated_at !== container.updated_at) throw new VaultError('invalid_envelope', '条目摘要时间与记录头不一致');
    return summary;
  }

  private async ensureEntry(id: string): Promise<CacheEntry> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const cached = this.entries.get(id);
    if (cached) return cached;
    const stored = await this.storage.readContainer(keyring.generation_id, id);
    const summary = await this.readSummary(stored.value, keyring, recipient);
    this.assertSameSession(keyring, recipient);
    const entry = { summary, container: stored.value, version: stored.version, etag: stored.etag };
    this.entries.set(id, entry);
    return entry;
  }

  private async save(
    summary: ItemSummary,
    secret: ItemSecret,
    options: WriteConditions,
    { cacheSecret = true, releaseStagingSlot = false } = {},
  ): Promise<ItemSummary> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const container = await sealRecord(keyring, summary, secret);
    this.assertSameSession(keyring, recipient);
    try {
      const written = await this.storage.writeActiveContainer(keyring.generation_id, container, options, releaseStagingSlot);
      if (this.recipient === recipient && this.keyring === keyring) {
        this.entries.set(summary.id, { summary, container, ...written, ...(cacheSecret ? { secret } : {}) });
      }
      return summary;
    } catch (error) {
      return this.handleWriteError(error);
    }
  }

  private handleWriteError(error: unknown): never {
    if (error instanceof VaultError && error.code === 'uncertain_state') this.uncertain = true;
    throw error;
  }

  private async replaceGeneration(
    previous: StoredPointer,
    source: Parameters<typeof writeReplacementGeneration>[1],
    target: Parameters<typeof writeReplacementGeneration>[2],
    onVersion?: () => void,
  ): Promise<ImportResult> {
    const generation = target.keyring.generation_id;
    let staged: StagedGeneration;
    try {
      staged = await writeReplacementGeneration(this.storage, source, target, onVersion);
      this.activeRecipient();
    } catch (error) {
      return discardGeneration(this.storage, generation, error);
    }

    try {
      this.pointer = await switchPointer(this.storage, {
        format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: nowIso(),
      }, staged, previous);
    } catch (error) {
      return this.handleWriteError(error);
    }

    this.keyring = target.keyring;
    if (!this.isLocked) this.recipient = target.recipient;
    this.entries.clear();
    this.issues = [];
    const oldGeneration = previous.value.generation;
    try {
      await this.storage.cleanupRetiredGeneration(oldGeneration);
      return {};
    } catch (error) {
      return {
        cleanupGeneration: oldGeneration,
        cleanupWarning: `新代际已生效，但旧代际清理未完成：${messageOf(error)}`,
      };
    }
  }
}

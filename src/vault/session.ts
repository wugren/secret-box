import {
  DEFAULT_KDF_ITERATIONS,
  canonicalJson,
  decryptSection,
  deriveKek,
  encryptSection,
  fromBase64,
  generateDek,
  importDek,
  newUuid,
  randomBytes,
  secretAad,
  summaryAad,
  toBase64,
  unwrapDek,
  wrapDek,
} from './crypto';
import {
  buildBackup,
  parseAndValidateBackup,
  serializeBackup,
  validateBackupWithPassword,
  validateSecret,
  validateSummary,
} from './backup';
import { isConflictError, messageOf, VaultError } from './errors';
import { PasswordChangeRunner } from './password-change';
import { itemIdFromBinding, VaultStorage } from './storage';
import type {
  BackupFile,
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
  StoredObject,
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

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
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
  conditions: { ifMatch?: string; ifNoneMatch?: string },
  newGeneration: string,
): Promise<StoredObject<Pointer>> {
  try {
    const written = await storage.writePointer(pointer, conditions);
    return { value: pointer, version: written.version, etag: written.etag };
  } catch (error) {
    let current: StoredObject<Pointer> | null;
    try {
      current = await storage.readPointer();
    } catch (readError) {
      throw new VaultError(
        'uncertain_state',
        '指针切换结果不确定；新代际已保留，请重新加载确认',
        readError,
      );
    }
    if (current?.value.generation === newGeneration) {
      return current;
    }
    try {
      await storage.deleteGeneration(newGeneration);
    } catch (cleanupError) {
      throw new VaultError(
        'storage_unavailable',
        `${messageOf(error)}；新代际清理也失败：${messageOf(cleanupError)}`,
        error,
      );
    }
    throw error;
  }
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
  return { schema: 1, type: 'article', blocks: input.blocks };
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
  private readonly storage: VaultStorage;
  private pointer: StoredObject<Pointer>;
  private keyring: Keyring;
  private kek: CryptoKey;
  private dek: CryptoKey;
  private vault_id: string;
  private generation: string;
  private entries = new Map<string, CacheEntry>();
  private issues: LoadIssue[] = [];
  private locked = false;
  private uncertain = false;

  private constructor(
    storage: VaultStorage,
    pointer: StoredObject<Pointer>,
    keyring: Keyring,
    kek: CryptoKey,
    dek: CryptoKey,
  ) {
    this.storage = storage;
    this.pointer = pointer;
    this.keyring = keyring;
    this.kek = kek;
    this.dek = dek;
    this.vault_id = keyring.vault_id;
    this.generation = pointer.value.generation;
  }

  static async create(storage: VaultStorage, password: string): Promise<VaultSession> {
    const vault_id = newUuid();
    const generation = newUuid();
    const salt = randomBytes(16);
    const rawDek = generateDek();
    const kek = await deriveKek(password, salt);
    const dek = await importDek(rawDek);
    const now = nowIso();
    const keyring: Keyring = {
      format: 'secret-vault-keyring',
      keyring_version: 1,
      vault_id,
      kdf: { name: 'PBKDF2-SHA-256', iterations: DEFAULT_KDF_ITERATIONS, salt: toBase64(salt) },
      key_wrap: await wrapDek(kek, rawDek, vault_id),
      created_at: now,
      updated_at: now,
    };
    await storage.writeKeyring(generation, keyring);
    const writtenKeyring = await storage.readKeyring(generation);
    if (canonicalJson(writtenKeyring.value) !== canonicalJson(keyring)) {
      let cleanupNote = '';
      try {
        await storage.deleteGeneration(generation);
      } catch (cleanupError) {
        cleanupNote = `；新代际清理也失败：${messageOf(cleanupError)}`;
      }
      throw new VaultError('storage_unavailable', `keyring 写入校验失败${cleanupNote}`);
    }
    const pointer: Pointer = {
      format: 'secret-vault-pointer',
      pointer_version: 1,
      generation,
      updated_at: now,
    };
    try {
      const switched = await switchPointer(storage, pointer, { ifNoneMatch: '*' }, generation);
      return new VaultSession(storage, switched, keyring, kek, dek);
    } catch (error) {
      throw error;
    }
  }

  static async unlock(
    storage: VaultStorage,
    pointer: StoredObject<Pointer>,
    keyring: StoredObject<Keyring>,
    password: string,
  ): Promise<VaultSession> {
    if (keyring.value.format !== 'secret-vault-keyring' || keyring.value.keyring_version !== 1) {
      throw new VaultError('invalid_envelope', 'keyring 版本不受支持');
    }
    const kek = await deriveKek(
      password,
      fromBase64(keyring.value.kdf.salt),
      keyring.value.kdf.iterations,
    );
    const rawDek = await unwrapDek(kek, keyring.value.key_wrap, keyring.value.vault_id);
    const dek = await importDek(rawDek);
    return new VaultSession(storage, pointer, keyring.value, kek, dek);
  }

  get summaries(): ItemSummary[] {
    return Array.from(this.entries.values(), (entry) => entry.summary);
  }

  get loadIssues(): LoadIssue[] {
    return this.issues;
  }

  get isLocked(): boolean {
    return this.locked;
  }

  get currentGeneration(): string {
    return this.generation;
  }

  get pointerState(): StoredObject<Pointer> {
    return this.pointer;
  }

  async loadList(): Promise<ItemSummary[]> {
    this.assertActive();
    const bindings = await this.storage.listItemBindings(this.generation);
    const nextEntries = new Map<string, CacheEntry>();
    const issues: LoadIssue[] = [];
    const seen = new Set<string>();
    for (const binding of bindings) {
      const id = itemIdFromBinding(binding);
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      try {
        const stored = await this.storage.readContainer(this.generation, id, binding.version);
        const summary = await decryptSection<ItemSummary>(
          this.dek,
          stored.value.summary,
          summaryAad(this.vault_id, id),
        );
        const checked = validateSummary(summary, id);
        nextEntries.set(id, {
          summary: checked,
          container: stored.value,
          version: stored.version,
          etag: stored.etag,
        });
      } catch (error) {
        issues.push({ id, error });
      }
    }
    this.entries = nextEntries;
    this.issues = issues;
    return this.summaries.sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  }

  async openSecret(id: string): Promise<ItemSecret> {
    this.assertActive();
    const entry = await this.ensureEntry(id);
    if (entry.secret) {
      return entry.secret;
    }
    const secret = await decryptSection<ItemSecret>(
      this.dek,
      entry.container.secret,
      secretAad(this.vault_id, id),
    );
    const checked = validateSecret(secret, entry.summary.type);
    entry.secret = checked;
    return checked;
  }

  async createItem(input: ItemInput): Promise<ItemSummary> {
    this.assertActive();
    await this.ensureCurrentGeneration();
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const id = newUuid();
      const summary = buildSummary(id, input);
      const secret = buildSecret(input);
      const container = await this.buildContainer(id, summary, secret, nowIso());
      try {
        const written = await this.storage.writeContainer(this.generation, id, container, {
          ifNoneMatch: '*',
        });
        const entry: CacheEntry = {
          summary,
          container,
          version: written.version,
          etag: written.etag,
          secret,
        };
        this.entries.set(id, entry);
        return summary;
      } catch (error) {
        lastError = error;
        if (!isConflictError(error)) {
          throw error;
        }
      }
    }
    throw lastError instanceof VaultError
      ? lastError
      : new VaultError('conflict', '条目 ID 冲突，请重试', lastError);
  }

  async updateItem(id: string, input: ItemInput): Promise<ItemSummary> {
    this.assertActive();
    await this.ensureCurrentGeneration();
    const entry = await this.ensureEntry(id);
    if (entry.summary.type !== input.type) {
      throw new VaultError('invalid_envelope', '不能修改条目类型');
    }
    const summary = buildSummary(id, input, entry.summary);
    const secret = buildSecret(input);
    const container = await this.buildContainer(id, summary, secret, summary.updated_at);
    const written = await this.storage.writeContainer(this.generation, id, container, {
      ifMatch: entry.etag,
    });
    entry.summary = summary;
    entry.container = container;
    entry.version = written.version;
    entry.etag = written.etag;
    entry.secret = secret;
    return summary;
  }

  async updateSummary(
    id: string,
    patch: Partial<Pick<ItemSummary, 'favorite' | 'deleted' | 'tag' | 'name' | 'account'>>,
  ): Promise<ItemSummary> {
    this.assertActive();
    await this.ensureCurrentGeneration();
    const entry = await this.ensureEntry(id);
    const summary: ItemSummary = {
      ...entry.summary,
      ...patch,
      name: patch.name ? normalizeName(patch.name) : entry.summary.name,
      tag: patch.tag !== undefined ? normalizeTag(patch.tag) : entry.summary.tag,
      updated_at: nowIso(),
    };
    const nextSummary = await encryptSection(
      this.dek,
      summary,
      summaryAad(this.vault_id, id),
    );
    const container: ItemContainer = {
      ...entry.container,
      summary: nextSummary,
      updated_at: summary.updated_at,
    };
    const written = await this.storage.writeContainer(this.generation, id, container, {
      ifMatch: entry.etag,
    });
    entry.summary = summary;
    entry.container = container;
    entry.version = written.version;
    entry.etag = written.etag;
    return summary;
  }

  async toggleFavorite(id: string): Promise<ItemSummary> {
    const entry = await this.ensureEntry(id);
    return this.updateSummary(id, { favorite: !entry.summary.favorite });
  }

  async setDeleted(id: string, deleted: boolean): Promise<ItemSummary> {
    return this.updateSummary(id, { deleted });
  }

  async permanentDelete(id: string): Promise<void> {
    this.assertActive();
    await this.ensureCurrentGeneration();
    const entry = await this.ensureEntry(id);
    await this.storage.deleteContainer(this.generation, id, { ifMatch: entry.etag });
    this.entries.delete(id);
  }

  async listHistory(id: string): Promise<HistoryEntry[]> {
    this.assertActive();
    const versions = (await this.storage.listContainerVersions(this.generation, id))
      .filter((version) => !version.is_delete_marker)
      .sort((left, right) => right.version - left.version);
    return versions.map((version) => {
      const metadataTime = version.metadata?.updated_at;
      const created_at = metadataTime && Number.isFinite(Date.parse(metadataTime))
        ? Date.parse(metadataTime)
        : version.created_at;
      return {
        version: version.version,
        created_at,
        size: version.size,
      };
    });
  }

  async readHistoryVersion(id: string, version: number): Promise<HistoryVersionView> {
    this.assertActive();
    const stored = await this.storage.readContainer(this.generation, id, version);
    const summary = validateSummary(
      await decryptSection<ItemSummary>(
        this.dek,
        stored.value.summary,
        summaryAad(this.vault_id, id),
      ),
      id,
    );
    const secret = validateSecret(
      await decryptSection<ItemSecret>(
        this.dek,
        stored.value.secret,
        secretAad(this.vault_id, id),
      ),
      summary.type,
    );
    return { version, summary, secret };
  }

  async exportBackup(onProgress?: (done: number, total: number) => void): Promise<string> {
    this.assertActive();
    const backup = await buildBackup(this.storage, this.generation, this.keyring, onProgress);
    return serializeBackup(backup);
  }

  async importBackup(text: string, backupPassword: string, confirmed: boolean): Promise<ImportResult> {
    this.assertActive();
    await this.ensureCurrentGeneration();
    if (!confirmed) {
      throw new VaultError('import_failed', '需要显式确认导入会覆盖当前数据');
    }
    const backup = await parseAndValidateBackup(text);
    const { dek, rawDek } = await validateBackupWithPassword(backup, backupPassword);
    const newGeneration = newUuid();
    const oldGeneration = this.generation;
    const now = nowIso();
    const newKeyring: Keyring = {
      format: 'secret-vault-keyring',
      keyring_version: 1,
      vault_id: backup.vault_id,
      kdf: this.keyring.kdf,
      key_wrap: await wrapDek(this.kek, rawDek, backup.vault_id),
      created_at: now,
      updated_at: now,
    };

    try {
      await this.storage.writeKeyring(newGeneration, newKeyring);
      for (const item of backup.items) {
        let first = true;
        for (const version of item.versions) {
          await this.storage.writeContainer(newGeneration, item.id, version.container, first ? { ifNoneMatch: '*' } : undefined);
          first = false;
        }
      }
      await this.verifyImportedGeneration(newGeneration, backup, newKeyring, rawDek, this.kek);
      const verifiedRaw = await unwrapDek(this.kek, newKeyring.key_wrap, backup.vault_id);
      if (!bytesEqual(verifiedRaw, rawDek)) {
        throw new VaultError('import_failed', '导入后的密钥校验失败');
      }
    } catch (error) {
      let cleanupNote = '';
      try {
        await this.storage.deleteGeneration(newGeneration);
      } catch (cleanupError) {
        cleanupNote = `；新代际清理也失败：${messageOf(cleanupError)}`;
      }
      throw error instanceof VaultError
        ? new VaultError(error.code, `${error.message}${cleanupNote}`, error)
        : new VaultError('import_failed', `${messageOf(error)}${cleanupNote}`, error);
    }

    const pointer: Pointer = {
      format: 'secret-vault-pointer',
      pointer_version: 1,
      generation: newGeneration,
      updated_at: now,
    };
    let switched: StoredObject<Pointer>;
    try {
      switched = await switchPointer(this.storage, pointer, { ifMatch: this.pointer.etag }, newGeneration);
    } catch (error) {
      if (error instanceof VaultError && error.code === 'uncertain_state') {
        this.uncertain = true;
      }
      throw error;
    }

    this.generation = newGeneration;
    this.vault_id = backup.vault_id;
    this.keyring = newKeyring;
    this.dek = dek;
    this.pointer = switched;
    this.entries.clear();
    this.issues = [];

    let cleanupWarning: string | undefined;
    let cleanupGeneration: string | undefined;
    try {
      await this.storage.deleteGeneration(oldGeneration);
    } catch (error) {
      cleanupGeneration = oldGeneration;
      cleanupWarning = `导入已生效，但旧数据清理未完成：${messageOf(error)}。旧密文在清理成功前可能仍可用旧主密码解密。`;
    }
    return { cleanupWarning, cleanupGeneration };
  }

  async changePassword(
    currentPassword: string,
    newPassword: string,
    backupPromptAcknowledged: boolean,
    onProgress?: (done: number, total: number) => void,
  ): Promise<PasswordChangeResult> {
    this.assertActive();
    await this.ensureCurrentGeneration();
    if (!backupPromptAcknowledged) {
      throw new VaultError('password_change_failed', '修改主密码前需要确认已看到备份提示');
    }
    if (!newPassword) {
      throw new VaultError('password_change_failed', '新主密码不能为空');
    }
    const currentKek = await deriveKek(
      currentPassword,
      fromBase64(this.keyring.kdf.salt),
      this.keyring.kdf.iterations,
    );
    const oldRaw = await unwrapDek(currentKek, this.keyring.key_wrap, this.vault_id);
    const oldDek = await importDek(oldRaw);

    const newSalt = randomBytes(16);
    const newKek = await deriveKek(newPassword, newSalt);
    const newRawDek = generateDek();
    const newDek = await importDek(newRawDek);
    const newGeneration = newUuid();
    const oldGeneration = this.generation;

    let newKeyring: Keyring;
    let runner: PasswordChangeRunner;
    try {
      runner = new PasswordChangeRunner(this.storage, {
        oldGeneration,
        oldKeyring: this.keyring,
        oldDek,
        newGeneration,
        newSalt,
        newKek,
        newRawDek,
        newDek,
        onProgress,
      });
      newKeyring = await runner.run();
    } catch (error) {
      let cleanupNote = '';
      try {
        await this.storage.deleteGeneration(newGeneration);
      } catch (cleanupError) {
        cleanupNote = `；新代际清理也失败：${messageOf(cleanupError)}`;
      }
      throw error instanceof VaultError
        ? new VaultError(error.code, `${error.message}${cleanupNote}`, error)
        : new VaultError('password_change_failed', `${messageOf(error)}${cleanupNote}`, error);
    }

    let storedKeyring: StoredObject<Keyring>;
    try {
      storedKeyring = await this.storage.readKeyring(newGeneration);
    } catch (error) {
      let cleanupNote = '';
      try {
        await this.storage.deleteGeneration(newGeneration);
      } catch (cleanupError) {
        cleanupNote = `；新代际清理也失败：${messageOf(cleanupError)}`;
      }
      throw error instanceof VaultError
        ? new VaultError(error.code, `${error.message}${cleanupNote}`, error)
        : new VaultError('password_change_failed', `${messageOf(error)}${cleanupNote}`, error);
    }
    if (canonicalJson(storedKeyring.value) !== canonicalJson(newKeyring)) {
      let cleanupNote = '';
      try {
        await this.storage.deleteGeneration(newGeneration);
      } catch (cleanupError) {
        cleanupNote = `；新代际清理也失败：${messageOf(cleanupError)}`;
      }
      throw new VaultError('password_change_failed', `新 keyring 回读不一致${cleanupNote}`);
    }
    const verifyKek = await deriveKek(
      newPassword,
      fromBase64(storedKeyring.value.kdf.salt),
      storedKeyring.value.kdf.iterations,
    );
    const verifiedRaw = await unwrapDek(verifyKek, storedKeyring.value.key_wrap, this.vault_id);
    if (!bytesEqual(verifiedRaw, newRawDek)) {
      let cleanupNote = '';
      try {
        await this.storage.deleteGeneration(newGeneration);
      } catch (cleanupError) {
        cleanupNote = `；新代际清理也失败：${messageOf(cleanupError)}`;
      }
      throw new VaultError('password_change_failed', `新主密码校验失败${cleanupNote}`);
    }

    try {
      await runner.assertUnchanged();
    } catch (error) {
      let cleanupNote = '';
      try {
        await this.storage.deleteGeneration(newGeneration);
      } catch (cleanupError) {
        cleanupNote = `；新代际清理也失败：${messageOf(cleanupError)}`;
      }
      throw error instanceof VaultError
        ? new VaultError(error.code, `${error.message}${cleanupNote}`, error)
        : new VaultError('password_change_failed', `${messageOf(error)}${cleanupNote}`, error);
    }

    const pointer: Pointer = {
      format: 'secret-vault-pointer',
      pointer_version: 1,
      generation: newGeneration,
      updated_at: nowIso(),
    };
    let switched: StoredObject<Pointer>;
    try {
      switched = await switchPointer(this.storage, pointer, { ifMatch: this.pointer.etag }, newGeneration);
    } catch (error) {
      if (error instanceof VaultError && error.code === 'uncertain_state') {
        this.uncertain = true;
      }
      throw error;
    }

    this.generation = newGeneration;
    this.keyring = newKeyring;
    this.kek = newKek;
    this.dek = newDek;
    this.pointer = switched;
    this.entries.clear();
    this.issues = [];

    let cleanupWarning: string | undefined;
    let cleanupGeneration: string | undefined;
    try {
      await this.storage.deleteGeneration(oldGeneration);
    } catch (error) {
      cleanupGeneration = oldGeneration;
      cleanupWarning = `密码已修改，但旧数据清理未完成：${messageOf(error)}。旧密文在清理成功前可能仍可用旧主密码解密。`;
    }
    return { cleanupWarning, cleanupGeneration };
  }

  async retryCleanup(generation: string): Promise<void> {
    this.assertActive();
    if (!UUID_RE.test(generation) || generation === this.generation) {
      throw new VaultError('invalid_envelope', '不能清理当前代际或非法代际');
    }
    await this.storage.deleteGeneration(generation);
  }

  lock(): void {
    this.locked = true;
    this.kek = null as unknown as CryptoKey;
    this.dek = null as unknown as CryptoKey;
    this.entries.clear();
    this.issues = [];
  }

  private assertActive(): void {
    if (this.locked) {
      throw new VaultError('locked', '保险箱已锁定');
    }
    if (this.uncertain) {
      throw new VaultError('uncertain_state', '保险箱指针状态不确定，请重新加载确认');
    }
  }

  private async ensureCurrentGeneration(): Promise<void> {
    this.assertActive();
    try {
      const current = await this.storage.readPointer();
      if (!current || current.value.generation !== this.generation) {
        this.uncertain = true;
        throw new VaultError('conflict', '保险箱已在其他窗口更新，请重新加载');
      }
    } catch (error) {
      if (error instanceof VaultError) {
        throw error;
      }
      throw new VaultError('storage_unavailable', '无法确认当前保险箱指针', error);
    }
  }

  private async verifyImportedGeneration(
    generation: string,
    backup: BackupFile,
    expectedKeyring: Keyring,
    expectedRawDek: Uint8Array,
    kek: CryptoKey,
  ): Promise<void> {
    const storedKeyring = await this.storage.readKeyring(generation);
    if (canonicalJson(storedKeyring.value) !== canonicalJson(expectedKeyring)) {
      throw new VaultError('import_failed', '导入后 keyring 回读不一致');
    }
    const storedRawDek = await unwrapDek(kek, storedKeyring.value.key_wrap, backup.vault_id);
    if (!bytesEqual(storedRawDek, expectedRawDek)) {
      throw new VaultError('import_failed', '导入后 keyring 无法解包预期 DEK');
    }
    for (const item of backup.items) {
      const versions = (await this.storage.listContainerVersions(generation, item.id))
        .filter((version) => !version.is_delete_marker)
        .sort((left, right) => left.version - right.version);
      if (versions.length !== item.versions.length) {
        throw new VaultError('import_failed', `导入后条目 ${item.id} 的版本数量不一致`);
      }
      for (let index = 0; index < item.versions.length; index += 1) {
        const stored = await this.storage.readContainer(generation, item.id, versions[index].version);
        if (canonicalJson(stored.value) !== canonicalJson(item.versions[index].container)) {
          throw new VaultError('import_failed', `导入后条目 ${item.id} 版本 ${index + 1} 校验不一致`);
        }
      }
    }
  }

  private async ensureEntry(id: string): Promise<CacheEntry> {
    this.assertActive();
    const cached = this.entries.get(id);
    if (cached) {
      return cached;
    }
    const stored = await this.storage.readContainer(this.generation, id);
    const summary = await decryptSection<ItemSummary>(
      this.dek,
      stored.value.summary,
      summaryAad(this.vault_id, id),
    );
    const checked = validateSummary(summary, id);
    const entry: CacheEntry = {
      summary: checked,
      container: stored.value,
      version: stored.version,
      etag: stored.etag,
    };
    this.entries.set(id, entry);
    return entry;
  }

  private async buildContainer(
    id: string,
    summary: ItemSummary,
    secret: ItemSecret,
    updated_at: string,
  ): Promise<ItemContainer> {
    return {
      format: 'secret-vault-item',
      container_version: 1,
      vault_id: this.vault_id,
      item_id: id,
      summary: await encryptSection(
        this.dek,
        summary,
        summaryAad(this.vault_id, id),
      ),
      secret: await encryptSection(
        this.dek,
        secret,
        secretAad(this.vault_id, id),
      ),
      updated_at,
    };
  }
}

import { articleMarker, assertGeneration, canonicalJson, newUuid, sealRecord, unlockRecipient, verifyArticleMarker } from './crypto';
import { VaultError } from './errors';
import { buildSecret, buildSummary, normalizeName, normalizeTag, openItemRecord, openItemSecret, openItemSummary } from './items';
import { itemIdFromBinding, VaultStorage, type WriteConditions } from './storage';
import type {
  HistoryEntry,
  HistoryVersionView,
  ItemContainer,
  ItemInput,
  ItemSecret,
  ItemSummary,
  Keyring,
  LoadIssue,
  StoredObject,
  StoredPointer,
} from './types';

interface Snapshot {
  container: ItemContainer;
  version: number;
  etag: string;
}

interface CacheEntry extends Snapshot {
  summary: ItemSummary;
  secret?: ItemSecret;
}

type SummaryPatch = Partial<Pick<ItemSummary, 'favorite' | 'deleted' | 'tag' | 'name' | 'account'>>;

function markerName(record: ItemContainer): string {
  return `secret-box.article.v1.${record.vault_id}.${record.generation_id}.${record.item_id}`;
}

async function isKnownArticle(recipient: CryptoKey, record: ItemContainer): Promise<boolean> {
  try {
    const marker = localStorage.getItem(markerName(record));
    return !!marker && await verifyArticleMarker(recipient, record, marker);
  } catch {
    return false;
  }
}

async function rememberArticle(recipient: CryptoKey, record: ItemContainer): Promise<void> {
  try {
    localStorage.setItem(markerName(record), await articleMarker(recipient, record));
  } catch {
    // Private browsing or storage limits must not prevent opening or saving an article.
  }
}

export class VaultSession {
  private entries = new Map<string, CacheEntry>();
  private unidentified = new Map<string, Snapshot>();
  private issues: LoadIssue[] = [];
  private uncertain = false;
  private cleanupStarted = false;

  protected constructor(
    protected readonly storage: VaultStorage,
    private pointer: StoredPointer,
    protected keyring: Keyring,
    private recipient: CryptoKey | null,
    private readonly onDemand = false,
  ) {}

  static async unlock(
    storage: VaultStorage,
    pointer: StoredPointer,
    stored: StoredObject<Keyring>,
    password: string,
  ): Promise<VaultSession> {
    const recipient = await this.unlockGeneration(storage, pointer, stored, password);
    return new VaultSession(storage, pointer, stored.value, recipient);
  }

  protected static async unlockGeneration(
    storage: VaultStorage,
    pointer: StoredPointer,
    stored: StoredObject<Keyring>,
    password: string,
    onDemand = false,
  ): Promise<CryptoKey> {
    const keyring = stored.value;
    if (keyring.generation_id !== pointer.value.generation) {
      throw new VaultError('invalid_envelope', '活动指针与 keyring 的代际不匹配');
    }
    const recipient = await unlockRecipient(password, keyring, onDemand);
    await storage.requireActivePointer(keyring.generation_id);
    return recipient;
  }

  get summaries(): ItemSummary[] {
    return Array.from(this.entries.values(), (entry) => entry.summary);
  }

  get lockedItems(): ReadonlyArray<{ id: string; updated_at: string }> {
    return Array.from(this.unidentified, ([id, { container }]) => ({ id, updated_at: container.updated_at }));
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

  async loadList({ cleanup = true } = {}): Promise<ItemSummary[]> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const generation = keyring.generation_id;
    await this.storage.requireActivePointer(generation);
    if (cleanup && !this.cleanupStarted) {
      this.cleanupStarted = true;
      void this.storage.resumeCleanup().catch(() => undefined);
    }
    const bindings = await this.storage.listItemBindings(generation);
    const nextEntries = new Map<string, CacheEntry>();
    const unidentified = new Map<string, Snapshot>();
    const issues: LoadIssue[] = [];
    for (const binding of bindings) {
      this.assertSameSession(keyring, recipient);
      const id = itemIdFromBinding(binding);
      if (nextEntries.has(id) || unidentified.has(id)) continue;
      try {
        const stored = await this.storage.readContainer(generation, id, binding.version);
        this.assertSameSession(keyring, recipient);
        const { value: container, version, etag } = stored;
        assertGeneration(container, keyring);
        let summary: ItemSummary;
        if (this.onDemand && container.container_version === 2) {
          // This hint may be displayed, but never authorizes a read or mutation.
          const { url: _url, ...hint } = container.metadata;
          summary = hint;
        } else {
          if (this.onDemand && !await isKnownArticle(recipient, container)) {
            unidentified.set(id, { container, version, etag });
            continue;
          }
          this.assertSameSession(keyring, recipient);
          summary = await openItemSummary(container, recipient);
        }
        this.assertSameSession(keyring, recipient);
        nextEntries.set(id, { summary, container, version, etag });
      } catch (error) {
        this.assertSameSession(keyring, recipient);
        issues.push({ id, error });
      }
    }
    await this.storage.requireActivePointer(generation);
    this.assertSameSession(keyring, recipient);
    this.entries = nextEntries;
    this.unidentified = unidentified;
    this.issues = issues;
    return Array.from(nextEntries.values(), (entry) => entry.summary)
      .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
  }

  async identifyItem(id: string): Promise<ItemSummary> {
    const recipient = this.activeRecipient();
    const previous = this.entries.get(id);
    const snapshot = this.unidentified.get(id) ?? previous;
    if (!snapshot) throw new VaultError('conflict', '条目已变更，请重新加载');
    const summary = await this.withCurrentRecord(id, snapshot, async (container) => {
      const verified = await openItemSummary(container, recipient);
      if (previous) this.assertSummary(previous, verified);
      return verified;
    });
    if (this.onDemand && summary.type === 'article') await rememberArticle(recipient, snapshot.container);
    this.assertSnapshot(id, snapshot);
    if (previous) return previous.summary;
    this.unidentified.delete(id);
    this.entries.set(id, { ...snapshot, summary });
    return summary;
  }

  async openSecret(id: string, { cache = true } = {}): Promise<ItemSecret> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const entry = await this.ensureEntry(id);
    this.assertSameSession(keyring, recipient);
    if (entry.secret) return entry.secret;
    const secret = await openItemSecret(entry.container, recipient, entry.summary.type);
    this.assertSameSession(keyring, recipient);
    if (this.entries.get(id) !== entry) throw new VaultError('conflict', '条目已变更，请重新加载');
    if (cache) entry.secret = secret;
    return secret;
  }

  async readCurrentItem(id: string, expectedRecordVersion?: string): Promise<{ summary: ItemSummary; secret: ItemSecret; recordVersion: string }> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    if (this.onDemand) {
      const entry = await this.verifiedEntry(id);
      if (expectedRecordVersion !== undefined && entry.container.record_version_id !== expectedRecordVersion) {
        throw new VaultError('conflict', '条目已变化，请重新选择');
      }
      return { summary: entry.summary, secret: entry.secret, recordVersion: entry.container.record_version_id };
    }
    const stored = await this.storage.readContainer(keyring.generation_id, id);
    this.assertSameSession(keyring, recipient);
    assertGeneration(stored.value, keyring);
    if (expectedRecordVersion !== undefined && stored.value.record_version_id !== expectedRecordVersion) {
      throw new VaultError('conflict', '条目已变化，请重新选择');
    }
    const item = await openItemRecord(stored.value, recipient);
    this.assertSameSession(keyring, recipient);
    return { ...item, recordVersion: stored.value.record_version_id };
  }

  async createItem(input: ItemInput): Promise<ItemSummary> {
    this.activeRecipient();
    return this.save(buildSummary(newUuid(), input), buildSecret(input), { ifNoneMatch: '*' });
  }

  recordVersion(id: string): string | undefined {
    return this.entries.get(id)?.container.record_version_id;
  }

  async updateItem(id: string, input: ItemInput): Promise<ItemSummary> {
    const { entry, summary, secret } = await this.updateInput(id, input);
    return this.save(summary, secret, { ifMatch: entry.etag });
  }

  async prepareUpdate(id: string, input: ItemInput, expectedVersion: string): Promise<{
    record: ItemContainer; conditions: WriteConditions;
  }> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const { entry, summary, secret } = await this.updateInput(id, input, expectedVersion);
    this.assertSameSession(keyring, recipient);
    const record = await sealRecord(keyring, summary, secret);
    this.assertSameSession(keyring, recipient);
    return {
      record,
      conditions: { ifMatch: entry.etag },
    };
  }

  private async updateInput(id: string, input: ItemInput, expectedVersion?: string) {
    const entry = await this.ensureEntry(id);
    if (entry.summary.type !== input.type) throw new VaultError('invalid_envelope', '不能修改条目类型');
    if (expectedVersion && expectedVersion !== entry.container.record_version_id) {
      throw new VaultError('conflict', '条目已修改，请重新确认');
    }
    return { entry, summary: buildSummary(id, input, entry.summary), secret: buildSecret(input) };
  }

  async updateSummary(id: string, patch: SummaryPatch): Promise<ItemSummary> {
    const entry = await this.ensureEntry(id);
    return this.patchSummary(entry, patch);
  }

  private async patchSummary(entry: CacheEntry, patch: SummaryPatch): Promise<ItemSummary> {
    const keyring = this.keyring;
    const recipient = this.activeRecipient();
    const summary: ItemSummary = {
      ...entry.summary,
      ...patch,
      name: patch.name ? normalizeName(patch.name) : entry.summary.name,
      tag: patch.tag !== undefined ? normalizeTag(patch.tag) : entry.summary.tag,
      updated_at: new Date().toISOString(),
    };
    const secret = entry.secret ?? await openItemSecret(entry.container, recipient, entry.summary.type);
    this.assertSameSession(keyring, recipient);
    return this.save(summary, secret, { ifMatch: entry.etag }, {
      cacheSecret: entry.secret !== undefined,
      releaseStagingSlot: summary.deleted && !entry.summary.deleted,
    });
  }

  async toggleFavorite(id: string): Promise<ItemSummary> {
    const entry = await this.ensureEntry(id);
    return this.patchSummary(entry, { favorite: !entry.summary.favorite });
  }

  async setDeleted(id: string, deleted: boolean): Promise<ItemSummary> {
    return this.updateSummary(id, { deleted });
  }

  async permanentDelete(id: string): Promise<{ cleanupPending: boolean }> {
    const entry = await this.ensureEntry(id);
    this.activeRecipient();
    try {
      const result = await this.storage.deleteActiveContainer(this.currentGeneration, id, entry.etag);
      if (this.onDemand && entry.summary.type === 'article') {
        try {
          localStorage.removeItem(markerName(entry.container));
        } catch {
          // Local markers are optional and cannot match a replacement record.
        }
      }
      this.entries.delete(id);
      return result;
    } catch (error) {
      this.handleWriteError(error);
    }
  }

  async listHistory(id: string): Promise<HistoryEntry[]> {
    this.activeRecipient();
    if (this.onDemand) return this.withVerifiedEntry(id, () => this.historyEntries(id));
    return this.historyEntries(id);
  }

  private async historyEntries(id: string): Promise<HistoryEntry[]> {
    const versions = (await this.storage.listContainerVersions(this.currentGeneration, id))
      .filter((version) => !version.is_delete_marker)
      .sort((left, right) => right.version - left.version);
    return versions.map((version) => {
      const metadataTime = Date.parse(version.metadata?.updated_at ?? '');
      return { version: version.version, created_at: Number.isFinite(metadataTime) ? metadataTime : version.created_at, size: version.size };
    });
  }

  async readHistoryVersion(id: string, version: number): Promise<HistoryVersionView> {
    if (this.onDemand) return this.withVerifiedEntry(id, (current) => {
      if (version === current.version) {
        return Promise.resolve({ version, summary: current.summary, secret: current.secret });
      }
      return this.historyVersion(id, version);
    });
    return this.historyVersion(id, version);
  }

  private async historyVersion(id: string, version: number): Promise<HistoryVersionView> {
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const stored = await this.storage.readContainer(keyring.generation_id, id, version);
    this.assertSameSession(keyring, recipient);
    if (this.onDemand && stored.version !== version) throw new VaultError('conflict', '条目已变更，请重新加载');
    assertGeneration(stored.value, keyring);
    const entry = await openItemRecord(stored.value, recipient);
    this.assertSameSession(keyring, recipient);
    return { version, ...entry };
  }

  lock(): void {
    this.recipient = null;
    this.entries.clear();
    this.unidentified.clear();
    this.issues = [];
  }

  protected useGeneration(pointer: StoredPointer, keyring: Keyring, recipient: CryptoKey): void {
    this.pointer = pointer;
    this.keyring = keyring;
    if (!this.isLocked) this.recipient = recipient;
    this.entries.clear();
    this.unidentified.clear();
    this.issues = [];
  }

  protected activeRecipient(): CryptoKey {
    if (!this.recipient) throw new VaultError('locked', '保险箱已锁定');
    if (this.uncertain) throw new VaultError('uncertain_state', '保险箱状态不确定，请重新加载确认');
    return this.recipient;
  }

  private assertSameSession(keyring: Keyring, recipient: CryptoKey): void {
    if (this.activeRecipient() !== recipient || this.keyring !== keyring) {
      throw new VaultError('conflict', '保险箱代际已变更，请重新加载');
    }
  }

  private assertSnapshot(id: string, snapshot: Snapshot): void {
    this.activeRecipient();
    if ((this.entries.get(id) ?? this.unidentified.get(id)) !== snapshot) {
      throw new VaultError('conflict', '条目已变更，请重新加载');
    }
  }

  private assertSummary(entry: CacheEntry, verified: ItemSummary): void {
    if (canonicalJson(verified) !== canonicalJson(entry.summary)) {
      throw new VaultError('conflict', '条目已变更，请重新加载');
    }
  }

  private async withCurrentRecord<T>(id: string, snapshot: Snapshot, read: (record: ItemContainer) => Promise<T>): Promise<T> {
    const generation = this.currentGeneration;
    const before = await this.storage.requireActivePointer(generation);
    const stored = await this.storage.readContainer(generation, id);
    this.assertSnapshot(id, snapshot);
    assertGeneration(stored.value, this.keyring);
    if (stored.version !== snapshot.version || stored.etag !== snapshot.etag
      || canonicalJson(stored.value) !== canonicalJson(snapshot.container)) {
      throw new VaultError('conflict', '条目已变更，请重新加载');
    }
    const result = await read(stored.value);
    const after = await this.storage.requireActivePointer(generation);
    this.assertSnapshot(id, snapshot);
    if (before.version !== after.version) throw new VaultError('conflict', '条目已变更，请重新加载');
    return result;
  }

  private async withVerifiedEntry<T>(id: string, read: (entry: CacheEntry & { secret: ItemSecret }) => Promise<T>): Promise<T> {
    const recipient = this.activeRecipient();
    const entry = this.entries.get(id);
    if (!entry) throw new VaultError('conflict', '条目已变更，请重新加载');
    return this.withCurrentRecord(id, entry, async (container) => {
      const verified = await openItemRecord(container, recipient);
      this.assertSnapshot(id, entry);
      this.assertSummary(entry, verified.summary);
      // Keep the authenticated secret local to this operation.
      return read({ ...entry, ...verified });
    });
  }

  private async verifiedEntry(id: string) {
    return this.withVerifiedEntry(id, async (entry) => entry);
  }

  private async ensureEntry(id: string): Promise<CacheEntry> {
    if (this.onDemand) return this.verifiedEntry(id);
    const recipient = this.activeRecipient();
    const keyring = this.keyring;
    const cached = this.entries.get(id);
    if (cached) return cached;
    const stored = await this.storage.readContainer(keyring.generation_id, id);
    assertGeneration(stored.value, keyring);
    const summary = await openItemSummary(stored.value, recipient);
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
      if (this.onDemand && summary.type === 'article') await rememberArticle(recipient, container);
      if (this.recipient === recipient && this.keyring === keyring) {
        this.entries.set(summary.id, { summary, container, ...written, ...(cacheSecret && !this.onDemand ? { secret } : {}) });
      }
      return summary;
    } catch (error) {
      return this.handleWriteError(error);
    }
  }

  protected handleWriteError(error: unknown): never {
    if (error instanceof VaultError && error.code === 'uncertain_state') this.uncertain = true;
    throw error;
  }
}

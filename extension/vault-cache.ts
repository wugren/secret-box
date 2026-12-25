import { assertGeneration, parseKeyring, parseRecord, verifyPublicKeyFingerprint } from '../shared/vault/crypto';
import { VaultError } from '../shared/vault/errors';
import { parsePointer } from '../shared/vault/storage';
import type { PointerHead, VaultStorage } from '../shared/vault/storage';
import type { ItemContainer, Keyring, Pointer, StoredPointer } from '../shared/vault/types';
import { createCachedVaultStorage } from './cached-vault-storage';

export interface VaultCacheVersion {
  version: number;
  etag: string;
  objId?: string;
}

export interface CachedVaultPointer {
  head: VaultCacheVersion & { objId: string };
  value: Pointer;
}

export interface CachedVaultKeyring {
  head: VaultCacheVersion;
  value: Keyring;
}

export interface CachedVaultItem {
  id: string;
  head: VaultCacheVersion;
  container: ItemContainer;
}

export interface VaultCacheSnapshot {
  schema: 1;
  bindingId: string;
  generation: string;
  pointer: CachedVaultPointer;
  keyring: CachedVaultKeyring;
  items: CachedVaultItem[];
  savedAt: number;
}

export interface VaultCachePersistence {
  load(bindingId: string): Promise<unknown>;
  save(snapshot: VaultCacheSnapshot): Promise<void>;
  clear(bindingId: string): Promise<void>;
}

export interface VaultCacheOptions {
  bindingId: string;
  bucketId: string;
  persistence: VaultCachePersistence;
  now?: () => number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const ITEM_PREFIX_RE = /^generations\/([^/]+)\/items\/([^/]+)\.json$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseVersion(raw: unknown, requireObjId: boolean): VaultCacheVersion | undefined {
  if (!isRecord(raw)) return undefined;
  const { version, etag, objId } = raw;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) return undefined;
  if (typeof etag !== 'string' || !etag) return undefined;
  if (objId !== undefined && (typeof objId !== 'string' || !objId)) return undefined;
  if (requireObjId && typeof objId !== 'string') return undefined;
  return objId === undefined ? { version, etag } : { version, etag, objId };
}

function parseItem(raw: unknown, generation: string, keyring: Keyring): CachedVaultItem | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !UUID_RE.test(raw.id)) return undefined;
  const head = parseVersion(raw.head, false);
  if (!head) return undefined;
  let container: ItemContainer;
  try {
    container = parseRecord(raw.container);
    if (container.container_version !== 2 || container.metadata.type !== 'password' || container.metadata.deleted) return undefined;
    if (container.item_id !== raw.id || container.generation_id !== generation) return undefined;
    assertGeneration(container, keyring);
  } catch {
    return undefined;
  }
  return { id: raw.id, head, container };
}

export function parseVaultCacheSnapshot(raw: unknown, bindingId: string): VaultCacheSnapshot | undefined {
  if (!isRecord(raw) || raw.schema !== 1 || raw.bindingId !== bindingId) return undefined;
  if (typeof raw.generation !== 'string' || !UUID_RE.test(raw.generation)) return undefined;
  if (typeof raw.savedAt !== 'number' || !Number.isFinite(raw.savedAt) || raw.savedAt < 0) return undefined;
  if (!isRecord(raw.pointer) || !isRecord(raw.keyring) || !Array.isArray(raw.items)) return undefined;
  const pointerHead = parseVersion(raw.pointer.head, true);
  if (!pointerHead || typeof pointerHead.objId !== 'string') return undefined;
  let pointer: Pointer;
  try {
    pointer = parsePointer(raw.pointer.value);
  } catch {
    return undefined;
  }
  if (pointer.generation !== raw.generation) return undefined;
  const keyringHead = parseVersion(raw.keyring.head, false);
  let keyring: Keyring;
  try {
    keyring = parseKeyring(raw.keyring.value);
  } catch {
    return undefined;
  }
  if (!keyringHead || keyring.generation_id !== raw.generation) return undefined;
  const items: CachedVaultItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw.items) {
    const item = parseItem(entry, raw.generation, keyring);
    if (!item || seen.has(item.id)) return undefined;
    seen.add(item.id);
    items.push(item);
  }
  return {
    schema: 1,
    bindingId,
    generation: raw.generation,
    pointer: { head: { ...pointerHead, objId: pointerHead.objId }, value: pointer },
    keyring: { head: keyringHead, value: keyring },
    items,
    savedAt: raw.savedAt,
  };
}

export function pointerHeadOf(pointer: StoredPointer): PointerHead {
  return { version: pointer.version, etag: pointer.etag, objId: pointer.objId };
}

function samePointer(left: { version: number; etag: string; objId: string }, right: PointerHead): boolean {
  return left.version === right.version && left.etag === right.etag && left.objId === right.objId;
}

function itemIdFromKey(key: string, generation: string): string | undefined {
  const match = ITEM_PREFIX_RE.exec(key);
  if (!match || match[1] !== generation || !UUID_RE.test(match[2])) return undefined;
  return match[2];
}

export class VaultCache {
  private readonly bindingId: string;
  private readonly bucketId: string;
  private readonly persistence: VaultCachePersistence;
  private readonly clock: () => number;
  private snapshotValue: VaultCacheSnapshot | undefined;
  private loading: Promise<void> | undefined;
  private installSeq = 0;
  private cachedStorage: VaultStorage | undefined;

  constructor(options: VaultCacheOptions) {
    this.bindingId = options.bindingId;
    this.bucketId = options.bucketId;
    this.persistence = options.persistence;
    this.clock = options.now ?? Date.now;
  }

  get snapshot(): VaultCacheSnapshot | undefined {
    return this.snapshotValue;
  }

  ready(): Promise<void> {
    this.loading ??= this.load();
    return this.loading;
  }

  private async load(): Promise<void> {
    const start = this.installSeq;
    let raw: unknown;
    try {
      raw = await this.persistence.load(this.bindingId);
    } catch {
      return;
    }
    if (raw === undefined) return;
    const parsed = parseVaultCacheSnapshot(raw, this.bindingId);
    let valid = parsed;
    if (valid) {
      try {
        await verifyPublicKeyFingerprint(valid.keyring.value);
      } catch {
        valid = undefined;
      }
    }
    if (!valid) {
      await this.persistence.clear(this.bindingId).catch(() => undefined);
      return;
    }
    if (this.snapshotValue || start !== this.installSeq) return;
    this.snapshotValue = valid;
    this.installSeq += 1;
  }

  storage(): VaultStorage {
    this.cachedStorage ??= createCachedVaultStorage(this.bucketId, () => this.snapshotValue);
    return this.cachedStorage;
  }

  private install(next: VaultCacheSnapshot, startSeq: number): boolean {
    if (next.bindingId !== this.bindingId) return false;
    const current = this.snapshotValue;
    if (current) {
      if (next.generation === current.generation) {
        if (next.pointer.head.objId === current.pointer.head.objId &&
            next.pointer.head.version < current.pointer.head.version) return false;
      } else if (startSeq !== this.installSeq) {
        return false;
      }
    } else if (startSeq !== this.installSeq) {
      return false;
    }
    this.snapshotValue = next;
    this.installSeq += 1;
    return true;
  }

  private async persist(snapshot: VaultCacheSnapshot): Promise<void> {
    await this.persistence.save(snapshot).catch(() => undefined);
  }

  async refreshOnline(storage: VaultStorage): Promise<VaultCacheSnapshot | null> {
    await this.ready();
    const start = this.installSeq;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pointer = await storage.readPointer();
      if (!pointer) {
        await this.invalidate();
        return null;
      }
      const generation = pointer.value.generation;
      const keyring = await storage.readKeyring(generation);
      if (keyring.value.generation_id !== generation) {
        throw new VaultError('invalid_envelope', 'keyring 代际与指针不匹配');
      }
      await verifyPublicKeyFingerprint(keyring.value);
      const bindings = await storage.listItemBindings(generation);
      const candidates: Array<{ id: string; version: number }> = [];
      const seen = new Set<string>();
      for (const binding of bindings) {
        const id = itemIdFromKey(binding.key, generation);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        candidates.push({ id, version: binding.version });
      }
      const items: CachedVaultItem[] = [];
      for (let offset = 0; offset < candidates.length; offset += 8) {
        const page = await Promise.all(candidates.slice(offset, offset + 8).map(async ({ id, version }) => {
          try {
            const stored = await storage.readContainer(generation, id, version);
            const container = stored.value;
            if (container.container_version !== 2 || container.metadata.type !== 'password' || container.metadata.deleted) {
              return undefined;
            }
            if (container.item_id !== id || container.generation_id !== generation) return undefined;
            assertGeneration(container, keyring.value);
            return {
              id,
              head: { version: stored.version, etag: stored.etag },
              container,
            } satisfies CachedVaultItem;
          } catch (error) {
            if (error instanceof VaultError && (error.code === 'not_found' || error.code === 'invalid_envelope')) {
              return undefined;
            }
            throw error;
          }
        }));
        for (const item of page) if (item) items.push(item);
      }
      const after = await storage.readPointer();
      if (!after || after.value.generation !== generation || !samePointer(pointerHeadOf(pointer), pointerHeadOf(after))) {
        continue;
      }
      const next: VaultCacheSnapshot = {
        schema: 1,
        bindingId: this.bindingId,
        generation,
        pointer: { head: pointerHeadOf(pointer), value: pointer.value },
        keyring: { head: { version: keyring.version, etag: keyring.etag }, value: keyring.value },
        items,
        savedAt: this.clock(),
      };
      const parsed = parseVaultCacheSnapshot(next, this.bindingId);
      if (!parsed) throw new VaultError('invalid_envelope', '本地缓存数据校验失败');
      if (!this.install(parsed, start)) return this.snapshotValue ?? null;
      await this.persist(parsed);
      return parsed;
    }
    throw new VaultError('conflict', '保险箱列表正在更新，请重试');
  }

  async applyWrite(record: ItemContainer, written: { version: number; etag: string; pointer?: PointerHead }): Promise<boolean> {
    await this.ready();
    const current = this.snapshotValue;
    if (!current || !written.pointer || current.generation !== record.generation_id) return false;
    if (record.container_version !== 2 || record.metadata.type !== 'password' || record.metadata.deleted) return false;
    if (written.pointer.objId !== current.pointer.head.objId) return false;
    if (written.pointer.version !== current.pointer.head.version + 1) return false;
    const item: CachedVaultItem = {
      id: record.item_id,
      head: { version: written.version, etag: written.etag },
      container: record,
    };
    const next: VaultCacheSnapshot = {
      ...current,
      pointer: {
        head: { version: written.pointer.version, etag: written.pointer.etag, objId: written.pointer.objId },
        value: current.pointer.value,
      },
      items: current.items.filter((entry) => entry.id !== record.item_id).concat(item),
      savedAt: this.clock(),
    };
    const parsed = parseVaultCacheSnapshot(next, this.bindingId);
    if (!parsed) return false;
    const start = this.installSeq;
    if (!this.install(parsed, start)) return false;
    await this.persist(parsed);
    return true;
  }

  async invalidate(): Promise<void> {
    this.snapshotValue = undefined;
    this.installSeq += 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.persistence.clear(this.bindingId);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('本地密文缓存清除失败');
  }
}

import { isNotFoundError, storageError, VaultError } from './errors';
import { newUuid, parseKeyring, parseRecord } from './crypto';
import type {
  ItemContainer, Keyring, LockedItemDirectory, LockedPasswordItem, PasswordMetadata, Pointer, StagedGeneration,
  StoredObject, StoredPointer,
} from './types';
import type { buckyos } from 'buckyos';

type VaultBucketClient = Pick<
  ReturnType<typeof buckyos.getBucketClient>,
  'batch' | 'delete' | 'fetchObject' | 'head' | 'listObjects' | 'listVersions' | 'putBytes'
>;

type BucketBinding = Awaited<ReturnType<VaultBucketClient['listObjects']>>['items'][number];
type BucketPutResult = Awaited<ReturnType<VaultBucketClient['putBytes']>>;
type BucketOperation = Parameters<VaultBucketClient['batch']>[1][number];
type PutOperation = Extract<BucketOperation, { op: 'put' }>;
type StagedObject = BucketPutResult & { key: string };
type ListedPassword = { metadata: PasswordMetadata; recordVersion: string };

export interface WriteConditions {
  ifMatch?: string;
  ifNoneMatch?: string;
  ifVersion?: number;
}

export interface PointerHead {
  version: number;
  etag: string;
  objId: string;
}

const POINTER_KEY = 'current.json';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STAGING_TTL_MS = 60 * 60 * 1000;
const GENERATION_IDLE_MS = 24 * 60 * 60 * 1000;
const MAX_EXACT_PURGE_VERSIONS = 98; // A 100-operation Bucket batch also advances the pointer.
const DIRECTORY_REFERENCE = 'locked_directory_ref';
const PASSWORD_FORMAT = 'password_format';
const PASSWORD_LISTING = 'password_listing';
const PASSWORD_LISTING_LIMIT = 1600; // Leave space in the Bucket binding's 2 KiB metadata budget.
const MISSING_OBJECT_BYTES = Symbol('missing_object_bytes');

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertUuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new VaultError('invalid_envelope', `${label} 不是合法 UUID`);
  }
  return value;
}

function assertTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new VaultError('invalid_envelope', `${label} 时间戳不正确`);
  }
  return value;
}

export function parsePointer(value: unknown): Pointer {
  if (!isRecord(value) || value.format !== 'secret-vault-pointer' || value.pointer_version !== 1) {
    throw new VaultError('invalid_envelope', '保险箱指针格式或版本不受支持');
  }
  const directory: LockedItemDirectory = {};
  if (isRecord(value.lockedDirectory)) {
    for (const [id, item] of Object.entries(value.lockedDirectory)) {
      if (UUID_RE.test(id) && isRecord(item) && typeof item.name === 'string' && item.name.trim() &&
          typeof item.objId === 'string' && item.objId) {
        directory[id] = { name: item.name, objId: item.objId };
      }
    }
  }
  return {
    format: 'secret-vault-pointer',
    pointer_version: 1,
    generation: assertUuid(value.generation, '指针代际'),
    updated_at: assertTimestamp(value.updated_at, '指针 updated_at'),
    ...(Object.keys(directory).length ? { lockedDirectory: directory } : {}),
  };
}

function pathForGeneration(generation: string): string {
  return `generations/${generation}`;
}

function keyringKey(generation: string): string {
  return `${pathForGeneration(generation)}/keyring.json`;
}

function itemKey(generation: string, item_id: string): string {
  return `${pathForGeneration(generation)}/items/${item_id}.json`;
}

function itemPrefix(generation: string): string {
  return `${pathForGeneration(generation)}/items/`;
}

function purgePrefix(generation: string): string {
  return `${pathForGeneration(generation)}/purges/`;
}

function retirementKey(generation: string): string {
  return `retired/${generation}.json`;
}

function conditions(options?: WriteConditions): {
  if_match?: string;
  if_none_match?: string;
  if_version?: number;
} {
  return {
    ...(options?.ifMatch ? { if_match: options.ifMatch } : {}),
    ...(options?.ifNoneMatch ? { if_none_match: options.ifNoneMatch } : {}),
    ...(options?.ifVersion !== undefined ? { if_version: options.ifVersion } : {}),
  };
}

function itemIdFromKey(key: string): string {
  const filename = key.split('/').pop() ?? '';
  return filename.endsWith('.json') ? filename.slice(0, -5) : filename;
}

function itemBindingMetadata(container: ItemContainer): Record<string, string> {
  const metadata: Record<string, string> = { updated_at: container.updated_at };
  if (container.container_version === 2) {
    const { name, account, tag, deleted } = container.metadata;
    const listing = JSON.stringify({ name, account, tag, deleted });
    metadata[PASSWORD_FORMAT] = '2';
    if (new TextEncoder().encode(listing).byteLength <= PASSWORD_LISTING_LIMIT) metadata[PASSWORD_LISTING] = listing;
  }
  return metadata;
}

function parsePasswordListing(value: string | undefined) {
  if (value === undefined) return undefined;
  let row: unknown;
  try { row = JSON.parse(value) as unknown; } catch { return undefined; }
  if (!isRecord(row) || typeof row.name !== 'string' || !row.name || typeof row.account !== 'string' ||
      typeof row.tag !== 'string' || typeof row.deleted !== 'boolean') return undefined;
  return { name: row.name, account: row.account, tag: row.tag, deleted: row.deleted };
}

export class VaultStorage {
  readonly bucketId: string;
  private readonly client: VaultBucketClient;

  constructor(bucketId: string, client: VaultBucketClient) {
    this.bucketId = bucketId;
    this.client = client;
  }

  private async readJson<T>(key: string, version?: number): Promise<StoredObject<T> & { objId?: string }> {
    try {
      const head = await this.client.head(this.bucketId, key, version);
      let response: Response;
      try {
        response = await this.client.fetchObject(this.bucketId, key, { version: version ?? head.binding.version });
      } catch (error) {
        if (isNotFoundError(error)) throw new VaultError('not_found', '对象版本已不可读取', MISSING_OBJECT_BYTES);
        throw error;
      }
      if (!response.ok) {
        if (response.status === 404) {
          throw new VaultError('not_found', '对象版本已不可读取', MISSING_OBJECT_BYTES);
        }
        throw new VaultError('storage_unavailable', `读取失败：HTTP ${response.status}`);
      }
      const text = await response.text();
      let value: T;
      try {
        value = JSON.parse(text) as T;
      } catch (error) {
        throw new VaultError('invalid_envelope', '对象不是合法 JSON', error);
      }
      return { value, version: head.binding.version, etag: head.binding.etag, objId: head.binding.obj_id };
    } catch (error) {
      if (error instanceof VaultError) {
        throw error;
      }
      throw storageError(error);
    }
  }

  private async writeJson(
    key: string,
    value: unknown,
    options?: WriteConditions,
  ): Promise<BucketPutResult> {
    try {
      return await this.client.putBytes(this.bucketId, key, JSON.stringify(value), {
        contentType: 'application/json',
        ...conditions(options),
      });
    } catch (error) {
      throw storageError(error);
    }
  }

  async readPointer(): Promise<StoredPointer | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const stored = await this.readJson<unknown>(POINTER_KEY);
        if (!stored.objId) throw new VaultError('invalid_envelope', '活动指针缺少对象 ID');
        return { ...stored, value: parsePointer(stored.value), objId: stored.objId };
      } catch (error) {
        if (error instanceof VaultError && error.code === 'not_found') {
          if (error.cause === MISSING_OBJECT_BYTES) continue;
          const cause = error.cause as { code?: unknown } | undefined;
          if (cause?.code === 'no_such_key') return null;
          throw new VaultError('storage_unavailable', '无法读取保险箱指针', error);
        }
        throw storageError(error);
      }
    }
    throw new VaultError('conflict', '活动指针正在更新，请重试');
  }

  async readPointerHead(): Promise<PointerHead | null> {
    try {
      const { binding } = await this.client.head(this.bucketId, POINTER_KEY);
      if (!binding.obj_id) throw new VaultError('invalid_envelope', '活动指针缺少对象 ID');
      return { version: binding.version, etag: binding.etag, objId: binding.obj_id };
    } catch (error) {
      if (error instanceof VaultError) throw error;
      if (isNotFoundError(error)) return null;
      throw storageError(error);
    }
  }

  async publishPointer(pointer: Pointer, generation: StagedGeneration, previous?: StoredPointer): Promise<StoredPointer> {
    const staged = await this.stageJson(pointer);
    const publication: PutOperation = previous
      ? this.pointerPut(previous, staged.obj_id)
      : { op: 'put', key: POINTER_KEY, obj_id: staged.obj_id, content_type: 'application/json', if_none_match: '*' };
    const retirement: BucketOperation[] = previous ? [
      { op: 'delete', key: POINTER_KEY, version: previous.version },
      { op: 'put', key: retirementKey(previous.value.generation), obj_id: generation.objId, content_type: 'application/json', if_none_match: '*' },
    ] : [];
    const results = await this.commit([
      publication,
      ...this.generationGuard(generation),
      ...retirement,
      { op: 'delete', key: staged.key, version: staged.version },
    ], staged);
    const binding = results[0];
    if (binding?.op !== 'put') throw new VaultError('uncertain_state', '无法确认活动指针切换结果');
    return { value: pointer, version: binding.version, etag: binding.etag, objId: staged.obj_id };
  }

  async readKeyring(generation: string): Promise<StoredObject<Keyring>> {
    const stored = await this.readJson<unknown>(keyringKey(generation));
    const value = parseKeyring(stored.value);
    if (value.generation_id !== generation) throw new VaultError('invalid_envelope', 'keyring 代际与对象键不匹配');
    return { ...stored, value };
  }

  async writeKeyring(keyring: Keyring): Promise<StagedGeneration> {
    const result = await this.writeJson(keyringKey(keyring.generation_id), keyring, { ifNoneMatch: '*' });
    return { value: keyring, version: result.version, etag: result.etag, objId: result.obj_id };
  }

  async listItemBindings(generation: string): Promise<BucketBinding[]> {
    const items: BucketBinding[] = [];
    let startAfter: string | undefined;
    try {
      do {
        const page = await this.client.listObjects(this.bucketId, {
          prefix: itemPrefix(generation),
          start_after: startAfter,
          limit: 1000,
        });
        items.push(...page.items);
        startAfter = page.next_start_after;
      } while (startAfter);
    } catch (error) {
      throw storageError(error);
    }
    return items.filter((item) => !item.is_delete_marker && item.key.endsWith('.json'));
  }

  async listLockedPasswordItems(): Promise<LockedPasswordItem[]> {
    return this.listCurrentPasswordRows(async (binding, id, { generation, lockedDirectory }) => {
      if (binding.metadata?.[PASSWORD_FORMAT] === '2') {
        const listing = parsePasswordListing(binding.metadata[PASSWORD_LISTING]);
        const row = listing ?? (await this.readListedPassword(generation, id, binding.version))?.metadata;
        if (row && !row.deleted) {
          const { name, account, tag } = row;
          return { id, name, account, tag };
        }
        return undefined;
      }
      const legacy = lockedDirectory?.[id];
      if (legacy && (legacy.objId === binding.obj_id || legacy.objId === binding.metadata?.[DIRECTORY_REFERENCE])) {
        return { id, name: legacy.name };
      }
      return undefined;
    });
  }

  async listPasswordMetadata(): Promise<ListedPassword[]> {
    return this.listCurrentPasswordRows(async ({ version }, id, { generation }) => {
      const row = await this.readListedPassword(generation, id, version);
      return row?.metadata.deleted ? undefined : row;
    });
  }

  private async readListedPassword(generation: string, id: string, version: number): Promise<ListedPassword | undefined> {
    try {
      const { value } = await this.readContainer(generation, id, version);
      return value.container_version === 2
        ? { metadata: value.metadata, recordVersion: value.record_version_id }
        : undefined;
    } catch (error) {
      if (!(error instanceof VaultError) || !['not_found', 'invalid_envelope'].includes(error.code)) throw error;
      return undefined;
    }
  }

  private async listCurrentPasswordRows<T>(
    readRow: (binding: BucketBinding, id: string, pointer: Pointer) => Promise<T | undefined>,
  ): Promise<T[]> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pointer = await this.readPointer();
      if (!pointer) return [];
      const bindings = (await this.listItemBindings(pointer.value.generation))
        .sort((left, right) => right.version - left.version);
      const items: T[] = [];
      for (let offset = 0; offset < bindings.length; offset += 8) {
        const page = await Promise.all(bindings.slice(offset, offset + 8).map((binding) => {
          const id = itemIdFromBinding(binding);
          return UUID_RE.test(id) ? readRow(binding, id, pointer.value) : undefined;
        }));
        for (const item of page) if (item !== undefined) items.push(item);
      }
      const current = await this.readPointer();
      if (current?.version !== pointer.version || current.objId !== pointer.objId) continue;
      return items;
    }
    throw new VaultError('conflict', '保险箱列表正在更新，请重试');
  }

  async readContainer(generation: string, item_id: string, version?: number): Promise<StoredObject<ItemContainer>> {
    const stored = await this.readJson<unknown>(itemKey(generation, item_id), version);
    const value = parseRecord(stored.value);
    if (value.generation_id !== generation || value.item_id !== item_id) {
      throw new VaultError('invalid_envelope', '条目代际或标识与对象键不匹配');
    }
    return { ...stored, value };
  }

  async writeStagedContainer(
    generation: StagedGeneration,
    container: ItemContainer,
    options: WriteConditions,
  ): Promise<{ generation: StagedGeneration; version: number }> {
    const staged = await this.stageJson(container);
    const results = await this.commit([
      ...this.generationGuard(generation),
      {
        op: 'put', key: itemKey(generation.value.generation_id, container.item_id), obj_id: staged.obj_id,
        content_type: 'application/json', metadata: itemBindingMetadata(container), ...conditions(options),
      },
      { op: 'delete', key: staged.key, version: staged.version },
    ], staged);
    const [keyring, , item] = results;
    if (keyring?.op !== 'put' || item?.op !== 'put') {
      throw new VaultError('uncertain_state', '无法确认暂存代际的写入结果');
    }
    return {
      generation: { ...generation, version: keyring.version, etag: keyring.etag },
      version: item.version,
    };
  }

  async requireActivePointer(generation: string): Promise<StoredPointer> {
    const current = await this.readPointer();
    if (current?.value.generation !== generation) {
      throw new VaultError('conflict', '保险箱代际已变更，请重新加载并解锁');
    }
    return current;
  }

  async writeActiveContainer(
    generation: string,
    container: ItemContainer,
    options: WriteConditions,
    releaseStagingSlot = false,
    beforeCommit?: () => Promise<void>,
  ): Promise<{ version: number; etag: string; pointer?: PointerHead }> {
    const pointer = await this.requireActivePointer(generation);
    await beforeCommit?.();
    const staged = await this.stageJson(container);
    const key = itemKey(generation, container.item_id);
    try {
      await beforeCommit?.();
    } catch (error) {
      await this.discardStage(staged);
      throw error;
    }

    const release = this.releaseStage(staged);
    try {
      const results = await this.commit([
        ...(releaseStagingSlot ? [release] : []),
        ...this.advancePointer(pointer),
        {
          op: 'put', key, obj_id: staged.obj_id, content_type: 'application/json',
          metadata: itemBindingMetadata(container), ...conditions(options),
        },
        ...(releaseStagingSlot ? [] : [release]),
      ], staged);
      const pointerResult = results[releaseStagingSlot ? 1 : 0];
      const item = results[releaseStagingSlot ? 3 : 2];
      if (item?.op === 'put') {
        return {
          version: item.version, etag: item.etag,
          ...(pointerResult?.op === 'put'
            ? { pointer: { version: pointerResult.version, etag: pointerResult.etag, objId: pointer.objId } }
            : {}),
        };
      }
    } catch (error) {
      if (!(error instanceof VaultError) || error.code !== 'uncertain_state') throw error;
    }
    try {
      const written = await this.readContainer(generation, container.item_id);
      if (written.value.record_version_id === container.record_version_id) return written;
    } catch (error) {
      throw new VaultError('uncertain_state', '条目提交结果不确定，请重新加载确认', error);
    }
    throw new VaultError('uncertain_state', '条目提交结果不确定，请重新加载确认');
  }

  async deleteActiveContainer(generation: string, item_id: string, etag: string): Promise<{ cleanupPending: boolean }> {
    const pointer = await this.requireActivePointer(generation);
    const key = itemKey(generation, item_id);
    const versions = (await this.listContainerVersions(generation, item_id)).sort((a, b) => a.version - b.version);
    const current = versions.at(-1);
    if (!current?.is_current || current.is_delete_marker || current.etag !== etag || !current.obj_id) {
      throw new VaultError('conflict', '条目版本已变更，请重新加载');
    }
    const receipt = versions.length > MAX_EXACT_PURGE_VERSIONS ? `${purgePrefix(generation)}${item_id}.json` : undefined;
    const exactDeletes: BucketOperation[] = (receipt ? versions.slice(0, 2) : versions).map((row) => ({
      op: 'delete', key, version: row.version, ...(row.is_current ? { if_match: etag } : {}),
    }));
    const deferredDelete: BucketOperation[] = receipt ? [
      { op: 'put', key: receipt, obj_id: current.obj_id, content_type: 'application/json', if_none_match: '*' },
      { op: 'delete', key, if_match: etag },
    ] : [];
    try {
      await this.commit([
        ...exactDeletes,
        ...this.advancePointer(pointer),
        ...deferredDelete,
      ]);
    } catch (error) {
      if (!(error instanceof VaultError) || error.code !== 'uncertain_state') throw error;
      let hasReceipt = false;
      try {
        if (receipt) {
          hasReceipt = await this.client.head(this.bucketId, receipt).then(() => true, (error: unknown) => {
            if (isNotFoundError(error)) return false;
            throw error;
          });
        }
        if (!hasReceipt) {
          await this.requireActivePointer(generation);
          const remaining = await this.listContainerVersions(generation, item_id);
          await this.requireActivePointer(generation);
          if (!remaining.length) return { cleanupPending: false };
        }
      } catch (readError) {
        throw new VaultError('uncertain_state', '删除结果不确定，请重新加载确认', readError);
      }
      if (!hasReceipt) throw new VaultError('uncertain_state', '删除结果不确定，请重新加载确认', error);
    }
    if (receipt) {
      try {
        await this.purgeItem(generation, item_id, receipt);
      } catch {
        return { cleanupPending: true };
      }
    }
    return { cleanupPending: false };
  }

  private pointerPut(previous: StoredPointer, objId = previous.objId): PutOperation {
    return { op: 'put', key: POINTER_KEY, obj_id: objId, content_type: 'application/json', if_version: previous.version };
  }

  private advancePointer(previous: StoredPointer): [PutOperation, BucketOperation] {
    return [
      this.pointerPut(previous),
      { op: 'delete', key: POINTER_KEY, version: previous.version },
    ];
  }

  private generationGuard(generation: StagedGeneration): [PutOperation, BucketOperation] {
    const key = keyringKey(generation.value.generation_id);
    return [
      { op: 'put', key, obj_id: generation.objId, content_type: 'application/json', if_version: generation.version },
      { op: 'delete', key, version: generation.version },
    ];
  }

  private async stageJson(value: unknown): Promise<StagedObject> {
    const key = `staging/${newUuid()}.json`;
    try {
      const put = await this.client.putBytes(this.bucketId, key, JSON.stringify(value), {
        if_none_match: '*', contentType: 'application/json', expiresAt: Date.now() + STAGING_TTL_MS,
      });
      return { ...put, key };
    } catch (error) {
      throw storageError(error);
    }
  }

  private releaseStage(staged: StagedObject): BucketOperation {
    return { op: 'delete', key: staged.key, version: staged.version };
  }

  private async discardStage(stage: StagedObject) {
    await this.client.delete(this.bucketId, stage.key, { version: stage.version }).catch(() => undefined);
  }

  private async commit(operations: BucketOperation[], stage?: StagedObject) {
    try {
      return await this.client.batch(this.bucketId, operations);
    } catch (error) {
      const mapped = storageError(error);
      if (mapped.code === 'storage_unavailable') {
        throw new VaultError('uncertain_state', 'BuckyOS 未确认事务结果，请重新加载确认', mapped);
      }
      // The temporary object also has a TTL if deletion is unavailable.
      if (stage) await this.discardStage(stage);
      throw mapped;
    }
  }

  async listContainerVersions(generation: string, item_id: string): Promise<BucketBinding[]> {
    try {
      return await this.client.listVersions(this.bucketId, itemKey(generation, item_id));
    } catch (error) {
      if (isNotFoundError(error)) {
        return [];
      }
      throw storageError(error);
    }
  }

  private async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let startAfter: string | undefined;
    try {
      do {
        const page = await this.client.listObjects(this.bucketId, {
          prefix,
          start_after: startAfter,
          limit: 1000,
        });
        keys.push(...page.items.map((item) => item.key));
        startAfter = page.next_start_after;
      } while (startAfter);
    } catch (error) {
      if (isNotFoundError(error)) return [];
      throw storageError(error);
    }
    return Array.from(new Set(keys));
  }

  private async removeKeyVersions(key: string, onlyDeleted = false): Promise<void> {
    let versions: BucketBinding[];
    try {
      versions = await this.client.listVersions(this.bucketId, key);
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw storageError(error);
    }
    if (onlyDeleted && versions.some((row) => row.is_current && !row.is_delete_marker)) {
      throw new VaultError('conflict', '条目当前仍可见，不能清理其历史版本');
    }
    for (const version of versions.sort((a, b) => a.version - b.version)) {
      try {
        await this.client.delete(this.bucketId, key, { version: version.version });
      } catch (error) {
        if (!isNotFoundError(error)) throw storageError(error);
      }
    }
  }

  private async purgeItem(generation: string, itemId: string, receipt: string): Promise<void> {
    await this.removeKeyVersions(itemKey(generation, itemId), true);
    await this.removeKeyVersions(receipt);
  }

  private async resumePurges(generation: string): Promise<void> {
    for (const receipt of await this.listKeys(purgePrefix(generation))) {
      const itemId = itemIdFromKey(receipt);
      if (UUID_RE.test(itemId)) await this.purgeItem(generation, itemId, receipt);
    }
  }

  async deleteGeneration(generation: string): Promise<void> {
    const active = await this.readPointer();
    if (active?.value.generation === generation) throw new VaultError('conflict', '不能清理活动代际');
    await this.removeKeyVersions(keyringKey(generation));
    await this.resumePurges(generation);
    for (const key of await this.listKeys(`${pathForGeneration(generation)}/`)) {
      await this.removeKeyVersions(key);
    }
  }

  async cleanupRetiredGeneration(generation: string): Promise<void> {
    await this.deleteGeneration(generation);
    await this.removeKeyVersions(retirementKey(generation));
  }

  async resumeCleanup(): Promise<void> {
    const active = await this.readPointer();
    if (!active) return;
    await this.resumePurges(active.value.generation).catch(() => undefined);
    for (const receipt of await this.listKeys('retired/')) {
      const generation = itemIdFromKey(receipt);
      if (UUID_RE.test(generation)) await this.cleanupRetiredGeneration(generation).catch(() => undefined);
    }

    let startAfter: string | undefined;
    const generations = new Set<string>();
    do {
      const page = await this.client.listObjects(this.bucketId, { prefix: 'generations/', delimiter: '/', start_after: startAfter });
      for (const prefix of page.common_prefixes) {
        const generation = prefix.split('/')[1];
        if (UUID_RE.test(generation)) generations.add(generation);
      }
      startAfter = page.next_start_after;
    } while (startAfter);
    for (const generation of generations) {
      if (generation !== active.value.generation) await this.cleanupAbandonedGeneration(generation).catch(() => undefined);
    }
  }

  private async cleanupAbandonedGeneration(generation: string): Promise<void> {
    const active = await this.readPointer();
    if (!active || active.value.generation === generation) return;
    let binding: BucketBinding;
    try {
      binding = (await this.client.head(this.bucketId, keyringKey(generation))).binding;
    } catch (error) {
      if (isNotFoundError(error)) await this.deleteGeneration(generation);
      else throw storageError(error);
      return;
    }
    if (Date.now() - binding.created_at < GENERATION_IDLE_MS) return;
    await this.commit([
      { op: 'delete', key: keyringKey(generation), version: binding.version },
      this.pointerPut(active),
      { op: 'delete', key: POINTER_KEY, version: active.version },
    ]);
    await this.deleteGeneration(generation);
  }
}

export function itemIdFromBinding(binding: BucketBinding): string {
  return itemIdFromKey(binding.key);
}

import { isNotFoundError, storageError, VaultError } from './errors';
import { fromBase64, keywrapAad, secretAad, summaryAad, validateCipherSection } from './crypto';
import type { CipherSection, ItemContainer, Keyring, Pointer, StoredObject } from './types';
import type { VaultBucketClient } from '../buckyos-client';

type BucketBinding = Awaited<ReturnType<VaultBucketClient['listObjects']>>['items'][number];
type BucketPutResult = Awaited<ReturnType<VaultBucketClient['putBytes']>>;

export interface WriteConditions {
  ifMatch?: string;
  ifNoneMatch?: string;
  ifVersion?: number;
}

const POINTER_KEY = 'current.json';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_KDF_ITERATIONS = 100_000;
const MAX_KDF_ITERATIONS = 2_000_000;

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

function assertCipher(section: unknown, expectedAad: string, label: string): CipherSection {
  if (!isRecord(section)) {
    throw new VaultError('invalid_envelope', `${label} 加密段缺失`);
  }
  try {
    validateCipherSection(section as unknown as CipherSection, expectedAad);
  } catch (error) {
    throw new VaultError('invalid_envelope', `${label} 加密段无效`, error);
  }
  return section as unknown as CipherSection;
}

function assertPointer(value: unknown): Pointer {
  if (!isRecord(value) || value.format !== 'secret-vault-pointer' || value.pointer_version !== 1) {
    throw new VaultError('invalid_envelope', '保险箱指针格式或版本不受支持');
  }
  return {
    format: 'secret-vault-pointer',
    pointer_version: 1,
    generation: assertUuid(value.generation, '指针代际'),
    updated_at: assertTimestamp(value.updated_at, '指针 updated_at'),
  };
}

function assertKeyring(value: unknown): Keyring {
  if (!isRecord(value) || value.format !== 'secret-vault-keyring' || value.keyring_version !== 1) {
    throw new VaultError('invalid_envelope', 'keyring 格式或版本不受支持');
  }
  const vault_id = assertUuid(value.vault_id, 'keyring vault_id');
  if (!isRecord(value.kdf) || value.kdf.name !== 'PBKDF2-SHA-256') {
    throw new VaultError('invalid_envelope', 'keyring KDF 不受支持');
  }
  const iterations = value.kdf.iterations;
  if (
    typeof iterations !== 'number'
    || !Number.isInteger(iterations)
    || iterations < MIN_KDF_ITERATIONS
    || iterations > MAX_KDF_ITERATIONS
  ) {
    throw new VaultError('invalid_envelope', 'keyring KDF 迭代次数不正确');
  }
  const salt = value.kdf.salt;
  if (typeof salt !== 'string') {
    throw new VaultError('invalid_envelope', 'keyring salt 缺失');
  }
  let saltBytes: Uint8Array;
  try {
    saltBytes = fromBase64(salt);
  } catch (error) {
    throw new VaultError('invalid_envelope', 'keyring salt 不是合法 base64', error);
  }
  if (saltBytes.length !== 16) {
    throw new VaultError('invalid_envelope', 'keyring salt 长度不正确');
  }
  return {
    format: 'secret-vault-keyring',
    keyring_version: 1,
    vault_id,
    kdf: { name: 'PBKDF2-SHA-256', iterations, salt },
    key_wrap: assertCipher(value.key_wrap, keywrapAad(vault_id), 'keyring key_wrap'),
    created_at: assertTimestamp(value.created_at, 'keyring created_at'),
    updated_at: assertTimestamp(value.updated_at, 'keyring updated_at'),
  };
}

function assertContainer(value: unknown, expectedItemId: string): ItemContainer {
  if (!isRecord(value) || value.format !== 'secret-vault-item' || value.container_version !== 1) {
    throw new VaultError('invalid_envelope', '条目容器格式或版本不受支持');
  }
  const vault_id = assertUuid(value.vault_id, '条目 vault_id');
  const item_id = assertUuid(value.item_id, '条目 item_id');
  if (item_id !== expectedItemId) {
    throw new VaultError('invalid_envelope', '条目 item_id 与对象键不匹配');
  }
  return {
    format: 'secret-vault-item',
    container_version: 1,
    vault_id,
    item_id,
    summary: assertCipher(value.summary, summaryAad(vault_id, item_id), '条目 summary'),
    secret: assertCipher(value.secret, secretAad(vault_id, item_id), '条目 secret'),
    updated_at: assertTimestamp(value.updated_at, '条目 updated_at'),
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

export class VaultStorage {
  readonly bucketId: string;
  private readonly client: VaultBucketClient;

  constructor(bucketId: string, client: VaultBucketClient) {
    this.bucketId = bucketId;
    this.client = client;
  }

  private async readJson<T>(key: string, version?: number): Promise<StoredObject<T>> {
    try {
      const head = await this.client.head(this.bucketId, key, version);
      const response = await this.client.fetchObject(this.bucketId, key, { version: version ?? head.binding.version });
      if (!response.ok) {
        if (response.status === 404) {
          throw new VaultError('not_found', '对象不存在');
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
      return { value, version: head.binding.version, etag: head.binding.etag };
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
    metadata?: Record<string, string>,
  ): Promise<BucketPutResult> {
    try {
      return await this.client.putBytes(this.bucketId, key, JSON.stringify(value), {
        contentType: 'application/json',
        ...(metadata ? { metadata } : {}),
        ...conditions(options),
      });
    } catch (error) {
      throw storageError(error);
    }
  }

  async readPointer(): Promise<StoredObject<Pointer> | null> {
    try {
      const stored = await this.readJson<unknown>(POINTER_KEY);
      return { ...stored, value: assertPointer(stored.value) };
    } catch (error) {
      if (error instanceof VaultError && error.code === 'not_found') {
        const cause = error.cause as { code?: unknown } | undefined;
        if (cause?.code === 'no_such_key') {
          return null;
        }
        throw new VaultError('storage_unavailable', '无法读取保险箱指针', error);
      }
      throw storageError(error);
    }
  }

  async writePointer(pointer: Pointer, options?: WriteConditions): Promise<BucketPutResult> {
    return this.writeJson(POINTER_KEY, pointer, options);
  }

  async readKeyring(generation: string): Promise<StoredObject<Keyring>> {
    const stored = await this.readJson<unknown>(keyringKey(generation));
    return { ...stored, value: assertKeyring(stored.value) };
  }

  async writeKeyring(generation: string, keyring: Keyring): Promise<BucketPutResult> {
    return this.writeJson(keyringKey(generation), keyring, { ifNoneMatch: '*' });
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

  async readContainer(generation: string, item_id: string, version?: number): Promise<StoredObject<ItemContainer>> {
    const stored = await this.readJson<unknown>(itemKey(generation, item_id), version);
    return { ...stored, value: assertContainer(stored.value, item_id) };
  }

  async writeContainer(
    generation: string,
    item_id: string,
    container: ItemContainer,
    options?: WriteConditions,
  ): Promise<BucketPutResult> {
    return this.writeJson(itemKey(generation, item_id), container, options, {
      updated_at: container.updated_at,
    });
  }

  async deleteContainer(generation: string, item_id: string, options?: WriteConditions): Promise<void> {
    try {
      await this.client.delete(this.bucketId, itemKey(generation, item_id), { ifMatch: options?.ifMatch });
    } catch (error) {
      if (isNotFoundError(error)) {
        return;
      }
      throw storageError(error);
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

  async deleteGeneration(generation: string): Promise<void> {
    const prefix = `${pathForGeneration(generation)}/`;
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
      if (isNotFoundError(error)) {
        return;
      }
      throw storageError(error);
    }

    for (const key of Array.from(new Set(keys))) {
      let versions: Awaited<ReturnType<VaultBucketClient['listVersions']>>;
      try {
        versions = await this.client.listVersions(this.bucketId, key);
      } catch (error) {
        if (isNotFoundError(error)) {
          continue;
        }
        throw storageError(error);
      }
      for (const version of versions) {
        try {
          await this.client.delete(this.bucketId, key, { version: version.version });
        } catch (error) {
          if (!isNotFoundError(error)) {
            throw storageError(error);
          }
        }
      }
    }
  }
}

export function itemIdFromBinding(binding: BucketBinding): string {
  return itemIdFromKey(binding.key);
}

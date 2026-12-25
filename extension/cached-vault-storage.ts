import { VaultError } from '../shared/vault/errors';
import { VaultStorage } from '../shared/vault/storage';
import type { VaultCacheSnapshot } from './vault-cache';

type VaultBucketClientLike = ConstructorParameters<typeof VaultStorage>[1];

const POINTER_KEY = 'current.json';

function keyringKey(generation: string) {
  return `generations/${generation}/keyring.json`;
}

function itemPrefix(generation: string) {
  return `generations/${generation}/items/`;
}

function itemKey(generation: string, id: string) {
  return `${itemPrefix(generation)}${id}.json`;
}

function offlineError(message = '当前使用本地缓存，保存或更新需要联网') {
  return new VaultError('storage_unavailable', message);
}

function notFoundError() {
  return new VaultError('not_found', '本地缓存中不存在该对象');
}

function itemIdFromKey(key: string, generation: string): string | undefined {
  const prefix = itemPrefix(generation);
  if (!key.startsWith(prefix) || !key.endsWith('.json')) return undefined;
  return key.slice(prefix.length, -5);
}

export function createCachedVaultStorage(
  bucketId: string,
  readSnapshot: () => VaultCacheSnapshot | undefined,
): VaultStorage {
  function requireSnapshot(): VaultCacheSnapshot {
    const snapshot = readSnapshot();
    if (!snapshot) throw offlineError('本地缓存不可用，请联网后重试');
    return snapshot;
  }

  function valueFor(key: string): { value: unknown; version: number; etag: string; objId?: string } {
    const snapshot = requireSnapshot();
    if (key === POINTER_KEY) {
      return { value: snapshot.pointer.value, version: snapshot.pointer.head.version,
        etag: snapshot.pointer.head.etag, objId: snapshot.pointer.head.objId };
    }
    if (key === keyringKey(snapshot.generation)) {
      return { value: snapshot.keyring.value, version: snapshot.keyring.head.version,
        etag: snapshot.keyring.head.etag, objId: snapshot.keyring.head.objId };
    }
    const id = itemIdFromKey(key, snapshot.generation);
    const item = id ? snapshot.items.find((entry) => entry.id === id) : undefined;
    if (!item) throw notFoundError();
    return { value: item.container, version: item.head.version, etag: item.head.etag, objId: item.head.objId };
  }

  function bindingFor(key: string, version?: number) {
    const snapshot = requireSnapshot();
    const stored = valueFor(key);
    if (version !== undefined && version !== stored.version) throw notFoundError();
    return {
      bucket_id: bucketId, key, version: stored.version, is_current: true, is_delete_marker: false,
      obj_id: stored.objId, size: 0, etag: stored.etag, created_at: snapshot.savedAt, created_by: '',
    };
  }

  const client = {
    async head(_bucketId: string, key: string, version?: number) {
      return { binding: bindingFor(key, version), availability: 'local' };
    },
    async fetchObject(_bucketId: string, key: string, options?: { version?: number }) {
      const stored = valueFor(key);
      if (options?.version !== undefined && options.version !== stored.version) throw notFoundError();
      return new Response(JSON.stringify(stored.value), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    },
    async listObjects(_bucketId: string, request?: { prefix?: string; start_after?: string; limit?: number }) {
      const snapshot = requireSnapshot();
      const prefix = request?.prefix ?? '';
      if (prefix !== itemPrefix(snapshot.generation)) {
        return { items: [], common_prefixes: [] };
      }
      const bindings = snapshot.items
        .map((item) => bindingFor(itemKey(snapshot.generation, item.id)))
        .sort((left, right) => left.key.localeCompare(right.key));
      const filtered = request?.start_after
        ? bindings.filter((binding) => binding.key > request.start_after!)
        : bindings;
      const limit = request?.limit && request.limit > 0 ? request.limit : 1000;
      const page = filtered.slice(0, limit);
      return {
        items: page,
        common_prefixes: [],
        ...(filtered.length > page.length ? { next_start_after: page.at(-1)?.key } : {}),
      };
    },
    async listVersions(): Promise<never> {
      throw offlineError();
    },
    async putBytes(): Promise<never> {
      throw offlineError();
    },
    async batch(): Promise<never> {
      throw offlineError();
    },
    async delete(): Promise<never> {
      throw offlineError();
    },
  } as unknown as VaultBucketClientLike;

  return new VaultStorage(bucketId, client);
}

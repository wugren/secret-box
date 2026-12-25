import type { VaultCachePersistence, VaultCacheSnapshot } from './vault-cache';

const DEFAULT_DATABASE = 'secret-box-vault-cache';
const STORE_NAME = 'vaults';

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB 事务失败'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 事务已中止'));
  });
}

export class IndexedDbVaultCachePersistence implements VaultCachePersistence {
  private readonly databaseName: string;
  private opening: Promise<IDBDatabase> | undefined;

  constructor(databaseName = DEFAULT_DATABASE) {
    this.databaseName = databaseName;
  }

  private open(): Promise<IDBDatabase> {
    if (this.opening) return this.opening;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB 不可用'));
        return;
      }
      const request = indexedDB.open(this.databaseName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          if (this.opening === opening) this.opening = undefined;
        };
        resolve(database);
      };
      request.onerror = () => reject(request.error ?? new Error('无法打开本地密文缓存'));
      request.onblocked = () => reject(new Error('本地密文缓存被占用'));
    });
    this.opening = opening;
    opening.catch(() => {
      if (this.opening === opening) this.opening = undefined;
    });
    return opening;
  }

  async load(bindingId: string): Promise<unknown> {
    const database = await this.open();
    const transaction = database.transaction(STORE_NAME, 'readonly');
    return await requestResult(transaction.objectStore(STORE_NAME).get(bindingId));
  }

  async save(snapshot: VaultCacheSnapshot): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put(snapshot, snapshot.bindingId);
    await transactionDone(transaction);
  }

  async clear(bindingId: string): Promise<void> {
    const database = await this.open();
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).delete(bindingId);
    await transactionDone(transaction);
  }
}

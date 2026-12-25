import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { createKeyring, newUuid, sealRecord } = await server.ssrLoadModule('/shared/vault/crypto.ts');
const { buildSecret, buildSummary } = await server.ssrLoadModule('/shared/vault/items.ts');
const { MetadataSnapshotCache } = await server.ssrLoadModule('/extension/metadata-snapshot.ts');

const master = 'unit-master-Passw0rd!';
const bindingId = 'binding-no-checks';
const binding = {
  bindingId, appOrigin: 'https://zone.example.test', zoneHost: 'zone.example.test',
  userId: 'fixture-user', label: 'Fixture',
};
const origin = 'https://accounts.example.test';
const revision = 1;
const epoch = { bindingId, origin, revision };
const { keyring } = await createKeyring(master, newUuid(), newUuid());
const generation = keyring.generation_id;
const pointerValue = { format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: keyring.created_at };

async function record(account, password) {
  const input = { type: 'password', name: `Name ${account}`, account, password, url: origin, tag: 'unit', note: '' };
  const summary = buildSummary(newUuid(), input);
  const container = await sealRecord(keyring, summary, buildSecret(input));
  return { id: summary.id, container };
}

const alice = await record('alice', 'unit-secret-A1!');
const bob = await record('bob', 'unit-secret-B2!');

function vaultCacheSnapshot() {
  return {
    schema: 1, bindingId, generation,
    pointer: { head: { version: 3, etag: 'pointer-3', objId: 'pointer-obj' }, value: structuredClone(pointerValue) },
    keyring: { head: { version: 2, etag: 'keyring-etag' }, value: structuredClone(keyring) },
    items: [alice, bob].map((item, index) => ({
      id: item.id, head: { version: 1, etag: `etag-${index}` }, container: structuredClone(item.container),
    })),
    savedAt: 1000,
  };
}

function metadataSnapshot(entries = []) {
  return {
    schema: 1, bindingId,
    version: { generation, version: 3, etag: 'pointer-3', objId: 'pointer-obj' },
    entries, savedAt: 1000,
  };
}

function memoryPersistence(initial) {
  const data = new Map(initial === undefined ? [] : [[bindingId, structuredClone(initial)]]);
  const calls = { load: 0, save: 0, clear: 0 };
  return {
    data, calls,
    async load(id) {
      calls.load += 1;
      const value = data.get(id);
      return value === undefined ? undefined : structuredClone(value);
    },
    async save(next) {
      calls.save += 1;
      data.set(next.bindingId, structuredClone(next));
    },
    async clear(id) {
      calls.clear += 1;
      data.delete(id);
    },
  };
}

function sourceOf({ head = null, listing = null } = {}) {
  const state = { head, listing, calls: { head: 0, listing: 0 } };
  return {
    state,
    calls: state.calls,
    async readHead() {
      state.calls.head += 1;
      return typeof state.head === 'function' ? await state.head() : state.head;
    },
    async readListing() {
      state.calls.listing += 1;
      return typeof state.listing === 'function' ? await state.listing() : state.listing;
    },
  };
}

function fakeIndexedDb(seed) {
  const databases = new Map();
  for (const [name, stores] of Object.entries(seed)) {
    const map = new Map();
    for (const [store, records] of Object.entries(stores)) map.set(store, new Map(Object.entries(records)));
    databases.set(name, map);
  }
  return {
    open(name) {
      const request = {};
      queueMicrotask(() => {
        let stores = databases.get(name);
        if (!stores) {
          stores = new Map();
          databases.set(name, stores);
        }
        const database = {
          objectStoreNames: { contains: (store) => stores.has(store) },
          createObjectStore: (store) => {
            if (!stores.has(store)) stores.set(store, new Map());
          },
          transaction: (storeName) => {
            if (!stores.has(storeName)) throw new Error(`missing object store ${storeName}`);
            const store = stores.get(storeName);
            const transaction = {
              objectStore: () => ({
                get: (key) => {
                  const result = {};
                  queueMicrotask(() => {
                    result.result = structuredClone(store.get(key));
                    result.onsuccess?.();
                  });
                  return result;
                },
                put: (value, key) => {
                  store.set(key, structuredClone(value));
                  queueMicrotask(() => transaction.oncomplete?.());
                  return {};
                },
                delete: (key) => {
                  store.delete(key);
                  queueMicrotask(() => transaction.oncomplete?.());
                  return {};
                },
              }),
            };
            return transaction;
          },
          close: () => {},
          onversionchange: null,
        };
        request.result = database;
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
}

test('U01 cache-backed worker reads and fills stay local without online verification or metadata refresh', async () => {
  const originalSelf = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const originalIndexedDb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const network = [];
  const messages = [];
  const listeners = [];
  const pending = new Map();
  let nextId = 0;
  let send;
  try {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true, writable: true,
      value: fakeIndexedDb({
        'secret-box-vault-cache': { vaults: { [bindingId]: vaultCacheSnapshot() } },
        'secret-box-metadata': { snapshots: { [bindingId]: metadataSnapshot() } },
      }),
    });
    Object.defineProperty(globalThis, 'self', {
      configurable: true, writable: true,
      value: {
        addEventListener(type, listener) { if (type === 'message') listeners.push(listener); },
        postMessage(message) {
          messages.push(message);
          if (message && 'id' in message) {
            const resolve = pending.get(message.id);
            if (resolve) {
              pending.delete(message.id);
              resolve(message.result);
            }
          }
        },
      },
    });
    globalThis.fetch = async (...args) => {
      network.push(args[0]);
      throw new TypeError('network disabled');
    };
    await server.ssrLoadModule('/extension/vault-worker.ts');
    assert.equal(listeners.length, 1);
    const listener = listeners[0];
    send = (command) => new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, (result) => {
        if (result.error !== undefined) reject(new Error(result.error));
        else resolve(result.value);
      });
      listener({ data: { id, request: { channel: 'vault', policy: { revision, binding }, command } } });
    });

    assert.deepEqual(await send({ type: 'state' }), { expiresAt: 0, cacheBacked: false });
    await assert.rejects(() => send({ type: 'unlock', password: 'wrong-master-password', duration: 5 }), /主密码错误/);
    network.length = 0;

    const unlocked = await send({ type: 'unlock', password: master, duration: 5 });
    assert.ok(unlocked.expiresAt > Date.now());
    assert.deepEqual(await send({ type: 'check-connection' }), { expiresAt: unlocked.expiresAt, cacheBacked: true });
    const state = await send({ type: 'state' });
    assert.equal(state.cacheBacked, true);
    assert.equal(state.expiresAt, unlocked.expiresAt);

    const items = await send({ type: 'items' });
    assert.equal(items.locked, false);
    assert.deepEqual(items.items.map(({ account }) => account).sort(), ['alice', 'bob']);
    const detail = await send({ type: 'detail', itemId: alice.id });
    assert.equal(detail.secret.password, 'unit-secret-A1!');
    const filled = await send({
      type: 'fill', itemId: alice.id,
      target: { tabId: 1, documentId: 'doc-1', origin, formId: 'form-1', frameId: 0 },
    });
    assert.deepEqual(filled, { kind: 'ready', credentials: { account: 'alice', password: 'unit-secret-A1!' },
      expiresAt: unlocked.expiresAt });

    const submittedAt = Date.now();
    const target = { tabId: 7, documentId: 'doc-form', origin, formId: 'form-sub', frameId: 0 };
    const submissionId = newUuid();
    assert.equal(await send({
      type: 'submission-stage', target, epoch,
      submission: { id: submissionId, submittedAt, credentials: { account: 'new-user', password: 'new-pass-1!' },
        actions: ['click'] },
    }), true);
    const confirmed = await send({ type: 'submission-confirm', target, epoch, submissionId });
    assert.equal(confirmed.kind, 'hint');
    const edited = await send({
      type: 'hint-edit', hintId: confirmed.id,
      edit: { account: 'edited-account', password: 'edited-pass-1!' },
    });
    assert.equal(edited.kind, 'save');
    assert.equal(edited.account, 'edited-account');
    assert.equal(edited.action, 'new');
    assert.equal(network.length, 0, 'local cache operations must not attempt network access');

    assert.equal(await send({ type: 'lock' }), null);
    assert.equal((await send({ type: 'state' })).expiresAt, 0);
    assert.deepEqual(await send({ type: 'items' }), { locked: true, items: [] });

    const again = await send({ type: 'unlock', password: master, duration: 5 });
    assert.ok(again.expiresAt > Date.now());
    Date.now = () => originalNow() + 10 * 60_000;
    await assert.rejects(() => send({ type: 'detail', itemId: alice.id }), /请先解锁保险箱/);
    assert.equal((await send({ type: 'state' })).expiresAt, 0);
    assert.equal(network.length, 0, 'locking and expiry handling must not attempt network access');
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    if (originalSelf) Object.defineProperty(globalThis, 'self', originalSelf);
    else delete globalThis.self;
    if (originalIndexedDb) Object.defineProperty(globalThis, 'indexedDB', originalIndexedDb);
    else delete globalThis.indexedDB;
  }
});

test('U02 metadata snapshot reads stay local while writes preserve snapshot updates and fallbacks', async () => {
  const persisted = memoryPersistence(metadataSnapshot());
  const source = sourceOf({ head: metadataSnapshot().version, listing: { version: metadataSnapshot().version, entries: [] } });
  const cache = new MetadataSnapshotCache({ bindingId, persistence: persisted, source, now: () => 10_000 });
  await cache.ready();
  assert.deepEqual(await cache.read(), []);
  assert.equal(source.calls.head, 0);
  assert.equal(source.calls.listing, 0);
  assert.equal(persisted.calls.save, 0);

  const metadata = {
    schema: 1, id: newUuid(), type: 'password', name: 'Local write', account: 'local-account', tag: 'unit',
    favorite: false, deleted: false, created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z', url: origin,
  };
  const recordVersion = newUuid();
  assert.equal(await cache.applyWrite(metadata, recordVersion, {
    generation, version: 4, etag: 'pointer-4', objId: 'pointer-obj',
  }), true);
  assert.deepEqual(cache.entries.map(({ metadata: row }) => row.id), [metadata.id]);
  assert.equal(cache.version.version, 4);
  assert.equal(persisted.data.get(bindingId).version.version, 4);
  assert.equal(source.calls.head, 0);
  assert.equal(source.calls.listing, 0);

  const fallbackSource = sourceOf({
    head: metadataSnapshot().version, listing: { version: metadataSnapshot().version, entries: [] },
  });
  const fallback = new MetadataSnapshotCache({ bindingId, persistence: memoryPersistence(), source: fallbackSource, now: () => 10_000 });
  assert.deepEqual(await fallback.read(), []);
  assert.equal(fallbackSource.calls.listing, 1, 'missing snapshot still falls back to the server listing');

  const offlineSource = sourceOf();
  offlineSource.readListing = async () => {
    offlineSource.calls.listing += 1;
    throw new Error('无法连接 BuckyOS，请检查网络后重试');
  };
  const offline = new MetadataSnapshotCache({ bindingId, persistence: memoryPersistence(), source: offlineSource, now: () => 10_000 });
  await assert.rejects(() => offline.read(), /无法连接 BuckyOS/);

  const corrupt = memoryPersistence({ ...metadataSnapshot(), entries: [{ metadata: {}, recordVersion: 'bad' }] });
  const corruptSource = sourceOf({ head: null });
  const cleared = new MetadataSnapshotCache({ bindingId, persistence: corrupt, source: corruptSource, now: () => 10_000 });
  await cleared.ready();
  assert.equal(cleared.entries, undefined);
  assert.equal(corrupt.calls.clear, 1);
  assert.equal(corrupt.data.has(bindingId), false);

  const foreign = memoryPersistence();
  foreign.data.set('binding-other', structuredClone({ ...metadataSnapshot(), bindingId: 'binding-other' }));
  const isolated = new MetadataSnapshotCache({ bindingId, persistence: foreign, source: sourceOf({ head: null }), now: () => 10_000 });
  await isolated.ready();
  assert.equal(isolated.entries, undefined);
  assert.equal(foreign.data.has('binding-other'), true);
});

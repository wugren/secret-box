import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { VaultCache, parseVaultCacheSnapshot } = await server.ssrLoadModule('/extension/vault-cache.ts');
const { createKeyring, newUuid, sealRecord } = await server.ssrLoadModule('/shared/vault/crypto.ts');
const { buildSecret, buildSummary } = await server.ssrLoadModule('/shared/vault/items.ts');
const { VaultSession } = await server.ssrLoadModule('/shared/vault/session.ts');
const { VaultError } = await server.ssrLoadModule('/shared/vault/errors.ts');
const zone = await server.ssrLoadModule('/extension/zone.ts');

const master = 'unit-master-Passw0rd!';
const bindingId = 'binding-a';
const { keyring } = await createKeyring(master, newUuid(), newUuid());
const generation = keyring.generation_id;
const pointerValue = { format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: keyring.created_at };

const secrets = { alice: 'unit-secret-A1!', bob: 'unit-secret-B2!', deleted: 'unit-secret-D3!' };
const notes = { alice: 'unit-secret-note-A', bob: 'unit-secret-note-B', deleted: '' };

async function record(type, name, password, summaryPatch = {}, inputPatch = {}) {
  const input = type === 'article'
    ? { type, name, tag: 'unit', blocks: [{ type: 'paragraph', text: 'article body' }], ...inputPatch }
    : { type, name, account: name.toLowerCase(), password, url: 'https://accounts.example.test', tag: 'unit', note: notes[name.toLowerCase()] ?? '', ...inputPatch };
  const summary = buildSummary(newUuid(), input);
  Object.assign(summary, summaryPatch);
  const container = await sealRecord(keyring, summary, buildSecret(input));
  return { id: summary.id, container };
}

const alice = await record('password', 'Alice', secrets.alice);
const bob = await record('password', 'Bob', secrets.bob);
const deleted = await record('password', 'Deleted', secrets.deleted, { deleted: true });
const article = await record('article', 'Article', '');

function memoryPersistence(initial) {
  const data = new Map();
  if (initial !== undefined) data.set(bindingId, structuredClone(initial));
  const calls = { load: 0, save: 0, clear: 0 };
  return {
    data, calls, failSave: false,
    async load(id) {
      calls.load += 1;
      const value = data.get(id);
      return value === undefined ? undefined : structuredClone(value);
    },
    async save(snapshot) {
      calls.save += 1;
      if (this.failSave) throw new Error('persistence write failed');
      data.set(snapshot.bindingId, structuredClone(snapshot));
    },
    async clear(id) {
      calls.clear += 1;
      data.delete(id);
    },
  };
}

function remoteFixture() {
  let pointer = { value: structuredClone(pointerValue), version: 3, etag: 'pointer-3', objId: 'pointer-obj' };
  const rows = new Map();
  for (const item of [alice, bob, deleted, article]) {
    rows.set(item.id, [{ value: structuredClone(item.container), version: 1, etag: `etag-${item.id.slice(-4)}` }]);
  }
  const state = { calls: { readPointer: 0, readKeyring: 0, list: 0, readContainer: 0 }, fail: undefined, changePointer: false };
  const storage = {
    async readPointer() {
      state.calls.readPointer += 1;
      if (state.fail) throw state.fail;
      const result = structuredClone(pointer);
      if (state.changePointer) {
        state.changePointer = false;
        pointer = { ...pointer, version: pointer.version + 1, etag: `pointer-${pointer.version + 1}` };
      }
      return result;
    },
    async readKeyring(gen) {
      state.calls.readKeyring += 1;
      if (state.fail) throw state.fail;
      assert.equal(gen, generation);
      return { value: keyring, version: 2, etag: 'keyring-etag' };
    },
    async listItemBindings(gen) {
      state.calls.list += 1;
      if (state.fail) throw state.fail;
      assert.equal(gen, generation);
      return [...rows.entries()].map(([id, versions]) => ({
        key: `generations/${generation}/items/${id}.json`, version: versions.at(-1).version,
      }));
    },
    async readContainer(gen, id, version) {
      state.calls.readContainer += 1;
      if (state.fail) throw state.fail;
      assert.equal(gen, generation);
      const versions = rows.get(id) ?? [];
      const stored = version === undefined ? versions.at(-1) : versions.find((entry) => entry.version === version);
      if (!stored) throw new VaultError('not_found', 'missing fixture record');
      return structuredClone(stored);
    },
  };
  return {
    storage, state, rows,
    setPointer(next) { pointer = next; },
    pointer() { return pointer; },
  };
}

test('U01 online refresh caches only active non-deleted v2 password containers and supports local unlock/read', async () => {
  const persistence = memoryPersistence();
  const cache = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence, now: () => 1000 });
  await cache.ready();
  const remote = remoteFixture();
  const snapshot = await cache.refreshOnline(remote.storage);
  assert.ok(snapshot);
  assert.equal(snapshot.generation, generation);
  assert.deepEqual(snapshot.items.map(({ id }) => id).sort(), [alice.id, bob.id].sort());
  assert.deepEqual(snapshot.pointer.head, { version: 3, etag: 'pointer-3', objId: 'pointer-obj' });
  assert.deepEqual(Object.keys(snapshot).sort(), ['bindingId', 'generation', 'items', 'keyring', 'pointer', 'savedAt', 'schema']);
  const persisted = JSON.stringify(persistence.data.get(bindingId));
  for (const forbidden of [master, secrets.alice, secrets.bob, secrets.deleted, notes.alice, notes.bob, 'article body']) {
    assert.equal(persisted.includes(forbidden), false, `cache must not contain plaintext secret: ${forbidden}`);
  }
  assert.ok(parseVaultCacheSnapshot(structuredClone(snapshot), bindingId));

  const injected = structuredClone(snapshot);
  injected.masterPassword = 'leaked-field';
  injected.items[0].container.metadata.password = 'leaked-password';
  injected.items[0].container.metadata.note = 'leaked-note';
  const normalized = parseVaultCacheSnapshot(injected, bindingId);
  assert.ok(normalized);
  const normalizedText = JSON.stringify(normalized);
  assert.equal(normalizedText.includes('leaked-field'), false);
  assert.equal(normalizedText.includes('leaked-password'), false);
  assert.equal(normalizedText.includes('leaked-note'), false);

  const reloaded = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence, now: () => 1000 });
  await reloaded.ready();
  const saved = reloaded.snapshot;
  assert.ok(saved);
  const pointer = { value: saved.pointer.value, version: saved.pointer.head.version,
    etag: saved.pointer.head.etag, objId: saved.pointer.head.objId };
  const keyringObject = { value: saved.keyring.value, version: saved.keyring.head.version, etag: saved.keyring.head.etag };
  await assert.rejects(() => VaultSession.unlock(reloaded.storage(), pointer, keyringObject, 'wrong-master-password'),
    (error) => error instanceof VaultError && error.code === 'unlock_failed');
  const session = await VaultSession.unlock(reloaded.storage(), pointer, keyringObject, master);
  const list = await session.loadList({ cleanup: false });
  assert.deepEqual(list.map(({ name }) => name).sort(), ['Alice', 'Bob']);
  const detail = await session.readCurrentItem(alice.id);
  assert.equal(detail.secret.password, secrets.alice);
  assert.equal(detail.secret.note, notes.alice);
  await assert.rejects(
    () => reloaded.storage().listContainerVersions(generation, alice.id),
    (error) => error instanceof VaultError && error.code === 'storage_unavailable' && /联网/.test(error.message),
  );
});

test('U01 parser rejects malformed/cross-binding/wrong-generation cache data and cache clears corrupt persistence', async () => {
  const remote = remoteFixture();
  const persistence = memoryPersistence();
  const cache = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence, now: () => 1000 });
  await cache.ready();
  const valid = await cache.refreshOnline(remote.storage);
  assert.ok(valid);
  const invalid = [
    { ...structuredClone(valid), bindingId: 'binding-b' },
    { ...structuredClone(valid), schema: 2 },
    { ...structuredClone(valid), generation: newUuid() },
    { ...structuredClone(valid), pointer: { ...structuredClone(valid.pointer), value: { ...pointerValue, generation: newUuid() } } },
    { ...structuredClone(valid), keyring: { ...structuredClone(valid.keyring), value: { ...structuredClone(keyring), generation_id: newUuid() } } },
    { ...structuredClone(valid), items: [{ ...structuredClone(valid.items[0]), id: newUuid() }] },
    { ...structuredClone(valid), items: [structuredClone(valid.items[0]), structuredClone(valid.items[0])] },
    { ...structuredClone(valid), items: [{ id: deleted.id, head: { version: 1, etag: 'e' }, container: deleted.container }] },
    { ...structuredClone(valid), items: [{ id: article.id, head: { version: 1, etag: 'e' }, container: article.container }] },
    { ...structuredClone(valid), items: [{ id: alice.id, head: { version: -1, etag: 'e' }, container: alice.container }] },
    { ...structuredClone(valid), savedAt: -1 },
  ];
  for (const raw of invalid) {
    assert.equal(parseVaultCacheSnapshot(raw, bindingId), undefined);
  }

  const corruptStore = memoryPersistence({ ...structuredClone(valid), items: 'broken' });
  const corrupt = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence: corruptStore });
  await corrupt.ready();
  assert.equal(corrupt.snapshot, undefined);
  assert.equal(corruptStore.calls.clear, 1);
  assert.equal(corruptStore.data.has(bindingId), false);

  const otherBinding = structuredClone(valid);
  otherBinding.bindingId = 'binding-other';
  const isolatedStore = memoryPersistence();
  isolatedStore.data.set('binding-other', otherBinding);
  const isolated = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence: isolatedStore });
  await isolated.ready();
  assert.equal(isolated.snapshot, undefined);
  assert.equal(isolatedStore.data.has('binding-other'), true);

  const badFingerprint = structuredClone(valid);
  badFingerprint.keyring.value.public_key.fingerprint_sha256 = Buffer.alloc(32).toString('base64');
  const fingerprintStore = memoryPersistence(badFingerprint);
  const fingerprint = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence: fingerprintStore });
  await fingerprint.ready();
  assert.equal(fingerprint.snapshot, undefined);
  assert.equal(fingerprintStore.data.has(bindingId), false);

  await cache.invalidate();
  assert.equal(cache.snapshot, undefined);
  assert.equal(persistence.data.has(bindingId), false);
});

test('U02 online refresh retries on pointer change, keeps the last snapshot on refresh failure, and tolerates persistence failure', async () => {
  const persistence = memoryPersistence();
  const cache = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence, now: () => 2000 });
  await cache.ready();
  const remote = remoteFixture();
  remote.state.changePointer = true;
  const snapshot = await cache.refreshOnline(remote.storage);
  assert.ok(snapshot);
  assert.equal(snapshot.pointer.head.version, 4);
  assert.equal(remote.state.calls.readPointer, 4);

  const previous = structuredClone(cache.snapshot);
  remote.state.fail = new VaultError('storage_unavailable', 'offline fixture');
  await assert.rejects(() => cache.refreshOnline(remote.storage), (error) => error instanceof VaultError && error.code === 'storage_unavailable');
  assert.deepEqual(cache.snapshot, previous);
  remote.state.fail = undefined;

  persistence.failSave = true;
  const next = await cache.refreshOnline(remote.storage);
  assert.ok(next);
  assert.deepEqual(cache.snapshot, next);
  assert.equal(persistence.calls.save > 0, true);
});

test('U02 applyWrite updates the cached pointer and record, rejects stale/mismatched writes, and older refreshes cannot replace a newer snapshot', async () => {
  const persistence = memoryPersistence();
  const cache = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence, now: () => 3000 });
  await cache.ready();
  const remote = remoteFixture();
  await cache.refreshOnline(remote.storage);
  const applied = await cache.applyWrite(bob.container, {
    version: 2, etag: 'etag-new-bob', pointer: { version: 4, etag: 'pointer-4', objId: 'pointer-obj' },
  });
  assert.equal(applied, true);
  assert.equal(cache.snapshot.pointer.head.version, 4);
  assert.equal(cache.snapshot.items.find(({ id }) => id === bob.id).head.version, 2);
  assert.ok(parseVaultCacheSnapshot(structuredClone(cache.snapshot), bindingId));

  const before = structuredClone(cache.snapshot);
  assert.equal(await cache.applyWrite(bob.container, { version: 3, etag: 'stale', pointer: { version: 3, etag: 'pointer-3', objId: 'pointer-obj' } }), false);
  assert.equal(await cache.applyWrite(bob.container, { version: 3, etag: 'wrong-obj', pointer: { version: 5, etag: 'pointer-5', objId: 'other-pointer' } }), false);
  assert.equal(await cache.applyWrite(bob.container, { version: 3, etag: 'jump', pointer: { version: 6, etag: 'pointer-6', objId: 'pointer-obj' } }), false);
  assert.equal(await cache.applyWrite(bob.container, { version: 3, etag: 'same-version', pointer: { version: 4, etag: 'pointer-4', objId: 'pointer-obj' } }), false);
  assert.equal(await cache.applyWrite(deleted.container, { version: 2, etag: 'deleted', pointer: { version: 5, etag: 'pointer-5', objId: 'pointer-obj' } }), false);
  assert.equal(await cache.applyWrite(article.container, { version: 2, etag: 'article', pointer: { version: 5, etag: 'pointer-5', objId: 'pointer-obj' } }), false);
  assert.deepEqual(cache.snapshot, before);

  const stale = await cache.refreshOnline(remote.storage);
  assert.equal(stale.pointer.head.version, 4, 'older remote pointer must not overwrite a newer cached write');
  assert.equal(cache.snapshot.pointer.head.version, 4);
  assert.equal(cache.snapshot.items.find(({ id }) => id === bob.id).head.version, 2);
});

test('U02 invalidate retries persistent clear and surfaces a persistent clear failure', async () => {
  const remote = remoteFixture();
  const persistence = memoryPersistence();
  const cache = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence, now: () => 4000 });
  await cache.ready();
  await cache.refreshOnline(remote.storage);
  assert.ok(cache.snapshot);
  const originalClear = persistence.clear.bind(persistence);
  let attempts = 0;
  persistence.clear = async (id) => {
    attempts += 1;
    if (attempts < 3) throw new Error('transient clear failure');
    await originalClear(id);
  };
  await cache.invalidate();
  assert.equal(cache.snapshot, undefined);
  assert.equal(attempts, 3);
  assert.equal(persistence.data.has(bindingId), false);

  const failing = memoryPersistence();
  const failingCache = new VaultCache({ bindingId, bucketId: 'bucket-a', persistence: failing, now: () => 4000 });
  await failingCache.ready();
  await failingCache.refreshOnline(remoteFixture().storage);
  failing.clear = async () => { throw new Error('persistent clear failure'); };
  await assert.rejects(() => failingCache.invalidate(), /persistent clear failure/);
  assert.equal(failingCache.snapshot, undefined);
});

test('U03 network/Zone unreachable and authorization failures are classified separately', async () => {
  const { isAuthorizationFailure, isZoneUnreachable, ZoneAccess, ZoneAuthorizationError, ZoneUnavailableError } = zone;
  const authErrors = [
    new ZoneAuthorizationError('login required'),
    Object.assign(new Error('unauthorized'), { status: 401 }),
    Object.assign(new Error('forbidden'), { data: { status: 403 } }),
    Object.assign(new Error('token'), { code: 'invalid_token' }),
    Object.assign(new Error('rpc forbidden'), { code: 'http_error', data: { status: 403 } }),
    new VaultError('storage_unavailable', 'wrapped', Object.assign(new Error('forbidden'), { status: 403 })),
    new VaultError('storage_unavailable', 'wrapped', new ZoneAuthorizationError('BuckyOS 会话已失效')),
    new VaultError('storage_unavailable', 'wrapped', Object.assign(
      new Error('RPC call failed: BuckyOS 会话已过期，请重试'), { code: 'transport' })),
  ];
  for (const error of authErrors) {
    assert.equal(isAuthorizationFailure(error), true);
    assert.equal(isZoneUnreachable(error), false);
  }
  const unreachable = [
    new ZoneUnavailableError('offline'),
    new VaultError('storage_unavailable', 'storage offline'),
    new TypeError('Failed to fetch'),
    new DOMException('timeout', 'TimeoutError'),
    Object.assign(new Error('RPC call failed: Failed to fetch'), { code: 'transport' }),
  ];
  for (const error of unreachable) {
    assert.equal(isZoneUnreachable(error), true);
    assert.equal(isAuthorizationFailure(error), false);
  }
  assert.equal(isAuthorizationFailure(new ZoneUnavailableError('offline')), false);
  assert.equal(isZoneUnreachable(new VaultError('conflict', 'changed')), false);
  assert.equal(isZoneUnreachable(new Error('BuckyOS 会话已失效')), false);
  assert.equal(isAuthorizationFailure(new Error('BuckyOS 会话已失效')), true);

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    const network = new ZoneAccess('https://vault.example.test');
    await assert.rejects(() => network.account(), (error) => error instanceof ZoneUnavailableError && /无法连接 BuckyOS/.test(error.message));
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'unavailable' }), { status: 500 });
    const serverError = new ZoneAccess('https://vault.example.test');
    await assert.rejects(() => serverError.account(), (error) => error instanceof ZoneUnavailableError && error.message === 'BuckyOS 会话暂不可用，请重试');
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'login' }), { status: 401 });
    const denied = new ZoneAccess('https://vault.example.test');
    await assert.rejects(() => denied.account(), (error) => error instanceof ZoneAuthorizationError);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { VaultError } from '../../shared/vault/errors.ts';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { MetadataSnapshotCache, parseSnapshot, pointerHead, sameHead } = await server.ssrLoadModule('/extension/metadata-snapshot.ts');

const bindingId = 'binding-a';
const generation = '11111111-1111-4111-8111-111111111111';
const nextGeneration = '22222222-2222-4222-8222-222222222222';
const uuid = (value) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const metadata = (value, overrides = {}) => ({
  schema: 1, id: uuid(value), type: 'password', name: `Record ${value}`, account: `user-${value}`, tag: 'test',
  favorite: false, deleted: false, created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z', url: 'https://accounts.example.test', ...overrides,
});
const entry = (value, overrides = {}) => ({ metadata: metadata(value, overrides), recordVersion: uuid(1000 + value) });
const version = (value, overrides = {}) => ({ generation, version: value, etag: `pointer-${value}`, objId: 'pointer-obj', ...overrides });
const snapshot = (overrides = {}) => ({
  schema: 1, bindingId, version: version(3), entries: [entry(1), entry(2)], savedAt: 1000, ...overrides,
});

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
  const state = { head, listing, failHead: false, failListing: false, calls: { head: 0, listing: 0 } };
  return {
    state,
    calls: state.calls,
    async readHead() {
      state.calls.head += 1;
      if (typeof state.head === 'function') return await state.head();
      if (state.failHead) throw new VaultError('storage_unavailable', 'fixture unavailable');
      return state.head;
    },
    async readListing() {
      state.calls.listing += 1;
      if (typeof state.listing === 'function') return await state.listing();
      if (state.failListing) throw new VaultError('storage_unavailable', 'fixture unavailable');
      return state.listing;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('U02 parses valid snapshots into metadata-only entries and rejects invalid data', () => {
  const polluted = snapshot({
    entries: [{
      metadata: { ...metadata(1), password: 'synthetic-secret-password', note: 'synthetic-secret-note' },
      recordVersion: uuid(1001),
    }],
  });
  const parsed = parseSnapshot(polluted, bindingId);
  assert.ok(parsed);
  assert.equal(parsed.bindingId, bindingId);
  assert.deepEqual(Object.keys(parsed).sort(), ['bindingId', 'entries', 'savedAt', 'schema', 'version']);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].recordVersion, uuid(1001));
  assert.equal(parsed.entries[0].metadata.id, uuid(1));
  assert.equal(parsed.entries[0].metadata.url, 'https://accounts.example.test');
  const serialized = JSON.stringify(parsed);
  assert.equal(serialized.includes('synthetic-secret-password'), false);
  assert.equal(serialized.includes('synthetic-secret-note'), false);
  assert.equal('password' in parsed.entries[0].metadata, false);
  assert.equal('note' in parsed.entries[0].metadata, false);

  for (const invalid of [
    snapshot({ bindingId: 'binding-b' }),
    snapshot({ schema: 2 }),
    snapshot({ version: { ...version(3), version: -1 } }),
    snapshot({ version: { ...version(3), etag: '' } }),
    snapshot({ version: { ...version(3), generation: '' } }),
    snapshot({ entries: 'not-an-array' }),
    snapshot({ entries: [entry(1, { deleted: true })] }),
    snapshot({ entries: [entry(1, { type: 'article' })] }),
    snapshot({ entries: [{ ...entry(1), recordVersion: 'not-a-record-version' }] }),
    snapshot({ entries: [entry(1), entry(1)] }),
    snapshot({ entries: [{ metadata: metadata(1), recordVersion: uuid(1) }, { metadata: {}, recordVersion: uuid(2) }] }),
  ]) {
    assert.equal(parseSnapshot(invalid, bindingId), undefined);
  }
});

test('U02 cache validates persisted snapshots, clears corrupt data and isolates bindings', async () => {
  const corrupt = memoryPersistence({ ...snapshot(), entries: [{ metadata: {}, recordVersion: 'bad' }] });
  const source = sourceOf({ head: version(3), listing: { version: version(3), entries: [entry(7)] } });
  const cache = new MetadataSnapshotCache({ bindingId, persistence: corrupt, source, now: () => 10_000 });
  await cache.ready();
  assert.equal(cache.entries, undefined);
  assert.equal(corrupt.calls.clear, 1);
  assert.equal(corrupt.data.has(bindingId), false);

  const entries = await cache.read();
  assert.deepEqual(entries.map(({ metadata: row }) => row.id), [uuid(7)]);
  assert.equal(corrupt.data.get(bindingId).version.version, 3);

  const other = parseSnapshot(snapshot({ bindingId: 'binding-b' }), 'binding-b');
  assert.ok(other);
  const isolatedStore = memoryPersistence();
  isolatedStore.data.set('binding-b', structuredClone(other));
  const isolated = new MetadataSnapshotCache({ bindingId: 'binding-a', persistence: isolatedStore, source: sourceOf({ head: version(3) }) });
  await isolated.ready();
  assert.equal(isolated.entries, undefined);
  assert.equal(isolatedStore.data.has('binding-b'), true);
});

test('U02 invalidation clears memory and persistence; generation change and binding change drop old data', async () => {
  const persisted = memoryPersistence(snapshot());
  const source = sourceOf({ head: version(3), listing: { version: version(4), entries: [entry(9)] } });
  const cache = new MetadataSnapshotCache({ bindingId, persistence: persisted, source, now: () => 10_000 });
  await cache.ready();
  assert.equal(cache.version.version, 3);

  cache.observePointer({ value: { format: 'secret-vault-pointer', pointer_version: 1, generation: nextGeneration, updated_at: '2026-01-01T00:00:00.000Z' },
    version: 4, etag: 'pointer-4', objId: 'pointer-obj' });
  await tick();
  assert.equal(cache.entries, undefined);
  assert.equal(persisted.data.has(bindingId), false);
  assert.ok(persisted.calls.clear >= 1);

  const reloaded = new MetadataSnapshotCache({ bindingId, persistence: persisted, source, now: () => 10_000 });
  await reloaded.ready();
  assert.equal(reloaded.entries, undefined, 'cleared snapshot must not come back after reload');
  const rebuilt = await reloaded.read();
  assert.deepEqual(rebuilt.map(({ metadata: row }) => row.id), [uuid(9)]);
  assert.equal(reloaded.version.generation, generation);

  await reloaded.invalidate();
  assert.equal(reloaded.entries, undefined);
  assert.equal(persisted.data.has(bindingId), false);
});

test('U03 a stale snapshot never answers a fresh read; changed pointers refresh metadata first', async () => {
  const persisted = memoryPersistence(snapshot({ version: version(3), entries: [entry(1)] }));
  const source = sourceOf({
    head: version(4),
    listing: { version: version(4, { etag: 'pointer-4' }), entries: [entry(1), entry(2, { account: 'fresh-account' })] },
  });
  const cache = new MetadataSnapshotCache({ bindingId, persistence: persisted, source, now: () => 10_000 });
  await cache.ready();
  assert.deepEqual(cache.entries.map(({ metadata: row }) => row.id), [uuid(1)]);

  const fresh = await cache.readFresh();
  assert.deepEqual(fresh.map(({ metadata: row }) => row.id), [uuid(1), uuid(2)]);
  assert.equal(cache.version.version, 4);
  assert.equal(source.calls.listing, 1);
  assert.equal(persisted.data.get(bindingId).version.version, 4);

  const again = await cache.readFresh();
  assert.deepEqual(again.map(({ metadata: row }) => row.id), [uuid(1), uuid(2)]);
  assert.equal(source.calls.listing, 1, 'matching head reuses the snapshot');

  const oldWrite = await cache.applyWrite(metadata(3), uuid(1003), version(2));
  assert.equal(oldWrite, false, 'an older pointer result must not replace a newer snapshot');
  const foreign = await cache.applyWrite(metadata(4), uuid(1004), version(9, { generation: nextGeneration }));
  assert.equal(foreign, false, 'another generation must not be merged into the current snapshot');
  const current = await cache.applyWrite(metadata(5), uuid(1005), version(5));
  assert.equal(current, true);
  assert.deepEqual(cache.entries.map(({ metadata: row }) => row.id), [uuid(1), uuid(2), uuid(5)]);
  assert.equal(cache.version.version, 5);
  const updated = await cache.applyWrite(metadata(2, { account: 'changed-account' }), uuid(2002), version(6));
  assert.equal(updated, true);
  assert.equal(cache.entries.find(({ metadata: row }) => row.id === uuid(2)).metadata.account, 'changed-account');
  assert.equal(cache.entries.filter(({ metadata: row }) => row.id === uuid(2)).length, 1);
  assert.equal(persisted.data.get(bindingId).entries.length, 3);
});

test('U05 same version checks only the pointer head; a version advance refreshes once', async () => {
  const persisted = memoryPersistence(snapshot({ version: version(3) }));
  const source = sourceOf({
    head: version(3),
    listing: { version: version(4), entries: [entry(1), entry(2), entry(3, { account: 'added-later' })] },
  });
  let now = 10_000;
  const cache = new MetadataSnapshotCache({ bindingId, persistence: persisted, source, now: () => now });
  await cache.ready();

  await cache.revalidate();
  assert.equal(source.calls.head, 1);
  assert.equal(source.calls.listing, 0);
  assert.deepEqual(cache.entries.map(({ metadata: row }) => row.id), [uuid(1), uuid(2)]);

  source.state.head = version(4);
  now += 5_000;
  await cache.revalidate();
  assert.equal(source.calls.head, 2);
  assert.equal(source.calls.listing, 1);
  assert.deepEqual(cache.entries.map(({ metadata: row }) => row.id), [uuid(1), uuid(2), uuid(3)]);
  assert.equal(cache.version.version, 4);
  assert.equal(persisted.data.get(bindingId).version.version, 4);

  now += 1_000;
  await cache.revalidate();
  assert.equal(source.calls.head, 2, 'minimum interval suppresses repeated checks');
  now += 4_000;
  await cache.revalidate();
  assert.equal(source.calls.head, 3);
  assert.equal(source.calls.listing, 1, 'matching version keeps metadata untouched');

  now += 10 * 60_000;
  await cache.revalidate();
  assert.equal(source.calls.listing, 2, 'maximum trust age refreshes metadata even with the same version');
});

test('U05 revalidation is single-flight and failures keep the previous snapshot', async () => {
  const persisted = memoryPersistence(snapshot({ version: version(3) }));
  const gate = deferred();
  const source = sourceOf({ head: async () => { await gate.promise; return version(3); } });
  let now = 10_000;
  const cache = new MetadataSnapshotCache({ bindingId, persistence: persisted, source, now: () => now });
  await cache.ready();

  const first = cache.revalidate();
  const second = cache.revalidate();
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(source.calls.head, 1, 'concurrent checks share one request');

  source.state.failHead = true;
  now += 5_000;
  await cache.revalidate();
  assert.equal(source.calls.head, 2);
  assert.deepEqual(cache.entries.map(({ metadata: row }) => row.id), [uuid(1), uuid(2)]);
  now += 1_000;
  await cache.revalidate();
  assert.equal(source.calls.head, 2, 'failed checks wait for the interval before retrying');
  now += 4_000;
  await cache.revalidate();
  assert.equal(source.calls.head, 3);
});

test('U05 old, out-of-order or invalidated refresh results never replace a newer snapshot', async () => {
  const persisted = memoryPersistence(snapshot({ version: version(3) }));
  const listingGate = deferred();
  const source = sourceOf({
    head: version(4),
    listing: async () => { await listingGate.promise; return { version: version(4), entries: [entry(9)] }; },
  });
  let now = 10_000;
  const cache = new MetadataSnapshotCache({ bindingId, persistence: persisted, source, now: () => now });
  await cache.ready();
  now += 1;

  const staleRefresh = cache.revalidate();
  await tick();
  assert.equal(source.calls.head, 1);
  assert.equal(source.calls.listing, 1);
  const applied = await cache.applyWrite(metadata(5), uuid(1005), version(5));
  assert.equal(applied, true, 'a local write can install a newer snapshot while a refresh is in flight');
  listingGate.resolve();
  await staleRefresh;
  assert.equal(cache.version.version, 5);
  assert.deepEqual(cache.entries.map(({ metadata: row }) => row.id), [uuid(1), uuid(2), uuid(5)]);

  const generationGate = deferred();
  const switching = sourceOf({
    head: version(5),
    listing: async () => { await generationGate.promise; return { version: version(6), entries: [entry(8)] }; },
  });
  now += 10;
  const oldGeneration = new MetadataSnapshotCache({ bindingId, persistence: memoryPersistence(snapshot({ version: version(4) })), source: switching, now: () => now });
  await oldGeneration.ready();
  const oldRefresh = oldGeneration.revalidate({ force: true });
  await tick();
  await oldGeneration.invalidate();
  generationGate.resolve();
  await oldRefresh;
  assert.equal(oldGeneration.entries, undefined, 'an invalidated refresh cannot reinstall old data');

  const lateGenerationGate = deferred();
  const headQueue = [version(5), version(9, { objId: 'pointer-new' })];
  const listingQueue = [
    async () => { await lateGenerationGate.promise; return { version: version(6), entries: [entry(8)] }; },
    async () => ({ version: version(9, { generation: nextGeneration, objId: 'pointer-new' }), entries: [entry(7)] }),
  ];
  const late = sourceOf({ head: () => headQueue.shift(), listing: () => listingQueue.shift()() });
  const switched = new MetadataSnapshotCache({ bindingId, persistence: memoryPersistence(snapshot({ version: version(4) })), source: late, now: () => now });
  await switched.ready();
  const lateRefresh = switched.revalidate({ force: true });
  await tick();
  assert.equal(late.calls.listing, 1);
  const freshGeneration = await switched.readFresh();
  assert.deepEqual(freshGeneration.map(({ metadata: row }) => row.id), [uuid(7)]);
  lateGenerationGate.resolve();
  await lateRefresh;
  assert.equal(switched.version.generation, nextGeneration);
  assert.deepEqual(switched.entries.map(({ metadata: row }) => row.id), [uuid(7)]);
});

test('U05 pointer observations align without metadata reads and trigger refresh or invalidation on change', async () => {
  const persisted = memoryPersistence(snapshot({ version: version(3) }));
  const source = sourceOf({
    head: version(4),
    listing: { version: version(4), entries: [entry(1), entry(2), entry(4)] },
  });
  let now = 10_000;
  const cache = new MetadataSnapshotCache({ bindingId, persistence: persisted, source, now: () => now, minCheckMs: 50 });
  await cache.ready();

  cache.observePointer({ value: { format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: '2026-01-01T00:00:00.000Z' },
    version: 3, etag: 'pointer-3', objId: 'pointer-obj' });
  await tick();
  assert.equal(source.calls.head, 0);
  assert.equal(source.calls.listing, 0);

  cache.observePointer({ value: { format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: '2026-01-01T00:00:00.000Z' },
    version: 4, etag: 'pointer-4', objId: 'pointer-obj' });
  await tick();
  await tick();
  assert.equal(source.calls.head, 1);
  assert.equal(source.calls.listing, 1);
  assert.deepEqual(cache.entries.map(({ metadata: row }) => row.id), [uuid(1), uuid(2), uuid(4)]);

  const pointer = { value: { format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: '2026-01-01T00:00:00.000Z' },
    version: 4, etag: 'pointer-4', objId: 'pointer-obj' };
  assert.equal(sameHead(pointerHead(pointer), cache.version), true);
});

test('U03 storage pointer head check uses only HEAD and writes return the new pointer head', async () => {
  const { VaultStorage } = await server.ssrLoadModule('/shared/vault/storage.ts');
  const calls = { head: [], fetch: 0, batch: [] };
  const pointer = { format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: '2026-01-01T00:00:00.000Z' };
  let batchConflict = false;
  const client = {
    async head(_bucket, key, version) {
      calls.head.push({ key, version });
      if (key.startsWith('staging/')) throw { status: 404 };
      return { binding: { version: 7, etag: 'pointer-7', obj_id: 'pointer-obj' } };
    },
    async fetchObject(_bucket, key) {
      calls.fetch += 1;
      assert.equal(key, 'current.json');
      return { ok: true, status: 200, async text() { return JSON.stringify(pointer); } };
    },
    async putBytes(_bucket, key) {
      assert.ok(key.startsWith('staging/'));
      return { version: 1, etag: 'stage-etag', created: true };
    },
    async batch(_bucket, operations) {
      calls.batch.push(operations);
      if (batchConflict) throw { status: 412, code: 'precondition_failed' };
      return operations.map((operation) => {
        if (operation.op === 'put' && operation.key === 'current.json') {
          return { op: 'put', version: 8, etag: 'pointer-8', created: false };
        }
        if (operation.op === 'put') return { op: 'put', version: 5, etag: 'item-5', created: true };
        return { op: 'delete', deleted: true };
      });
    },
    async delete() { return { deleted: true }; },
  };
  const storage = new VaultStorage('bucket-1', client);

  const head = await storage.readPointerHead();
  assert.deepEqual(head, { version: 7, etag: 'pointer-7', objId: 'pointer-obj' });
  assert.equal(calls.fetch, 0, 'HEAD version check never downloads the pointer object');
  assert.deepEqual(calls.head, [{ key: 'current.json', version: undefined }]);

  const container = {
    format: 'secret-vault-item', container_version: 2, vault_id: 'vault-1', generation_id: generation,
    item_id: uuid(10), record_version_id: uuid(1010), updated_at: '2026-01-01T00:00:00.000Z',
    metadata: { ...metadata(10) }, key_wrap: {}, secret: {},
  };
  const written = await storage.writeActiveContainer(generation, container, { ifNoneMatch: '*' });
  assert.deepEqual(written, { version: 5, etag: 'item-5', pointer: { version: 8, etag: 'pointer-8', objId: 'pointer-obj' } });
  const operations = calls.batch[0];
  const pointerPut = operations.find((operation) => operation.op === 'put' && operation.key === 'current.json');
  assert.equal(pointerPut.if_version, 7);
  const itemPut = operations.find((operation) => operation.op === 'put' && operation.key !== 'current.json');
  assert.equal(itemPut.if_none_match, '*');

  batchConflict = true;
  await assert.rejects(
    () => storage.writeActiveContainer(generation, container, { ifMatch: 'item-5' }),
    (error) => error?.code === 'conflict',
  );

  const missing = new VaultStorage('bucket-1', { async head() { throw { status: 404 }; } });
  assert.equal(await missing.readPointerHead(), null);
});

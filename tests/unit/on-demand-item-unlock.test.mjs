import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { CipherSuite } from '@hpke/core';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { VaultSession } = await server.ssrLoadModule('/app/vault/session.ts');
const { sealEncryptedRecord, parseRecord } = await server.ssrLoadModule('/shared/vault/crypto.ts');
const { buildSummary, buildSecret } = await server.ssrLoadModule('/shared/vault/items.ts');

const password = {
  type: 'password', name: 'Sample', account: 'user', tag: 'test',
  password: 'synthetic password', note: 'synthetic note', url: 'https://example.test',
};
const article = {
  type: 'article', name: 'Sample title', tag: 'test', blocks: [{ type: 'paragraph', text: 'synthetic body' }],
};
const master = 'Synthetic-master-1';
const ids = rows => rows.map(row => row.id).sort();

function installMarkers(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const markers = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => markers.get(key) ?? null,
      setItem: (key, value) => markers.set(key, value),
      removeItem: key => markers.delete(key),
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  return markers;
}

// Keep only operation kinds and synthetic IDs. Count even attempts that fail authentication.
function observeDecrypts(t) {
  const events = [];
  const decoder = new TextDecoder();
  const open = CipherSuite.prototype.open;
  const decrypt = crypto.subtle.decrypt;
  CipherSuite.prototype.open = function (...args) {
    events.push(['unwrap', JSON.parse(decoder.decode(args[2])).header.item_id]);
    return open.apply(this, args);
  };
  crypto.subtle.decrypt = function (...args) {
    const { purpose, header } = JSON.parse(decoder.decode(args[0].additionalData));
    // HPKE also uses WebCrypto internally. Its wrap was counted at CipherSuite.open.
    if (purpose !== 'wrap') events.push([purpose, header.item_id]);
    return decrypt.apply(this, args);
  };
  t.after(() => {
    CipherSuite.prototype.open = open;
    delete crypto.subtle.decrypt;
  });
  return () => events.splice(0);
}

async function createVault() {
  const records = new Map();
  const writes = [];
  const storage = {
    async writeKeyring(value) {
      this.keyring = { value, version: 1 };
      return this.keyring;
    },
    async readKeyring() { return this.keyring; },
    async publishPointer(value) {
      this.pointer = { value, version: 1 };
      return this.pointer;
    },
    async requireActivePointer(generation) {
      assert.equal(generation, this.pointer.value.generation);
      return { ...this.pointer };
    },
    async resumeCleanup() {},
    async listItemBindings() {
      return Array.from(records, ([id, { version }]) => ({ key: `items/${id}.json`, version }));
    },
    async readContainer(_, id) {
      const record = records.get(id);
      return { ...record, value: parseRecord(record.value) };
    },
    async writeActiveContainer(_, value) {
      const id = value.item_id;
      writes.push(['write', id]);
      const version = (records.get(id)?.version ?? 0) + 1;
      const etag = `v${version}`;
      records.set(id, { value: structuredClone(value), version, etag });
      return { version, etag };
    },
    async deleteActiveContainer(_, id) {
      writes.push(['delete', id]);
      records.delete(id);
      return { cleanupPending: false };
    },
  };
  const session = await VaultSession.create(storage, master);
  const keyring = storage.keyring.value;
  return {
    session, records, writes,
    markerKey: id => `secret-box.article.v1.${keyring.vault_id}.${keyring.generation_id}.${id}`,
    unlock: () => VaultSession.unlock(storage, storage.pointer, storage.keyring, master),
    async addV1(input, id = crypto.randomUUID()) {
      const record = await sealEncryptedRecord(keyring, buildSummary(id, input), buildSecret(input));
      await storage.writeActiveContainer(keyring.generation_id, record);
      return id;
    },
  };
}

test('T01 entering and refreshing a mixed vault unwraps only the recognized article summary', async t => {
  const markers = installMarkers(t);
  const vault = await createVault();
  const modern = await vault.session.createItem(password);
  const known = await vault.session.createItem(article);
  const legacy = await vault.addV1(password);
  const unknown = await vault.addV1(article);
  assert.deepEqual([...markers.keys()], [vault.markerKey(known.id)]);
  vault.session.lock();

  const takeEvents = observeDecrypts(t);
  const session = await vault.unlock();
  for (const phase of ['entry', 'refresh']) {
    const list = await session.loadList();
    assert.deepEqual(takeEvents(), [['unwrap', known.id], ['summary', known.id]], phase);
    assert.equal(session.loadIssues.length, 0);
    assert.deepEqual(ids(list), [known.id, modern.id].sort());
    assert.deepEqual(ids(session.lockedItems), [legacy, unknown].sort());
    assert.ok(isDeepStrictEqual(list.find(row => row.id === known.id), known));
    assert.ok(isDeepStrictEqual(list.find(row => row.id === modern.id), modern));
  }
});

function changeByte(encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  bytes[0] ^= 1;
  return bytes.toString('base64');
}

test('T05 mismatched hints, damaged ciphertext and stale versions block reads, copies, edits and deletes', async () => {
  const { session, records, writes } = await createVault();
  const { id } = await session.createItem(password);
  const other = await session.createItem({ ...password, name: 'Unaffected', password: 'other synthetic password' });
  const original = structuredClone(records.get(id));
  writes.length = 0;
  for (const [scenario, code] of [
    ['forged metadata', 'invalid_envelope'],
    ['changed display hint', 'conflict'],
    ['damaged ciphertext', 'invalid_envelope'],
    ['changed version', 'conflict'],
  ]) {
    const target = structuredClone(original);
    records.set(id, target);
    if (scenario === 'forged metadata') target.value.metadata.account = 'different';
    if (scenario === 'damaged ciphertext') target.value.secret.ciphertext = changeByte(target.value.secret.ciphertext);
    const list = await session.loadList();
    const hint = list.find(row => row.id === id);
    assert.ok(hint);
    if (scenario === 'changed display hint') hint.name = 'different';
    if (scenario === 'changed version') target.version++;
    const before = structuredClone(records);
    let copied = false;
    const actions = {
      read: () => session.readCurrentItem(id),
      copy: () => session.openSecret(id, { cache: false }).then(() => { copied = true; }),
      edit: () => session.updateItem(id, { ...password, name: 'Edited' }),
      trash: () => session.setDeleted(id, true),
      delete: () => session.permanentDelete(id),
      history: () => session.readHistoryVersion(id, original.version),
    };
    for (const [action, perform] of Object.entries(actions)) {
      await assert.rejects(perform, { name: 'VaultError', code }, `${scenario} — ${action}`);
    }
    assert.equal(copied, false);
    assert.deepEqual(writes, []);
    assert.ok(isDeepStrictEqual(records, before));
    assert.ok((await session.openSecret(other.id)).password === 'other synthetic password');
  }
});

test('T07 missing, forged, cross-vault and stale markers leave records intact and retryable', async t => {
  const markers = installMarkers(t);
  const { session, records, writes, markerKey, addV1 } = await createVault();
  const missing = await session.createItem(article);
  const forged = await session.createItem(article);
  const foreign = await session.createItem(article);
  const stale = await session.createItem(article);
  const legacy = await addV1(password);
  const oldMarker = markers.get(markerKey(stale.id));
  const updated = await session.updateItem(stale.id, { ...article, name: 'Revised' });
  assert.ok(oldMarker && markers.get(markerKey(stale.id)) !== oldMarker);

  const other = await createVault();
  await other.addV1(article, foreign.id);
  await other.session.loadList();
  await other.session.identifyItem(foreign.id);
  const foreignMarker = markers.get(other.markerKey(foreign.id));
  assert.ok(foreignMarker);
  markers.set(markerKey(foreign.id), foreignMarker);
  markers.set(markerKey(stale.id), oldMarker);
  markers.set(markerKey(forged.id), changeByte(markers.get(markerKey(forged.id))));
  markers.set(markerKey(legacy), markers.get(markerKey(missing.id)));
  markers.delete(markerKey(missing.id));

  writes.length = 0;
  const before = structuredClone(records);
  const takeEvents = observeDecrypts(t);
  const articles = [missing, forged, foreign, updated];
  assert.equal((await session.loadList()).length, 0);
  assert.deepEqual(takeEvents(), []);
  assert.equal(session.loadIssues.length, 0);
  assert.deepEqual(ids(session.lockedItems), [...ids(articles), legacy].sort());
  for (const expected of articles) {
    const summary = await session.identifyItem(expected.id);
    assert.ok(isDeepStrictEqual(summary, expected));
    assert.deepEqual(takeEvents(), [['unwrap', expected.id], ['summary', expected.id]]);
  }
  assert.equal((await session.identifyItem(legacy)).type, 'password');
  assert.deepEqual(takeEvents(), [['unwrap', legacy], ['summary', legacy]]);
  assert.deepEqual(ids(await session.loadList()), ids(articles));
  assert.deepEqual(ids(session.lockedItems), [legacy]);
  assert.deepEqual(takeEvents(), articles.flatMap(({ id }) => [['unwrap', id], ['summary', id]]));
  assert.deepEqual(writes, []);
  assert.ok(isDeepStrictEqual(records, before));
});

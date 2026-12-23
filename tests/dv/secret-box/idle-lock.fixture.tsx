import { createRoot } from 'react-dom/client';
import App from '../../../app/App';
import { VaultSession } from '../../../app/vault/session';
import { VaultStorage } from '../../../shared/vault/storage';
import type { ItemContainer, Keyring, Pointer, StoredObject, StagedGeneration, StoredPointer } from '../../../shared/vault/types';
import '../../../app/styles.css';

let pauseAt = '';
let resume: (() => void) | undefined;
async function checkpoint(name: string) {
  if (name !== pauseAt) return;
  pauseAt = '';
  await new Promise<void>((resolve) => { resume = resolve; });
  resume = undefined;
  if (name === 'import') throw new Error('Delayed import failure');
}

// One record per generation. Keep real vault operations, including the pointer switch.
const records = new Map<string, StoredObject<ItemContainer>>();
const keyrings = new Map<string, StagedGeneration>();
let pointer: StoredPointer;
function put(generation: string, value: ItemContainer) {
  const version = (records.get(generation)?.version ?? 0) + 1;
  const record = { value, version, etag: String(version) };
  records.set(generation, record);
  return record;
}

Object.assign(VaultStorage.prototype, {
  async writeKeyring(value: Keyring) {
    const staged = { value, version: 1, etag: 'key', objId: value.generation_id };
    keyrings.set(staged.objId, staged);
    return staged;
  },
  async readKeyring(generation: string) { return keyrings.get(generation); },
  async readPointer() { return pointer; },
  async requireActivePointer(generation: string) {
    await checkpoint('import');
    if (pointer.value.generation !== generation) throw new Error('Unexpected generation');
    return pointer;
  },
  async publishPointer(value: Pointer) {
    await checkpoint('publish');
    pointer = { value, version: (pointer?.version ?? 0) + 1, etag: 'pointer', objId: value.generation };
    return pointer;
  },
  async listItemBindings(generation: string) {
    const { value, version } = records.get(generation)!;
    return [{ key: value.item_id + '.json', version }];
  },
  async listContainerVersions(generation: string) { return [{ version: records.get(generation)!.version }]; },
  async readContainer(generation: string) { return structuredClone(records.get(generation)); },
  async writeActiveContainer(generation: string, value: ItemContainer) {
    await checkpoint('save');
    return put(generation, value);
  },
  async writeStagedContainer(staged: StagedGeneration, value: ItemContainer) {
    return { ...put(staged.objId, value), generation: staged };
  },
  async cleanupRetiredGeneration(generation: string) { records.delete(generation); },
  async resumeCleanup() {},
});

const seed = await VaultSession.create(Object.create(VaultStorage.prototype), 'Fixture-old1!');
await seed.createItem({
  type: 'password', name: 'Alpha', tag: '', account: 'alice', password: 'fixture-secret',
  note: 'original note', url: 'https://example.test',
});
seed.lock();

let copies = 0;
let reads = 0;
let revoked: VaultSession | undefined;
const lock = VaultSession.prototype.lock;
VaultSession.prototype.lock = function () {
  lock.call(this);
  revoked = this;
};
const open = VaultSession.prototype.openSecret;
VaultSession.prototype.openSecret = async function (...args) {
  reads++;
  const result = await open.apply(this, args);
  // Simulate an already-decrypted result queued for delivery to React.
  await checkpoint('read');
  return result;
};
Object.defineProperty(navigator, 'clipboard', { value: { async writeText() { copies++; } } });
Object.assign(window, { fixture: {
  pause(name: string) { pauseAt = name; },
  get paused() { return !!resume; },
  release() { resume!(); },
  get status() {
    return { copies, reads, locked: revoked?.isLocked, version: pointer.version };
  },
} });
createRoot(document.getElementById('root')!).render(<App />);

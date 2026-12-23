import { createRoot } from 'react-dom/client';
import { LockScreen } from '../../../app/ui/LockScreen';
import { ChangePasswordDialog } from '../../../app/ui/ChangePasswordDialog';
import { VaultSession } from '../../../app/vault/session';
import { createKeyring, newUuid } from '../../../shared/vault/crypto';
import type { VaultStorage } from '../../../shared/vault/storage';
import type { ItemContainer, Keyring, Pointer, StoredPointer } from '../../../shared/vault/types';
import '../../../app/styles.css';

// Keep generation changes and encrypted records in memory, with one version for the sample login.
const records = new Map<string, ItemContainer>();
const keyrings = new Map<string, Keyring>();
let pointer: StoredPointer;
let session: VaultSession;
let writes = 0;
const stored = <T,>(value: T) => ({ value, version: 1, etag: '1' });
function write(generation: string, value: ItemContainer) {
  writes++;
  records.set(generation, structuredClone(value));
  return stored(value);
}
const bucket = {
  async writeKeyring(value: Keyring) {
    writes++;
    keyrings.set(value.generation_id, value);
    return { generation: value.generation_id, version: 1 };
  },
  async readKeyring(generation: string) { return stored(keyrings.get(generation)!); },
  async publishPointer(value: Pointer) { writes++; pointer = stored(value); return pointer; },
  async requireActivePointer(generation: string) {
    if (pointer.value.generation !== generation) throw new Error('stale generation');
    return pointer;
  },
  async listItemBindings(generation: string) {
    const record = records.get(generation);
    return record ? [{ key: 'items/' + record.item_id + '.json', version: 1 }] : [];
  },
  async listContainerVersions() { return [{ version: 1 }]; },
  async readContainer(generation: string) { return stored(structuredClone(records.get(generation)!)); },
  async writeActiveContainer(generation: string, value: ItemContainer) { return write(generation, value); },
  async writeStagedContainer(stage: { generation: string }, value: ItemContainer) {
    write(stage.generation, value);
    return { generation: stage, version: 1 };
  },
  async cleanupRetiredGeneration(generation: string) { records.delete(generation); keyrings.delete(generation); },
  async deleteGeneration(generation: string) { records.delete(generation); keyrings.delete(generation); },
  async resumeCleanup() {},
};
const storage = bucket as unknown as VaultStorage;
const root = createRoot(document.getElementById('root')!);
const identity = { kind: 'account', did: 'did:bns:fixture', show_name: 'Fixture' } as const;
async function unlock(password: string) {
  session = await VaultSession.unlock(storage, pointer, await bucket.readKeyring(pointer.value.generation), password);
}

function showChange() {
  root.render(<ChangePasswordDialog busy={false} error={null} onClose={() => {}} onExport={async () => {}}
    onChange={async (current, next, acknowledged) => {
      await session.changePassword(current, next, acknowledged);
      session.lock();
      root.render(<span>changed</span>);
    }} />);
}

root.render(<LockScreen mode="setup" identity={identity} busy={false} error={null}
  onCreate={async password => {
    session = await VaultSession.create(storage, password);
    session.lock();
    await unlock(password);
    showChange();
  }} onUnlock={unlock} onSignIn={() => {}} onRecover={() => {}} />);

Object.assign(window, { fixture: {
  writes: () => writes,
  unlock,
  async legacy(original: string, next: string) {
    const generation = newUuid();
    const { keyring } = await createKeyring(original, newUuid(), generation);
    await bucket.writeKeyring(keyring);
    await bucket.publishPointer({ format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: keyring.created_at });
    await unlock(original);
    const { id } = await session.createItem({
      type: 'password', name: 'Sample', tag: '', account: 'fixture', password: 'x', url: 'https://example.test', note: '',
    });
    const archive = await session.exportBackup();
    const before = writes;
    let rejected = false;
    try { await session.changePassword(original, 'short', true); }
    catch (error) { rejected = error instanceof Error && error.message === '主密码未满足全部要求'; }
    if (!rejected || before !== writes) throw new Error('invalid password passed the session gate');
    await session.importBackup(archive, original, original, true);
    if (pointer.value.generation === generation) throw new Error('backup was not published');
    session.lock();
    await unlock(original);
    await session.changePassword(original, next, true);
    session.lock();
    await unlock(next);
    await session.loadList({ cleanup: false });
    const { secret } = await session.readCurrentItem(id);
    return secret.type === 'password' && secret.password === 'x';
  },
} });

import { createRoot } from 'react-dom/client';
import type { Identity } from '../../../app/buckyos-client';
import { VaultShell } from '../../../app/ui/VaultShell';
import { VaultSession } from '../../../app/vault/session';
import { createKeyring, newUuid, sealEncryptedRecord } from '../../../shared/vault/crypto';
import { buildSecret, buildSummary } from '../../../shared/vault/items';
import type { VaultStorage } from '../../../shared/vault/storage';
import type { ItemContainer, ItemInput, StoredObject, StoredPointer } from '../../../shared/vault/types';
import '../../../app/styles.css';

const root = createRoot(document.getElementById('root')!);
const identity = { kind: 'account', did: 'did:bns:fixture-user', show_name: 'Fixture User' } as Extract<Identity, { kind: 'account' }>;
const labels = new Map<string, string>();
const events: string[] = [];
const copies: string[] = [];
let delay: string | undefined;
let resume: (() => void) | undefined;

// Count real HPKE unwraps and section reads. Keep only synthetic labels and purposes.
const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
crypto.subtle.decrypt = async (algorithm, key, data) => {
  const result = await decrypt(algorithm, key, data);
  const aad = (algorithm as AesGcmParams).additionalData;
  if (aad) {
    const { header, purpose } = JSON.parse(new TextDecoder().decode(aad));
    const event = `${labels.get(header.item_id)}:${purpose}`;
    events.push(event);
    if (event === delay) {
      delay = undefined;
      await new Promise<void>((resolve) => { resume = resolve; });
    }
  }
  return result;
};
Object.defineProperty(navigator, 'clipboard', { value: {
  async writeText(value: string) {
    copies.push(value === 'Alpha-synthetic-value' ? 'Alpha' : 'unexpected');
  },
} });

const password = (name: string): ItemInput => ({
  type: 'password', name, tag: 'work', account: name + '@example.test',
  password: name + '-synthetic-value', note: name + '-private-note', url: 'https://example.test',
});
const article = (name: string): ItemInput => ({
  type: 'article', name, tag: 'journal', blocks: [{ type: 'paragraph', text: name + '-body' }],
});

async function start(empty: boolean) {
  const passphrase = 'fixture-unlock-passphrase';
  const { keyring } = await createKeyring(passphrase, newUuid(), newUuid());
  const pointer: StoredPointer = {
    value: { format: 'secret-vault-pointer', pointer_version: 1, generation: keyring.generation_id, updated_at: keyring.created_at },
    version: 1, etag: 'pointer', objId: 'pointer',
  };
  const records = new Map<string, StoredObject<ItemContainer>>();
  const storage = {
    async resumeCleanup() {},
    async requireActivePointer() { return pointer; },
    async listItemBindings() {
      return Array.from(records, ([id, record]) => ({ key: id + '.json', version: record.version }));
    },
    async readContainer(_generation: string, id: string) { return structuredClone(records.get(id)!); },
    async writeActiveContainer(_generation: string, value: ItemContainer) {
      const version = (records.get(value.item_id)?.version ?? 0) + 1;
      const etag = String(version);
      records.set(value.item_id, { value, version, etag });
      return { version, etag };
    },
  };
  const enter = async () => {
    const session = await VaultSession.unlock(storage as unknown as VaultStorage, pointer,
      { value: keyring, version: 1, etag: 'keyring' }, passphrase);
    const onLock = () => root.render(<button onClick={() => void enter()}>Reopen fixture</button>);
    root.render(<VaultShell identity={identity} session={session} onLock={onLock} />);
  };

  if (!empty) {
    const seed = await VaultSession.unlock(storage as unknown as VaultStorage, pointer,
      { value: keyring, version: 1, etag: 'keyring' }, passphrase);
    for (const input of [password('Alpha'), password('Beta'), article('Recognized')]) {
      const { id } = await seed.createItem(input);
      labels.set(id, input.name);
    }
    seed.lock();
    for (const [index, input] of [password('Legacy'), article('Unknown'), article('Discarded')].entries()) {
      const id = `abc0000${index}-1234-4000-8000-000000000001`;
      labels.set(id, input.name);
      const summary = { ...buildSummary(id, input), deleted: index === 2 };
      const record = await sealEncryptedRecord(keyring, summary, buildSecret(input));
      await storage.writeActiveContainer(keyring.generation_id, record);
    }
  }
  await enter();
}

Object.assign(window, { fixture: {
  start, events, copies,
  delayNext(event: string) { delay = event; },
  get paused() { return Boolean(resume); },
  release() { resume!(); resume = undefined; },
} });

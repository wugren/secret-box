import { createKeyring, newUuid, sealRecord } from '../../../shared/vault/crypto';
import { VaultError } from '../../../shared/vault/errors';
import { buildSecret, buildSummary } from '../../../shared/vault/items';
import type { VaultStorage, WriteConditions } from '../../../shared/vault/storage';
import type { ItemContainer, PasswordInput, StoredObject, StoredPointer } from '../../../shared/vault/types';
import type { Binding } from '../../../extension/protocol';
import { ZoneAccess as RealZoneAccess, ZoneAuthorizationError } from '../../../extension/zone';
export { ZoneAuthorizationError } from '../../../extension/zone';

const generation = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
// The DV worker runs in an isolated extension profile. Observe command names only.
const panelClock = new BroadcastChannel('dv-panel');
const realNow = Date.now;
let clockOffset = 0;
Date.now = () => realNow() + clockOffset;
let loginExpired = false;
let accountSwitched = false;
const panelReads = { items: 0, 'toolbar-accounts': 0, 'check-connection': 0 };
const storageReads = { readPointerHead: 0, listPasswordMetadata: 0, readPointer: 0, readContainer: 0, listItemBindings: 0 };
const accountReads = { total: 0, refresh: 0 };
let listingFailure = false;
let headFailure = false;
let snapshotHold: Promise<void> | undefined;
let releaseSnapshotHold: (() => void) | undefined;
self.addEventListener('message', ({ data }) => {
  const command = data?.request?.command?.type;
  if (command === 'items' || command === 'toolbar-accounts' || command === 'check-connection') {
    panelReads[command]++;
  }
});
panelClock.onmessage = ({ data }) => {
  if (data.offset !== undefined) clockOffset = data.offset;
  if (data.logout) loginExpired = true;
  if (data.switchAccount) accountSwitched = true;
  panelClock.postMessage({ ...panelReads, storage: { ...storageReads }, account: { ...accountReads } });
};
const master = 'fixture-master-password';
const origin = 'https://id1.cloud.huawei.com';
const unreadableId = '00000000-0000-4000-8000-000000000777';
const rotatingId = '00000000-0000-4000-8000-000000000778';
const data = setup();
// Playwright cannot route a dedicated worker's requests in the offscreen extension document.
// Relay the original launch requests through the test's extension page.
globalThis.fetch = async (input, init) => {
  const channel = new BroadcastChannel('fixture-launch');
  const { signal, ...options } = init ?? {};
  try {
    return await new Promise<Response>((resolve, reject) => {
      channel.onmessage = ({ data }) => {
        if (data.error) reject(new Error('Network failure'));
        else resolve(new Response(data.body, { status: data.status }));
      };
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      channel.postMessage({ url: String(input), options });
    });
  } finally {
    channel.close();
  }
};
const metadataControl = new BroadcastChannel('fixture-password-metadata');
let heldMetadata: Promise<void> | undefined;
let releaseMetadata: (() => void) | undefined;
metadataControl.onmessage = ({ data: command }) => {
  if (command === 'hold' && !heldMetadata) {
    heldMetadata = new Promise<void>((resolve) => { releaseMetadata = resolve; });
    metadataControl.postMessage('armed');
  } else if (command === 'release') {
    releaseMetadata?.();
    heldMetadata = undefined;
    releaseMetadata = undefined;
  }
};

const snapshotControl = new BroadcastChannel('fixture-snapshot');
snapshotControl.onmessage = ({ data: command }) => {
  void (async () => {
    try {
      const fixture = await data;
      const result = await fixture.control(command);
      snapshotControl.postMessage({ requestId: command.requestId, ok: true, result });
    } catch (error) {
      snapshotControl.postMessage({ requestId: command.requestId, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  })();
};

async function setup() {
  let { keyring } = await createKeyring(master, newUuid(), generation);
  let activeGeneration = generation;
  let pointer: StoredPointer = {
    value: { format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: keyring.created_at },
    version: 1, etag: 'pointer', objId: 'fixture-pointer',
  };
  const records = new Map<string, StoredObject<ItemContainer>[]>();
  const fixtureInputs = [
    ['Alice personal', 'alice', 'fixture-A1!', origin],
    ['Bob work', 'bob', 'fixture-B2!', origin],
    ['First duplicate', 'duplicate', 'fixture-D1!', origin],
    ['Second duplicate', 'duplicate', 'fixture-D2!', origin],
    ['Conflict fixture', 'conflict', 'fixture-C1!', origin],
    ['Existing inaccessible account', 'unreadable', 'fixture-U1!', origin],
    ['Other site account', 'outsider', 'fixture-O1!', 'https://other.example.test'],
    ['Related site account', 'related-user', 'fixture-R1!', 'https://login.psl-fixture.test'],
    ['Exact site account', 'exact-user', 'fixture-E1!', 'https://accounts.psl-fixture.test'],
    ['Private registry account', 'private-user', 'fixture-P1!', 'https://first.github.io'],
    ['Wildcard registry account', 'wildcard-user', 'fixture-W1!', 'https://one.alpha.ck'],
    ['Registry exception account', 'exception-user', 'fixture-X1!', 'https://one.www.ck'],
    ['First ranked match', 'ranked-user', 'fixture-Lower1!', 'https://older.realm-rank.test'],
    ['Preferred ranked match', 'ranked-user', 'fixture-Preferred2!', 'https://preferred.realm-rank.test'],
    ['Empty username fixture', '', 'fixture-ExactEmpty1!', 'https://empty.realm-rank.test'],
    ['Toolbar rotating record', 'rotating-user', 'fixture-Old1!', 'https://change.fixture.test'],
    ['PayPal Developer record', 'paypal-attribution@example.test', 'valid-fixture-password', 'https://developer.paypal.com'],
    ['Opaque secret account', 'opaque-user', 'fixture-S1!', 'https://opaque.example.test'],
    ['Opaque writable account', 'opaque-writable', 'fixture-S2!', 'https://opaque.example.test'],
  ];
  function latest(id: string) {
    const record = records.get(id)?.at(-1);
    if (!record) throw new VaultError('not_found', 'fixture record missing');
    return record;
  }
  function append(record: ItemContainer) {
    const versions = records.get(record.item_id) ?? [];
    const stored = { value: structuredClone(record), version: versions.length + 1, etag: record.record_version_id };
    versions.push(stored);
    records.set(record.item_id, versions);
    pointer = { ...pointer, version: pointer.version + 1 };
    return stored;
  }
  for (const [name, account, password, url] of fixtureInputs) {
    const input: PasswordInput = { type: 'password', name, account, password, url, tag: 'fixture', note: 'fixture note' };
    const id = account === 'unreadable' ? unreadableId : account === 'rotating-user' ? rotatingId : newUuid();
    const summary = buildSummary(id, input);
    if (name === 'Preferred ranked match') summary.updated_at = '2026-01-01T00:00:00.000Z';
    const record = await sealRecord(keyring, summary, buildSecret(input));
    if (name === 'Opaque secret account' && record.container_version === 2) {
      const ciphertext = record.secret.ciphertext;
      record.secret = { ...record.secret, ciphertext: (ciphertext[0] === 'A' ? 'B' : 'A') + ciphertext.slice(1) };
    }
    append(record);
  }
  let conflictExercised = false;
  let toolbarReads = 0;
  async function waitSnapshotGate() {
    if (snapshotHold) await snapshotHold;
  }
  function pointerHead() {
    return { version: pointer.version, etag: pointer.etag, objId: pointer.objId };
  }
  function recordsForAccount(account: string) {
    return [...records.keys()].flatMap((id) => {
      const { value } = latest(id);
      return value.container_version === 2 && value.metadata.account === account
        ? [{ id, name: value.metadata.name, deleted: value.metadata.deleted, recordVersion: value.record_version_id }] : [];
    });
  }
  async function control(command: Record<string, unknown>) {
    switch (command.action) {
      case 'info':
        return { pointer: pointerHead(), generation: activeGeneration, records: records.size };
      case 'fail':
        listingFailure = command.listing === true;
        headFailure = command.head === true;
        return true;
      case 'hold':
        snapshotHold = new Promise<void>((resolve) => { releaseSnapshotHold = resolve; });
        return true;
      case 'release':
        releaseSnapshotHold?.();
        releaseSnapshotHold = undefined;
        snapshotHold = undefined;
        return true;
      case 'add': {
        const input = command.input as PasswordInput;
        const id = typeof command.id === 'string' ? command.id : newUuid();
        const record = await sealRecord(keyring, buildSummary(id, input), buildSecret(input));
        append(record);
        return { id, recordVersion: record.record_version_id, pointer: pointerHead() };
      }
      case 'update': {
        const id = String(command.id);
        const stored = latest(id).value;
        if (stored.container_version !== 2) throw new Error('expected password record');
        const input = command.input as PasswordInput;
        const record = await sealRecord(keyring, buildSummary(id, input, stored.metadata), buildSecret(input));
        append(record);
        return { id, recordVersion: record.record_version_id, pointer: pointerHead() };
      }
      case 'delete': {
        const id = String(command.id);
        const stored = latest(id).value;
        if (stored.container_version !== 2) throw new Error('expected password record');
        const { name, account, tag, url } = stored.metadata;
        const input: PasswordInput = { type: 'password', name, account, password: 'fixture-deleted', url, tag, note: '' };
        const summary = buildSummary(id, input, stored.metadata);
        summary.deleted = true;
        const record = await sealRecord(keyring, summary, buildSecret(input));
        append(record);
        return { id, recordVersion: record.record_version_id, pointer: pointerHead() };
      }
      case 'account': {
        const account = String(command.account);
        return recordsForAccount(account);
      }
      case 'newGeneration': {
        const next = newUuid();
        const created = await createKeyring(command.legacy === true ? 'old' : master, newUuid(), next);
        keyring = created.keyring;
        activeGeneration = next;
        records.clear();
        pointer = {
          value: { format: 'secret-vault-pointer', pointer_version: 1, generation: next, updated_at: keyring.created_at },
          version: 1, etag: 'pointer-new', objId: 'fixture-pointer-2',
        };
        return { generation: next, pointer: pointerHead() };
      }
      default:
        throw new Error(`Unknown snapshot control action: ${String(command.action)}`);
    }
  }
  return {
    control,
    readPointerHead: async () => {
      await waitSnapshotGate();
      if (headFailure) throw new VaultError('storage_unavailable', 'fixture head failure');
      return pointerHead();
    },
    readPointer: async () => {
      await waitSnapshotGate();
      return pointer;
    },
    readKeyring: async () => ({ value: keyring, version: 1, etag: 'keyring' }),
    requireActivePointer: async () => {
      await waitSnapshotGate();
      return pointer;
    },
    listItemBindings: async () => {
      await waitSnapshotGate();
      return [...records.keys()].map((id) => ({ key: `generations/${activeGeneration}/items/${id}.json`,
        version: latest(id).version }));
    },
    listPasswordMetadata: async () => {
      if (heldMetadata) {
        metadataControl.postMessage('waiting');
        await heldMetadata;
      }
      await waitSnapshotGate();
      if (listingFailure) throw new VaultError('storage_unavailable', 'fixture listing failure');
      return [...records.keys()].flatMap((id) => {
        const { value } = latest(id);
        return value.container_version === 2 && !value.metadata.deleted
          ? [{ metadata: value.metadata, recordVersion: value.record_version_id }] : [];
      });
    },
    listLockedPasswordItems: async () => [...records.keys()].flatMap((id) => {
      const { value } = latest(id);
      if (value.container_version !== 2 || value.metadata.deleted) return [];
      const { name, account, tag } = value.metadata;
      return [{ id, name, account, tag }];
    }),
    readContainer: async (_generation: string, id: string, version?: number) => {
      if (id === rotatingId && version === undefined && ++toolbarReads === 2) {
        const input: PasswordInput = { type: 'password', name: 'Toolbar rotating record', account: 'updated-user',
          password: 'fixture-Replacement2!', url: 'https://change.fixture.test', tag: 'fixture', note: '' };
        append(await sealRecord(keyring, buildSummary(id, input), buildSecret(input)));
      }
      const record = version === undefined ? latest(id) : records.get(id)?.find((item) => item.version === version);
      if (!record) throw new VaultError('not_found', 'fixture version missing');
      return structuredClone(record);
    },
    writeActiveContainer: async (_generation: string, record: ItemContainer, conditions: WriteConditions,
      _release: boolean, beforeCommit?: () => Promise<void>) => {
      if (record.container_version === 2 && record.metadata.account === 'concurrent-new' && conditions.ifNoneMatch === '*' &&
          ![...records.keys()].some((id) => {
            const latestRecord = latest(id).value;
            return latestRecord.container_version === 2 && latestRecord.metadata.account === 'concurrent-new';
          })) {
        const input: PasswordInput = { type: 'password', name: 'Written concurrently', account: 'concurrent-new',
          password: 'external-first-write', url: origin, tag: 'fixture', note: 'fixture note' };
        append(await sealRecord(keyring, buildSummary(newUuid(), input), buildSecret(input)));
      }
      const observedPointer = pointer.version;
      await beforeCommit?.();
      if (record.container_version === 2 && record.metadata.account === 'conflict' && !conflictExercised) {
        conflictExercised = true;
        const input: PasswordInput = { type: 'password', name: 'Conflict fixture', account: 'conflict',
          password: 'external-edit', url: origin, tag: 'fixture', note: 'fixture note' };
        const stored = latest(record.item_id).value;
        if (stored.container_version !== 2) throw new Error('expected password record');
        append(await sealRecord(keyring, buildSummary(record.item_id, input, stored.metadata), buildSecret(input)));
      }
      if (observedPointer !== pointer.version || conditions.ifNoneMatch === '*' && records.has(record.item_id) ||
          conditions.ifMatch && latest(record.item_id).etag !== conditions.ifMatch) {
        throw new VaultError('conflict', 'fixture record version changed');
      }
      const previous = records.get(record.item_id)?.at(-1);
      const previousVersion = previous && JSON.stringify(previous);
      const result = append(record);
      if (previous && (!conditions.ifMatch || result.version !== previous.version + 1 ||
          JSON.stringify(records.get(record.item_id)?.find((stored) => stored.version === previous.version)) !== previousVersion)) {
        throw new Error('update did not preserve prior record version');
      }
      return { ...result, pointer: pointerHead() };
    },
  };
}

export class ZoneAccess {
  constructor(private readonly appOrigin: string) {}

  prepareAppLaunch(binding: Binding) {
    return new RealZoneAccess(this.appOrigin).prepareAppLaunch(binding);
  }

  async account(options: { refresh?: boolean } = {}): Promise<Binding> {
    accountReads.total += 1;
    if (options.refresh === true) accountReads.refresh += 1;
    if (loginExpired) throw new ZoneAuthorizationError('BuckyOS 会话已失效，请重新登录后再打开密匣');
    return { appOrigin: this.appOrigin, userId: accountSwitched ? 'fixture-account-2' : 'fixture-account',
      zoneHost: 'vault.example.test', label: 'Fixture' };
  }

  storage(): VaultStorage {
    const unreadable = this.appOrigin === 'https://unreadable.example.test';
    return new Proxy({}, {
      get(_target, property) {
        if (property === 'then') return undefined;
        const name = String(property);
        return async (...args: unknown[]) => {
          if (name in storageReads) storageReads[name as keyof typeof storageReads]++;
          if (unreadable && property === 'readContainer' && args[1] === unreadableId) {
            throw new VaultError('not_found', 'fixture record temporarily unavailable');
          }
          if (unreadable && property === 'listPasswordMetadata') {
            const rows = await data.then((fixture) => fixture.listPasswordMetadata());
            return rows.filter((row) => row.metadata.id !== unreadableId);
          }
          const fixture = await data;
          const method = fixture[property as keyof typeof fixture] as (...values: unknown[]) => unknown;
          if (typeof method !== 'function') throw new Error(`Unexpected storage method ${String(property)}`);
          return method(...args);
        };
      },
    }) as VaultStorage;
  }
}

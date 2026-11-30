import { openItemRecord } from '../../shared/vault/items';
import { assertGeneration, canonicalJson, sealRecord } from '../../shared/vault/crypto';
import { VaultError } from '../../shared/vault/errors';
import { itemIdFromBinding, VaultStorage } from '../../shared/vault/storage';
import type { ItemContainer, Keyring, StagedGeneration } from '../../shared/vault/types';

interface ItemVersions {
  id: string;
  versions: number[];
}

export async function listGenerationVersions(storage: VaultStorage, generation: string): Promise<ItemVersions[]> {
  const items = await storage.listItemBindings(generation);
  const plan: ItemVersions[] = [];
  for (const item of items) {
    const id = itemIdFromBinding(item);
    const versions = (await storage.listContainerVersions(generation, id))
      .filter((row) => !row.is_delete_marker)
      .map((row) => row.version)
      .sort((left, right) => left - right);
    if (!versions.includes(item.version)) {
      throw new VaultError('conflict', '条目历史已变更，请重新加载');
    }
    plan.push({ id, versions });
  }
  return plan;
}

export async function* readGenerationRecords(
  storage: VaultStorage,
  generation: string,
  plan: ItemVersions[],
): AsyncIterable<ItemContainer> {
  for (const item of plan) {
    for (const version of item.versions) {
      yield (await storage.readContainer(generation, item.id, version)).value;
    }
  }
}

export async function writeReplacementGeneration(
  storage: VaultStorage,
  source: { keyring: Keyring; recipient: CryptoKey; records: AsyncIterable<ItemContainer> | Iterable<ItemContainer> },
  target: { keyring: Keyring; recipient: CryptoKey },
  onVersion?: () => void,
): Promise<StagedGeneration> {
  const generation = target.keyring.generation_id;
  let staged = await storage.writeKeyring(target.keyring);
  const storedKeyring = await storage.readKeyring(generation);
  if (storedKeyring.version !== staged.version || canonicalJson(storedKeyring.value) !== canonicalJson(target.keyring)) {
    throw new VaultError('invalid_envelope', '新代际 keyring 回读校验失败');
  }

  const lastVersions = new Map<string, number>();
  for await (const record of source.records) {
    assertGeneration(record, source.keyring);
    const { summary, secret } = await openItemRecord(record, source.recipient);
    const replacement = await sealRecord(target.keyring, summary, secret);
    const priorVersion = lastVersions.get(record.item_id);
    const written = await storage.writeStagedContainer(staged, replacement,
      priorVersion === undefined ? { ifNoneMatch: '*' } : { ifVersion: priorVersion });
    staged = written.generation;
    lastVersions.set(record.item_id, written.version);

    const stored = await storage.readContainer(generation, record.item_id, written.version);
    if (canonicalJson(stored.value) !== canonicalJson(replacement)) {
      throw new VaultError('invalid_envelope', `条目 ${record.item_id} 新版本回读校验失败`);
    }
    await openItemRecord(stored.value, target.recipient);
    onVersion?.();
  }
  return staged;
}

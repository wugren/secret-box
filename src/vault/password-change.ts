import {
  canonicalJson,
  decryptSection,
  encryptSection,
  secretAad,
  summaryAad,
  toBase64,
  unwrapDek,
  wrapDek,
} from './crypto';
import { VaultError } from './errors';
import { validateSecret, validateSummary } from './backup';
import { itemIdFromBinding, VaultStorage } from './storage';
import type { ItemContainer, ItemSecret, ItemSummary, Keyring } from './types';

export interface PasswordChangeInput {
  oldGeneration: string;
  oldKeyring: Keyring;
  oldDek: CryptoKey;
  newGeneration: string;
  newSalt: Uint8Array;
  newKek: CryptoKey;
  newRawDek: Uint8Array;
  newDek: CryptoKey;
  onProgress?: (done: number, total: number) => void;
}

function assertKeysEqual(left: Uint8Array, right: Uint8Array): void {
  if (left.length !== right.length || !left.every((value, index) => value === right[index])) {
    throw new VaultError('password_change_failed', '新密钥校验失败');
  }
}

export class PasswordChangeRunner {
  private readonly storage: VaultStorage;
  private readonly input: PasswordChangeInput;
  private initialFingerprint: string | null = null;

  constructor(storage: VaultStorage, input: PasswordChangeInput) {
    this.storage = storage;
    this.input = input;
  }

  async run(): Promise<Keyring> {
    const { storage, input } = this;
    this.initialFingerprint = await this.fingerprint(input.oldGeneration);
    const bindings = await storage.listItemBindings(input.oldGeneration);
    const planned: Array<{ id: string; versions: number[] }> = [];
    let total = 0;
    for (const binding of bindings) {
      const id = itemIdFromBinding(binding);
      const versions = (await storage.listContainerVersions(input.oldGeneration, id))
        .filter((version) => !version.is_delete_marker)
        .map((version) => version.version)
        .sort((left, right) => left - right);
      if (versions.length === 0) {
        throw new VaultError('password_change_failed', `条目 ${id} 没有可重加密的版本`);
      }
      planned.push({ id, versions });
      total += versions.length;
    }

    let done = 0;
    for (const item of planned) {
      let first = true;
      for (const version of item.versions) {
        const stored = await storage.readContainer(input.oldGeneration, item.id, version);
        const summary = await this.decryptSummary(stored.value, item.id);
        const secret = await this.decryptSecret(stored.value, summary);
        const summaryHash = canonicalJson(summary);
        const secretHash = canonicalJson(secret);

        const nextSummary = await encryptSection(
          input.newDek,
          summary,
          summaryAad(input.oldKeyring.vault_id, item.id),
        );
        const nextSecret = await encryptSection(
          input.newDek,
          secret,
          secretAad(input.oldKeyring.vault_id, item.id),
        );
        const container: ItemContainer = {
          format: 'secret-vault-item',
          container_version: 1,
          vault_id: input.oldKeyring.vault_id,
          item_id: item.id,
          summary: nextSummary,
          secret: nextSecret,
          updated_at: stored.value.updated_at,
        };
        const written = await storage.writeContainer(
          input.newGeneration,
          item.id,
          container,
          first ? { ifNoneMatch: '*' } : undefined,
        );
        first = false;

        const verify = await storage.readContainer(input.newGeneration, item.id, written.version);
        const verifiedSummary = validateSummary(
          await decryptSection<ItemSummary>(
            input.newDek,
            verify.value.summary,
            summaryAad(input.oldKeyring.vault_id, item.id),
          ),
          item.id,
        );
        const verifiedSecret = validateSecret(
          await decryptSection<ItemSecret>(
            input.newDek,
            verify.value.secret,
            secretAad(input.oldKeyring.vault_id, item.id),
          ),
          verifiedSummary.type,
        );
        if (canonicalJson(verifiedSummary) !== summaryHash || canonicalJson(verifiedSecret) !== secretHash) {
          throw new VaultError('password_change_failed', `条目 ${item.id} 版本 ${version} 校验不一致`);
        }

        done += 1;
        input.onProgress?.(done, total);
      }
    }

    const now = new Date().toISOString();
    const keyring: Keyring = {
      format: 'secret-vault-keyring',
      keyring_version: 1,
      vault_id: input.oldKeyring.vault_id,
      kdf: {
        name: 'PBKDF2-SHA-256',
        iterations: 600_000,
        salt: toBase64(input.newSalt),
      },
      key_wrap: await wrapDek(input.newKek, input.newRawDek, input.oldKeyring.vault_id),
      created_at: now,
      updated_at: now,
    };
    await storage.writeKeyring(input.newGeneration, keyring);

    const verifiedRaw = await unwrapDek(input.newKek, keyring.key_wrap, input.oldKeyring.vault_id);
    assertKeysEqual(verifiedRaw, input.newRawDek);
    return keyring;
  }

  async assertUnchanged(): Promise<void> {
    if (this.initialFingerprint === null) {
      throw new VaultError('password_change_failed', '改密状态未初始化');
    }
    const current = await this.fingerprint(this.input.oldGeneration);
    if (current !== this.initialFingerprint) {
      throw new VaultError('conflict', '改密期间保险箱被其他窗口修改，请重新加载后重试');
    }
  }

  private async fingerprint(generation: string): Promise<string> {
    const bindings = (await this.storage.listItemBindings(generation))
      .map((binding) => ({ id: itemIdFromBinding(binding) }))
      .sort((left, right) => left.id.localeCompare(right.id));
    const parts: string[] = [];
    for (const binding of bindings) {
      const versions = (await this.storage.listContainerVersions(generation, binding.id))
        .filter((version) => !version.is_delete_marker)
        .map((version) => `${version.version}:${version.etag}`)
        .sort();
      parts.push(`${binding.id}=${versions.join(',')}`);
    }
    return parts.join('|');
  }

  private async decryptSummary(container: ItemContainer, item_id: string): Promise<ItemSummary> {
    const summary = await decryptSection<ItemSummary>(
      this.input.oldDek,
      container.summary,
      summaryAad(this.input.oldKeyring.vault_id, item_id),
    );
    return validateSummary(summary, item_id);
  }

  private async decryptSecret(container: ItemContainer, summary: ItemSummary): Promise<ItemSecret> {
    const secret = await decryptSection<ItemSecret>(
      this.input.oldDek,
      container.secret,
      secretAad(this.input.oldKeyring.vault_id, summary.id),
    );
    return validateSecret(secret, summary.type);
  }
}

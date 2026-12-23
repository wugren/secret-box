import { canonicalJson, createKeyring, newUuid, unlockRecipient } from '../../shared/vault/crypto';
import { messageOf, VaultError } from '../../shared/vault/errors';
import { VaultSession as SharedVaultSession } from '../../shared/vault/session';
import type { VaultStorage } from '../../shared/vault/storage';
import type { Keyring, Pointer, StagedGeneration, StoredObject, StoredPointer } from '../../shared/vault/types';
import { buildBackup, parseAndValidateBackup, unlockBackup } from './backup';
import { requireNewMasterPassword } from './master-password';
import { listGenerationVersions, readGenerationRecords, writeReplacementGeneration } from './password-change';
import type { ImportResult, PasswordChangeResult } from './types';

function nowIso(): string {
  return new Date().toISOString();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const onDemand = true;

async function switchPointer(
  storage: VaultStorage,
  pointer: Pointer,
  generation: StagedGeneration,
  previous?: StoredPointer,
): Promise<StoredPointer> {
  try {
    return await storage.publishPointer(pointer, generation, previous);
  } catch (error) {
    let current: StoredPointer | null;
    try {
      current = await storage.readPointer();
    } catch (readError) {
      throw new VaultError(
        'uncertain_state',
        '指针切换结果不确定；新代际已保留，请重新加载确认',
        readError,
      );
    }
    if (current?.value.generation === pointer.generation) {
      return current;
    }
    if (!(error instanceof VaultError) || error.code === 'storage_unavailable' || error.code === 'uncertain_state') {
      throw new VaultError('uncertain_state', '指针切换结果不确定；新代际已保留，请重新加载确认', error);
    }
    return discardGeneration(storage, pointer.generation, error);
  }
}

async function discardGeneration(storage: VaultStorage, generation: string, error: unknown): Promise<never> {
  try {
    await storage.deleteGeneration(generation);
  } catch (cleanupError) {
    const code = error instanceof VaultError ? error.code : 'storage_unavailable';
    throw new VaultError(code, `${messageOf(error)}；暂存代际清理失败：${messageOf(cleanupError)}`, error);
  }
  throw error;
}

export class VaultSession extends SharedVaultSession {
  static async create(storage: VaultStorage, password: string): Promise<VaultSession> {
    requireNewMasterPassword(password);
    const generation = newUuid();
    const { keyring, recipient } = await createKeyring(password, newUuid(), generation, onDemand);
    let staged: StagedGeneration;
    try {
      staged = await storage.writeKeyring(keyring);
      const written = await storage.readKeyring(generation);
      if (written.version !== staged.version || canonicalJson(written.value) !== canonicalJson(keyring)) {
        throw new VaultError('storage_unavailable', 'keyring 写入校验失败');
      }
    } catch (error) {
      return discardGeneration(storage, generation, error);
    }
    const pointer = await switchPointer(storage, {
      format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: keyring.created_at,
    }, staged);
    return new VaultSession(storage, pointer, keyring, recipient, onDemand);
  }

  static override async unlock(
    storage: VaultStorage,
    pointer: StoredPointer,
    stored: StoredObject<Keyring>,
    password: string,
  ): Promise<VaultSession> {
    const recipient = await this.unlockGeneration(storage, pointer, stored, password, onDemand);
    return new VaultSession(storage, pointer, stored.value, recipient, onDemand);
  }

  async exportBackup(onProgress?: (done: number, total: number) => void): Promise<Blob> {
    this.activeRecipient();
    const keyring = this.keyring;
    const generation = keyring.generation_id;
    const before = await this.storage.requireActivePointer(generation);
    const archive = await buildBackup(this.storage, generation, keyring, () => this.activeRecipient(), onProgress);
    const after = await this.storage.requireActivePointer(generation);
    if (after.version !== before.version) throw new VaultError('conflict', '备份期间保险箱有变更，请重新导出');
    return archive;
  }

  async importBackup(archive: Blob, backupPassword: string, targetPassword: string, confirmed: boolean): Promise<ImportResult> {
    this.activeRecipient();
    if (!confirmed) throw new VaultError('import_failed', '需要显式确认导入会覆盖当前数据');
    const previous = await this.storage.requireActivePointer(this.currentGeneration);
    const targetKeyring = this.keyring;
    await unlockRecipient(targetPassword, targetKeyring);
    const backup = await parseAndValidateBackup(archive);
    const source = {
      keyring: backup.keyring,
      recipient: await unlockBackup(backup, backupPassword),
      records: backup.items.flatMap((item) => item.versions.map(({ container }) => container)),
    };
    const target = await createKeyring(targetPassword, targetKeyring.vault_id, newUuid(), onDemand);
    return this.replaceGeneration(previous, source, target);
  }

  async changePassword(
    currentPassword: string,
    newPassword: string,
    backupPromptAcknowledged: boolean,
    onProgress?: (done: number, total: number) => void,
  ): Promise<PasswordChangeResult> {
    this.activeRecipient();
    if (!backupPromptAcknowledged || !newPassword) {
      throw new VaultError('password_change_failed', '修改主密码需要确认备份提示并填写新主密码');
    }
    requireNewMasterPassword(newPassword);
    const keyring = this.keyring;
    const generation = keyring.generation_id;
    const previous = await this.storage.requireActivePointer(generation);
    const recipient = await unlockRecipient(currentPassword, keyring);
    const plan = await listGenerationVersions(this.storage, generation);
    const total = plan.reduce((count, item) => count + item.versions.length, 0);
    const target = await createKeyring(newPassword, keyring.vault_id, newUuid(), onDemand);
    let done = 0;
    return this.replaceGeneration(previous, { keyring, recipient, records: readGenerationRecords(this.storage, generation, plan) }, target, () => {
      done += 1;
      onProgress?.(done, total);
    });
  }

  async retryCleanup(generation: string): Promise<void> {
    this.activeRecipient();
    const active = await this.storage.requireActivePointer(this.currentGeneration);
    if (!UUID_RE.test(generation) || generation === active.value.generation) {
      throw new VaultError('invalid_envelope', '不能清理当前代际或非法代际');
    }
    await this.storage.cleanupRetiredGeneration(generation);
  }

  private async replaceGeneration(
    previous: StoredPointer,
    source: Parameters<typeof writeReplacementGeneration>[1],
    target: Parameters<typeof writeReplacementGeneration>[2],
    onVersion?: () => void,
  ): Promise<ImportResult> {
    const generation = target.keyring.generation_id;
    this.activeRecipient();
    let staged: StagedGeneration;
    try {
      staged = await writeReplacementGeneration(this.storage, source, target, () => {
        this.activeRecipient();
        onVersion?.();
      });
      this.activeRecipient();
    } catch (error) {
      return discardGeneration(this.storage, generation, error);
    }

    let pointer: StoredPointer;
    try {
      pointer = await switchPointer(this.storage, {
        format: 'secret-vault-pointer', pointer_version: 1, generation, updated_at: nowIso(),
      }, staged, previous);
    } catch (error) {
      return this.handleWriteError(error);
    }

    this.useGeneration(pointer, target.keyring, target.recipient);
    const oldGeneration = previous.value.generation;
    try {
      await this.storage.cleanupRetiredGeneration(oldGeneration);
      return {};
    } catch (error) {
      return {
        cleanupGeneration: oldGeneration,
        cleanupWarning: `新代际已生效，但旧代际清理未完成：${messageOf(error)}`,
      };
    }
  }
}

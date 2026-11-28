import {
  canonicalJson,
  decryptSection,
  deriveKek,
  fromBase64,
  importDek,
  keywrapAad,
  secretAad,
  sha256Hex,
  summaryAad,
  unwrapDek,
  validateCipherSection,
} from './crypto';
import { VaultError } from './errors';
import { itemIdFromBinding, VaultStorage } from './storage';
import type {
  BackupFile,
  BackupItem,
  CipherSection,
  ContentBlock,
  ItemContainer,
  ItemSecret,
  ItemSummary,
  Keyring,
} from './types';

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new VaultError('invalid_backup', `${label} 结构不正确`);
  }
  return value as Record<string, unknown>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUuid(value: unknown, label: string): string {
  const text = assertString(value, label);
  if (!UUID_RE.test(text)) {
    throw new VaultError('invalid_backup', `${label} 必须是 UUID`);
  }
  return text;
}

function assertBackupCipher(section: CipherSection, expectedAad: string, label: string): void {
  try {
    validateCipherSection(section, expectedAad);
  } catch (error) {
    throw new VaultError('invalid_backup', `${label} 加密段无效`, error);
  }
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) {
    throw new VaultError('invalid_backup', `${label} 缺失`);
  }
  return value;
}

function validateBlocks(value: unknown): ContentBlock[] {
  if (!Array.isArray(value)) {
    throw new VaultError('invalid_envelope', '文章正文结构不正确');
  }
  return value.map((raw, index) => {
    const block = assertObject(raw, `文章块 ${index}`);
    if (block.type === 'list') {
      if (!Array.isArray(block.items) || !block.items.every((item) => typeof item === 'string')) {
        throw new VaultError('invalid_envelope', '文章列表块结构不正确');
      }
      return { type: 'list', items: block.items as string[] };
    }
    if (['heading', 'paragraph', 'quote', 'code'].includes(String(block.type)) && typeof block.text === 'string') {
      return { type: block.type as 'heading' | 'paragraph' | 'quote' | 'code', text: block.text };
    }
    throw new VaultError('invalid_envelope', '文章块类型不正确');
  });
}

export function validateSummary(value: unknown, expectedId?: string): ItemSummary {
  const row = assertObject(value, '摘要');
  if (row.schema !== 1) {
    throw new VaultError('invalid_envelope', '摘要版本不受支持');
  }
  const summary: ItemSummary = {
    schema: 1,
    id: assertString(row.id, '摘要 id'),
    type: row.type === 'password' || row.type === 'article' ? row.type : (() => {
      throw new VaultError('invalid_envelope', '摘要类型不正确');
    })(),
    name: assertString(row.name, '摘要名称'),
    account: typeof row.account === 'string' ? row.account : '',
    tag: typeof row.tag === 'string' ? row.tag : '未分类',
    favorite: typeof row.favorite === 'boolean' ? row.favorite : false,
    deleted: typeof row.deleted === 'boolean' ? row.deleted : false,
    created_at: assertString(row.created_at, '摘要 created_at'),
    updated_at: assertString(row.updated_at, '摘要 updated_at'),
  };
  if (expectedId && summary.id !== expectedId) {
    throw new VaultError('invalid_envelope', '摘要 id 与对象不匹配');
  }
  return summary;
}

export function validateSecret(value: unknown, type: ItemSummary['type']): ItemSecret {
  const row = assertObject(value, '秘密段');
  if (row.schema !== 1 || row.type !== type) {
    throw new VaultError('invalid_envelope', '秘密段类型不正确');
  }
  if (type === 'password') {
    return {
      schema: 1,
      type: 'password',
      password: assertString(row.password, '密码'),
      url: typeof row.url === 'string' ? row.url : '',
      note: typeof row.note === 'string' ? row.note : '',
    };
  }
  if (!Array.isArray(row.blocks)) {
    throw new VaultError('invalid_envelope', '文章正文结构不正确');
  }
  return { schema: 1, type: 'article', blocks: validateBlocks(row.blocks) };
}

const MIN_KDF_ITERATIONS = 100_000;
const MAX_KDF_ITERATIONS = 2_000_000;

function validateKeyring(value: unknown): Keyring {
  const row = assertObject(value, 'keyring');
  if (row.format !== 'secret-vault-keyring' || row.keyring_version !== 1) {
    throw new VaultError('invalid_backup', 'keyring 版本不受支持');
  }
  const vault_id = assertUuid(row.vault_id, 'keyring vault_id');
  const kdf = assertObject(row.kdf, 'keyring kdf');
  if (
    kdf.name !== 'PBKDF2-SHA-256'
    || typeof kdf.iterations !== 'number'
    || !Number.isInteger(kdf.iterations)
    || kdf.iterations < MIN_KDF_ITERATIONS
    || kdf.iterations > MAX_KDF_ITERATIONS
  ) {
    throw new VaultError('invalid_backup', 'keyring KDF 参数不受支持');
  }
  const salt = assertString(kdf.salt, 'keyring salt');
  let saltBytes: Uint8Array;
  try {
    saltBytes = fromBase64(salt);
  } catch (error) {
    throw new VaultError('invalid_backup', 'keyring salt 不是合法 base64', error);
  }
  if (saltBytes.length !== 16) {
    throw new VaultError('invalid_backup', 'keyring salt 长度不正确');
  }
  const key_wrap = row.key_wrap as CipherSection;
  assertBackupCipher(key_wrap, keywrapAad(vault_id), 'keyring key_wrap');
  return {
    format: 'secret-vault-keyring',
    keyring_version: 1,
    vault_id,
    kdf: { name: 'PBKDF2-SHA-256', iterations: kdf.iterations, salt },
    key_wrap,
    created_at: typeof row.created_at === 'string' ? row.created_at : '',
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
  };
}

function validateContainer(value: unknown, vault_id: string, item_id: string): ItemContainer {
  const row = assertObject(value, '条目对象');
  if (row.format !== 'secret-vault-item' || row.container_version !== 1) {
    throw new VaultError('invalid_backup', '条目对象版本不受支持');
  }
  if (row.vault_id !== vault_id || row.item_id !== item_id) {
    throw new VaultError('invalid_backup', '条目对象绑定信息不匹配');
  }
  const summary = row.summary as CipherSection;
  const secret = row.secret as CipherSection;
  assertBackupCipher(summary, summaryAad(vault_id, item_id), 'summary');
  assertBackupCipher(secret, secretAad(vault_id, item_id), 'secret');
  return {
    format: 'secret-vault-item',
    container_version: 1,
    vault_id,
    item_id,
    summary,
    secret,
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : '',
  };
}

export async function buildBackup(
  storage: VaultStorage,
  generation: string,
  keyring: Keyring,
  onProgress?: (done: number, total: number) => void,
): Promise<BackupFile> {
  const bindings = await storage.listItemBindings(generation);
  const items: BackupItem[] = [];
  let done = 0;
  for (const binding of bindings) {
    const id = itemIdFromBinding(binding);
    const versions = (await storage.listContainerVersions(generation, id))
      .filter((version) => !version.is_delete_marker)
      .sort((left, right) => left.version - right.version);
    const collected: BackupItem['versions'] = [];
    for (const version of versions) {
      const stored = await storage.readContainer(generation, id, version.version);
      collected.push({ original_version: version.version, container: stored.value });
    }
    if (collected.length === 0) {
      throw new VaultError('storage_unavailable', `条目 ${id} 没有可导出的版本`);
    }
    items.push({
      id,
      original_key: `generations/${generation}/items/${id}.json`,
      versions: collected,
    });
    done += 1;
    onProgress?.(done, bindings.length);
  }

  const payload = {
    format: 'secret-vault-backup' as const,
    backup_version: 1 as const,
    exported_at: new Date().toISOString(),
    vault_id: keyring.vault_id,
    source_generation: generation,
    keyring,
    items,
  };
  const checksum = `sha256:${await sha256Hex(canonicalJson(payload))}`;
  return { ...payload, checksum };
}

export function serializeBackup(backup: BackupFile): string {
  return JSON.stringify(backup, null, 2);
}

export async function parseAndValidateBackup(text: string): Promise<BackupFile> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new VaultError('invalid_backup', '备份文件不是合法 JSON', error);
  }
  const row = assertObject(parsed, '备份');
  if (row.format !== 'secret-vault-backup' || row.backup_version !== 1) {
    throw new VaultError('invalid_backup', '备份格式或版本不受支持');
  }
  const keyring = validateKeyring(row.keyring);
  const vault_id = assertUuid(row.vault_id, '备份 vault_id');
  if (keyring.vault_id !== vault_id) {
    throw new VaultError('invalid_backup', '备份 keyring 与 vault_id 不匹配');
  }
  const source_generation = assertUuid(row.source_generation, '备份来源代际');
  const rawItems = row.items;
  if (!Array.isArray(rawItems)) {
    throw new VaultError('invalid_backup', '备份条目列表缺失');
  }
  const seen = new Set<string>();
  const items: BackupItem[] = rawItems.map((rawItem) => {
    const item = assertObject(rawItem, '备份条目');
    const id = assertUuid(item.id, '备份条目 id');
    if (seen.has(id)) {
      throw new VaultError('invalid_backup', '备份条目 id 重复');
    }
    seen.add(id);
    const originalKey = assertString(item.original_key, '备份条目键');
    if (originalKey !== `generations/${source_generation}/items/${id}.json`) {
      throw new VaultError('invalid_backup', `条目 ${id} 的 original_key 与来源代际不匹配`);
    }
    if (!Array.isArray(item.versions) || item.versions.length === 0) {
      throw new VaultError('invalid_backup', `条目 ${id} 没有版本`);
    }
    const seenVersions = new Set<number>();
    const versions = item.versions.map((rawVersion) => {
      const version = assertObject(rawVersion, '备份版本');
      if (typeof version.original_version !== 'number' || !Number.isInteger(version.original_version) || version.original_version <= 0) {
        throw new VaultError('invalid_backup', `条目 ${id} 版本号不正确`);
      }
      if (seenVersions.has(version.original_version)) {
        throw new VaultError('invalid_backup', `条目 ${id} 版本号重复`);
      }
      seenVersions.add(version.original_version);
      return {
        original_version: version.original_version,
        container: validateContainer(version.container, vault_id, id),
      };
    });
    versions.sort((left, right) => left.original_version - right.original_version);
    return {
      id,
      original_key: originalKey,
      versions,
    };
  });

  const payload = {
    format: 'secret-vault-backup' as const,
    backup_version: 1 as const,
    exported_at: assertString(row.exported_at, '备份导出时间'),
    vault_id,
    source_generation,
    keyring,
    items,
  };
  const expected = `sha256:${await sha256Hex(canonicalJson(payload))}`;
  if (row.checksum !== expected) {
    throw new VaultError('invalid_backup', '备份校验和不匹配，文件可能已损坏');
  }
  return { ...payload, checksum: expected };
}

export async function validateBackupWithPassword(
  backup: BackupFile,
  password: string,
): Promise<{ dek: CryptoKey; rawDek: Uint8Array }> {
  try {
    const kek = await deriveKek(
      password,
      fromBase64(backup.keyring.kdf.salt),
      backup.keyring.kdf.iterations,
    );
    const rawDek = await unwrapDek(kek, backup.keyring.key_wrap, backup.keyring.vault_id);
    const dek = await importDek(rawDek);
    for (const item of backup.items) {
      const current = item.versions[item.versions.length - 1];
      const summary = await decryptSection<ItemSummary>(
        dek,
        current.container.summary,
        summaryAad(backup.vault_id, item.id),
      );
      validateSummary(summary, item.id);
    }
    return { dek, rawDek };
  } catch (error) {
    if (
      error instanceof VaultError
      && (error.code === 'invalid_envelope' || error.code === 'unlock_failed')
    ) {
      throw new VaultError('backup_password_failed', '备份主密码错误或备份内容损坏', error);
    }
    if (error instanceof VaultError) {
      throw error;
    }
    throw new VaultError('backup_password_failed', '无法校验备份', error);
  }
}
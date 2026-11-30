import type { FileEntry } from '@zip.js/zip.js';
import {
  assertGeneration,
  canonicalJson,
  openRecordSection,
  parseKeyring,
  parseRecord,
  sha256Hex,
  unlockRecipient,
} from './crypto';
import { VaultError } from './errors';
import { itemIdFromBinding, VaultStorage } from './storage';
import type {
  BackupData,
  BackupItem,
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
const ITEM_FILE_RE = /^items\/([^/]+)\.json$/;
const MANIFEST_FILE = 'manifest.json';
const MAX_BACKUP_ITEMS = 4096;
const MAX_CONTENT_BYTES = 128 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = MAX_CONTENT_BYTES + 4 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function assertUuid(value: unknown, label: string): string {
  const text = assertString(value, label);
  if (!UUID_RE.test(text)) {
    throw new VaultError('invalid_backup', `${label} 必须是 UUID`);
  }
  return text;
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) {
    throw new VaultError('invalid_backup', `${label} 缺失`);
  }
  return value;
}

function assertBackupTimestamp(value: unknown, label: string): string {
  const timestamp = assertString(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) {
    throw new VaultError('invalid_backup', `${label} 时间戳不正确`);
  }
  return timestamp;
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
  if (!Array.isArray(row.blocks) || (row.markdown !== undefined && typeof row.markdown !== 'string')) {
    throw new VaultError('invalid_envelope', '文章正文结构不正确');
  }
  return {
    schema: 1,
    type: 'article',
    blocks: validateBlocks(row.blocks),
    ...(row.markdown === undefined ? {} : { markdown: row.markdown }),
  };
}

export async function buildBackup(
  storage: VaultStorage,
  generation: string,
  keyring: Keyring,
  onProgress?: (done: number, total: number) => void,
): Promise<Blob> {
  const { BlobWriter, Uint8ArrayReader, ZipWriter } = await import('@zip.js/zip.js');
  const bindings = await storage.listItemBindings(generation);
  if (bindings.length > MAX_BACKUP_ITEMS) {
    throw new VaultError('invalid_backup', '备份条目数量超出限制');
  }

  const writer = new ZipWriter(new BlobWriter('application/zip'), { useWebWorkers: false });
  const entries: Array<{ id: string; checksum: string }> = [];
  let contentBytes = 0;
  const addFile = async (name: string, value: unknown) => {
    const bytes = encoder.encode(JSON.stringify(value));
    contentBytes += bytes.byteLength;
    if (contentBytes > MAX_CONTENT_BYTES) {
      throw new VaultError('invalid_backup', '备份内容大小超出限制');
    }
    await writer.add(name, new Uint8ArrayReader(bytes));
    return bytes;
  };

  for (const binding of bindings) {
    const id = itemIdFromBinding(binding);
    const versions = (await storage.listContainerVersions(generation, id))
      .filter((version) => !version.is_delete_marker)
      .sort((left, right) => left.version - right.version);
    const collected: BackupItem['versions'] = [];
    for (const version of versions) {
      const stored = await storage.readContainer(generation, id, version.version);
      assertGeneration(stored.value, keyring);
      collected.push({ original_version: version.version, container: stored.value });
    }
    if (collected.length === 0) {
      throw new VaultError('storage_unavailable', `条目 ${id} 没有可导出的版本`);
    }
    const item: BackupItem = {
      id,
      original_key: `generations/${generation}/items/${id}.json`,
      versions: collected,
    };
    const bytes = await addFile(`items/${id}.json`, item);
    entries.push({ id, checksum: `sha256:${await sha256Hex(bytes)}` });
    onProgress?.(entries.length, bindings.length);
  }

  const payload = {
    format: 'secret-vault-backup' as const,
    backup_version: 1 as const,
    exported_at: new Date().toISOString(),
    vault_id: keyring.vault_id,
    source_generation: generation,
    keyring,
    entries,
  };
  const checksum = `sha256:${await sha256Hex(canonicalJson(payload))}`;
  await addFile(MANIFEST_FILE, { ...payload, checksum });
  const archive = await writer.close();
  if (archive.size > MAX_ARCHIVE_BYTES) {
    throw new VaultError('invalid_backup', '备份文件大小超出限制');
  }
  return archive;
}

async function readArchiveEntry(entry: FileEntry): Promise<Uint8Array> {
  const bytes = new Uint8Array(entry.uncompressedSize);
  let offset = 0;
  await entry.getData(new WritableStream<Uint8Array>({
    write(chunk) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    },
  }), { checkCrc32: true, checkOverlappingEntry: true, strictness: 'strict', useWebWorkers: false });
  const localDirectory = entry.localDirectory;
  if ((entry.bitFlag?.dataDescriptor || localDirectory?.bitFlag.dataDescriptor) && !localDirectory?.dataDescriptor) {
    throw new VaultError('invalid_backup', 'ZIP 成员的数据描述符缺失或损坏');
  }
  if (offset !== bytes.byteLength) {
    throw new VaultError('invalid_backup', 'ZIP 成员长度与声明不符');
  }
  return bytes;
}

export async function parseAndValidateBackup(archive: Blob): Promise<BackupData> {
  if (archive.size > MAX_ARCHIVE_BYTES) {
    throw new VaultError('invalid_backup', '备份文件大小超出限制');
  }
  const { BlobReader, ZipReader } = await import('@zip.js/zip.js');
  const reader = new ZipReader(new BlobReader(archive), { strictness: 'strict' });
  try {
    const files = new Map<string, FileEntry>();
    let contentBytes = 0;
    for await (const entry of reader.getEntriesGenerator({ strictness: 'strict', maxAppendedDataSize: 0 })) {
      const id = ITEM_FILE_RE.exec(entry.filename)?.[1];
      if (
        entry.directory || entry.symlink || entry.encrypted || files.has(entry.filename)
        || (entry.filename !== MANIFEST_FILE && (!id || !UUID_RE.test(id)))
      ) {
        throw new VaultError('invalid_backup', 'ZIP 存在无效或重复成员');
      }
      contentBytes += entry.uncompressedSize;
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize <= 0
        || contentBytes > MAX_CONTENT_BYTES || files.size === MAX_BACKUP_ITEMS + 1) {
        throw new VaultError('invalid_backup', 'ZIP 成员数量或内容大小超出限制');
      }
      files.set(entry.filename, entry);
    }

    const manifest = files.get(MANIFEST_FILE);
    if (!manifest) throw new VaultError('invalid_backup', '缺少 ZIP 备份清单');
    const row = assertObject(JSON.parse(decoder.decode(await readArchiveEntry(manifest))), '备份清单');
    if (row.format !== 'secret-vault-backup' || row.backup_version !== 1) {
      throw new VaultError('invalid_backup', 'ZIP 备份格式或版本不受支持');
    }
    const { checksum, ...payload } = row;
    if (checksum !== `sha256:${await sha256Hex(canonicalJson(payload))}`) {
      throw new VaultError('invalid_backup', '备份清单校验和不匹配');
    }
    assertBackupTimestamp(row.exported_at, '备份导出时间');
    const keyring = parseKeyring(row.keyring);
    const vault_id = assertUuid(row.vault_id, '备份 vault_id');
    const generation = assertUuid(row.source_generation, '备份来源代际');
    if (keyring.vault_id !== vault_id || keyring.generation_id !== generation) {
      throw new VaultError('invalid_backup', '备份 keyring 与保险箱或代际不匹配');
    }
    if (!Array.isArray(row.entries) || row.entries.length !== files.size - 1) {
      throw new VaultError('invalid_backup', '备份清单与 ZIP 成员不符');
    }

    const items: BackupItem[] = [];
    for (const value of row.entries) {
      const record = assertObject(value, '备份清单条目');
      const id = assertUuid(record.id, '备份条目 id');
      const name = `items/${id}.json`;
      const entry = files.get(name);
      if (!entry) throw new VaultError('invalid_backup', 'ZIP 条目缺失或重复');
      files.delete(name);
      const bytes = await readArchiveEntry(entry);
      if (record.checksum !== `sha256:${await sha256Hex(bytes)}`) {
        throw new VaultError('invalid_backup', '备份条目校验和不匹配');
      }
      items.push(validateBackupItem(JSON.parse(decoder.decode(bytes)), keyring, id));
    }
    return { vault_id, keyring, items };
  } catch (error) {
    if (error instanceof VaultError && error.code === 'invalid_backup') throw error;
    throw new VaultError('invalid_backup', '无法读取密匣 ZIP 备份', error);
  } finally {
    await reader.close();
  }
}

function validateBackupItem(value: unknown, keyring: Keyring, id: string): BackupItem {
  const item = assertObject(value, '备份条目');
  const originalKey = `generations/${keyring.generation_id}/items/${id}.json`;
  if (item.id !== id || item.original_key !== originalKey) {
    throw new VaultError('invalid_backup', '备份条目标识或来源不匹配');
  }
  if (!Array.isArray(item.versions) || item.versions.length === 0) {
    throw new VaultError('invalid_backup', `条目 ${id} 没有版本`);
  }
  const seenVersions = new Set<number>();
  const seenRecords = new Set<string>();
  const versions = item.versions.map((value) => {
    const version = assertObject(value, '备份版本');
    const number = version.original_version;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0 || seenVersions.has(number)) {
      throw new VaultError('invalid_backup', `条目 ${id} 版本号不正确或重复`);
    }
    seenVersions.add(number);
    const container = parseRecord(version.container);
    assertGeneration(container, keyring);
    if (container.item_id !== id || seenRecords.has(container.record_version_id)) {
      throw new VaultError('invalid_backup', `条目 ${id} 的记录标识不匹配或重复`);
    }
    seenRecords.add(container.record_version_id);
    return { original_version: number, container };
  });
  versions.sort((left, right) => left.original_version - right.original_version);
  return { id, original_key: originalKey, versions };
}

export async function unlockBackup(backup: BackupData, password: string): Promise<CryptoKey> {
  try {
    return await unlockRecipient(password, backup.keyring);
  } catch (error) {
    throw new VaultError('backup_password_failed', '备份主密码错误或备份内容损坏', error);
  }
}

export async function openItemRecord(container: ItemContainer, recipient: CryptoKey): Promise<{ summary: ItemSummary; secret: ItemSecret }> {
  const summary = validateSummary(await openRecordSection(container, recipient, 'summary'), container.item_id);
  if (summary.updated_at !== container.updated_at) {
    throw new VaultError('invalid_envelope', '条目摘要时间与记录头不一致');
  }
  const secret = validateSecret(await openRecordSection(container, recipient, 'secret'), summary.type);
  return { summary, secret };
}

export async function recoverItemRecord(json: string, password: string): Promise<{ summary: ItemSummary; secret: ItemSecret }> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new VaultError('invalid_envelope', '条目文件不是合法的 JSON', error);
  }
  const record = parseRecord(value);
  return openItemRecord(record, await unlockRecipient(password, record));
}

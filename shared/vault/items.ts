import { openRecordSection, verifyPasswordMetadata } from './crypto';
import { VaultError } from './errors';
import type { ContentBlock, ItemContainer, ItemInput, ItemSecret, ItemSummary } from './types';

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new VaultError('invalid_backup', `${label} 结构不正确`);
  }
  return value as Record<string, unknown>;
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

function nowIso(): string {
  return new Date().toISOString();
}

export function normalizeTag(tag: string): string {
  return tag.trim() || '未分类';
}

export function normalizeName(name: string): string {
  const value = name.trim();
  if (!value) {
    throw new VaultError('invalid_envelope', '名称不能为空');
  }
  return value;
}

export function buildSecret(input: ItemInput): ItemSecret {
  if (input.type === 'password') {
    if (!input.password) {
      throw new VaultError('invalid_envelope', '密码不能为空');
    }
    return {
      schema: 1,
      type: 'password',
      password: input.password,
      url: input.url.trim(),
      note: input.note.trim(),
    };
  }
  if (input.blocks.length === 0) {
    throw new VaultError('invalid_envelope', '文章正文不能为空');
  }
  return {
    schema: 1,
    type: 'article',
    blocks: input.blocks,
    ...(input.markdown === undefined ? {} : { markdown: input.markdown }),
  };
}

export function buildSummary(id: string, input: ItemInput, existing?: ItemSummary): ItemSummary {
  const now = nowIso();
  return {
    schema: 1,
    id,
    type: input.type,
    name: normalizeName(input.name),
    account: input.type === 'password' ? input.account.trim() : '',
    tag: normalizeTag(input.tag),
    favorite: existing?.favorite ?? false,
    deleted: existing?.deleted ?? false,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };
}

export async function openItemSummary(container: ItemContainer, recipient: CryptoKey): Promise<ItemSummary> {
  if (container.container_version === 2) {
    await verifyPasswordMetadata(container, recipient);
    const { url: _url, ...summary } = container.metadata;
    return summary;
  }
  const summary = validateSummary(await openRecordSection(container, recipient, 'summary'), container.item_id);
  if (summary.updated_at !== container.updated_at) {
    throw new VaultError('invalid_envelope', '条目摘要时间与记录头不一致');
  }
  return summary;
}

export async function openItemSecret(container: ItemContainer, recipient: CryptoKey, type: ItemSummary['type']): Promise<ItemSecret> {
  const secret = validateSecret(await openRecordSection(container, recipient, 'secret'), type);
  if (container.container_version === 2 && secret.type === 'password') {
    return { ...secret, url: container.metadata.url };
  }
  return secret;
}

export async function openItemRecord(container: ItemContainer, recipient: CryptoKey): Promise<{ summary: ItemSummary; secret: ItemSecret }> {
  if (container.container_version === 2) {
    const secret = await openItemSecret(container, recipient, 'password');
    const { url: _url, ...summary } = container.metadata;
    return { summary, secret };
  }
  const summary = await openItemSummary(container, recipient);
  const secret = await openItemSecret(container, recipient, summary.type);
  return { summary, secret };
}

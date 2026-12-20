import { Aes256Gcm, CipherSuite, HkdfSha256 } from '@hpke/core';
import { DhkemX25519HkdfSha256 } from '@hpke/dhkem-x25519';
import { VaultError } from './errors';
import type {
  CipherSection, EncryptedItemContainer, GenerationDescriptor, ItemContainer, ItemSecret, ItemSummary, Keyring, KeyWrap,
  PasswordItemContainer, PasswordMetadata, PasswordRecordHeader, RecordHeader, VaultKdf,
} from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const kem = new DhkemX25519HkdfSha256();
const suite = new CipherSuite({ kem, kdf: new HkdfSha256(), aead: new Aes256Gcm() });
const wrapSuite = { algorithm: 'HPKE', mode: 0, kem_id: 32, kdf_id: 1, aead_id: 2 } as const;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function newUuid(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value);
  } catch (error) {
    throw new VaultError('invalid_envelope', '密文不是合法的 base64', error);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new VaultError('invalid_envelope', '加密记录字段无效');
  }
  return value as Record<string, unknown>;
}

function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new VaultError('invalid_envelope', '加密记录的标识无效');
  }
  return value;
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new VaultError('invalid_envelope', '加密记录的时间戳无效');
  }
  return value;
}

function fixedBytes(value: unknown, size: number): string {
  if (typeof value === 'string' && value.length === 4 * Math.ceil(size / 3)) {
    const bytes = fromBase64(value);
    if (bytes.length === size && toBase64(bytes) === value) return value;
  }
  throw new VaultError('invalid_envelope', '加密记录的二进制字段长度或编码无效');
}

function kdfForSalt(salt: string): VaultKdf {
  return {
    salt,
    stages: [
      { algorithm: 'PBKDF2-HMAC-SHA-256', iterations: 600_000, output_bytes: 32 },
      { algorithm: 'Argon2id', version: 19, memory_kib: 65_536, iterations: 3, parallelism: 4, output_bytes: 32 },
    ],
  };
}

function parseKdf(value: unknown): VaultKdf {
  const kdf = record(value);
  const expected = kdfForSalt(fixedBytes(kdf.salt, 16));
  const stages = kdf.stages;
  if (!Array.isArray(stages) || stages.length !== 2 || stages.some((value, index) => {
    const stage = record(value);
    const reference = expected.stages[index];
    return Object.entries(reference).some(([field, expectedValue]) => stage[field] !== expectedValue);
  })) {
    throw new VaultError('invalid_envelope', '主密码派生顺序或参数不受支持');
  }
  return expected;
}

function parseDescriptor(row: Record<string, unknown>): GenerationDescriptor {
  const key = record(row.public_key);
  if (key.algorithm !== 'X25519') {
    throw new VaultError('invalid_envelope', '公钥算法不受支持');
  }
  return {
    vault_id: uuid(row.vault_id),
    generation_id: uuid(row.generation_id),
    kdf: parseKdf(row.kdf),
    public_key: {
      algorithm: 'X25519',
      value: fixedBytes(key.value, 32),
      fingerprint_sha256: fixedBytes(key.fingerprint_sha256, 32),
    },
  };
}

function parseSection(value: unknown): CipherSection {
  const row = record(value);
  if (row.algorithm !== 'AES-256-GCM' || typeof row.ciphertext !== 'string' || row.ciphertext.length < 24
    || row.ciphertext.length % 4 !== 0) {
    throw new VaultError('invalid_envelope', '记录密文段或算法无效');
  }
  return { algorithm: 'AES-256-GCM', nonce: fixedBytes(row.nonce, 12), ciphertext: row.ciphertext };
}

export function parseKeyring(value: unknown): Keyring {
  const row = record(value);
  if (row.format !== 'secret-vault-keyring' || row.keyring_version !== 1) {
    throw new VaultError('invalid_envelope', 'keyring 格式或版本不受支持');
  }
  return { format: row.format, keyring_version: 1, ...parseDescriptor(row), created_at: timestamp(row.created_at) };
}

function parsePasswordMetadata(value: unknown, id: string, updatedAt: string): PasswordMetadata {
  const row = record(value);
  if (row.schema !== 1 || row.type !== 'password' || row.id !== id || row.updated_at !== updatedAt
    || typeof row.name !== 'string' || !row.name || typeof row.account !== 'string'
    || typeof row.tag !== 'string' || typeof row.url !== 'string'
    || typeof row.favorite !== 'boolean' || typeof row.deleted !== 'boolean'
    || typeof row.created_at !== 'string' || !row.created_at) {
    throw new VaultError('invalid_envelope', '密码条目元数据无效');
  }
  return {
    schema: 1, type: 'password', id, name: row.name, account: row.account, tag: row.tag, url: row.url,
    favorite: row.favorite, deleted: row.deleted, created_at: row.created_at, updated_at: updatedAt,
  };
}

export function parseRecord(value: unknown): ItemContainer {
  const row = record(value);
  if (row.format !== 'secret-vault-item' || (row.container_version !== 1 && row.container_version !== 2)) {
    throw new VaultError('invalid_envelope', '条目容器格式或版本不受支持');
  }
  const wrap = record(row.key_wrap);
  if (Object.entries(wrapSuite).some(([field, expected]) => wrap[field] !== expected)) {
    throw new VaultError('invalid_envelope', '条目密钥封装格式不受支持');
  }
  const secret = parseSection(row.secret);
  const common = {
    ...parseDescriptor(row),
    item_id: uuid(row.item_id),
    record_version_id: uuid(row.record_version_id),
    updated_at: timestamp(row.updated_at),
  };
  const key_wrap = { ...wrapSuite, enc: fixedBytes(wrap.enc, 32), ciphertext: fixedBytes(wrap.ciphertext, 48) };
  if (row.container_version === 2) {
    return {
      format: row.format, container_version: 2, ...common, key_wrap, secret,
      metadata: parsePasswordMetadata(row.metadata, common.item_id, common.updated_at),
    };
  }
  const summary = parseSection(row.summary);
  if (summary.nonce === secret.nonce) {
    throw new VaultError('invalid_envelope', '摘要与秘密使用了重复的 nonce');
  }
  return { format: row.format, container_version: 1, ...common, key_wrap, summary, secret };
}

const articleKeys = new WeakMap<CryptoKey, CryptoKey>();
const articlePurpose = 'secret-box/article-marker/v1';

async function deriveRecipient(password: string, kdf: VaultKdf, withArticleKey: boolean): Promise<CryptoKeyPair> {
  const [{ iterations, output_bytes }, argon] = kdf.stages;
  const salt = bufferOf(fromBase64(kdf.salt));
  const encoded = encoder.encode(password);
  let intermediate: Uint8Array | undefined;
  let seed: Uint8Array | undefined;
  try {
    const key = await crypto.subtle.importKey('raw', encoded, 'PBKDF2', false, ['deriveBits']);
    intermediate = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, output_bytes * 8));
    const { argon2idAsync } = await import('@noble/hashes/argon2.js');
    seed = await argon2idAsync(intermediate, new Uint8Array(salt), {
      version: argon.version, m: argon.memory_kib, t: argon.iterations, p: argon.parallelism, dkLen: argon.output_bytes,
    });
    const pair = await kem.deriveKeyPair(seed);
    if (withArticleKey) {
      try {
        const material = await crypto.subtle.importKey('raw', seed as Uint8Array<ArrayBuffer>, 'HKDF', false, ['deriveKey']);
        articleKeys.set(pair.privateKey, await crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(articlePurpose) }, material,
          { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify'],
        ));
      } catch {
        // Marker support is optional. A missing key leaves v1 records unidentified.
      }
    }
    return pair;
  } finally {
    encoded.fill(0);
    intermediate?.fill(0);
    seed?.fill(0);
  }
}

function markerData(record: ItemContainer): Uint8Array<ArrayBuffer> {
  return encoder.encode(canonicalJson({ purpose: articlePurpose, record }));
}

export async function articleMarker(recipient: CryptoKey, record: ItemContainer): Promise<string> {
  const key = articleKeys.get(recipient);
  if (!key) throw new VaultError('locked', '文章识别密钥不可用');
  return toBase64(new Uint8Array(await crypto.subtle.sign('HMAC', key, markerData(record))));
}

export async function verifyArticleMarker(recipient: CryptoKey, record: ItemContainer, marker: string): Promise<boolean> {
  const key = articleKeys.get(recipient);
  if (!key) return false;
  const signature = fromBase64(fixedBytes(marker, 32));
  return crypto.subtle.verify('HMAC', key, bufferOf(signature), markerData(record));
}

async function describePublicKey(key: CryptoKey): Promise<GenerationDescriptor['public_key']> {
  const bytes = await kem.serializePublicKey(key);
  const fingerprint = await crypto.subtle.digest('SHA-256', bytes);
  return { algorithm: 'X25519', value: toBase64(new Uint8Array(bytes)), fingerprint_sha256: toBase64(new Uint8Array(fingerprint)) };
}

export async function createKeyring(password: string, vaultId: string, generation: string, withArticleKey = false): Promise<{ keyring: Keyring; recipient: CryptoKey }> {
  const kdf = kdfForSalt(toBase64(randomBytes(16)));
  const pair = await deriveRecipient(password, kdf, withArticleKey);
  const keyring: Keyring = {
    format: 'secret-vault-keyring',
    keyring_version: 1,
    vault_id: vaultId,
    generation_id: generation,
    created_at: new Date().toISOString(),
    kdf,
    public_key: await describePublicKey(pair.publicKey),
  };
  return { keyring, recipient: pair.privateKey };
}

export async function unlockRecipient(password: string, descriptor: GenerationDescriptor, withArticleKey = false): Promise<CryptoKey> {
  const pair = await deriveRecipient(password, descriptor.kdf, withArticleKey);
  const actual = await describePublicKey(pair.publicKey);
  if (actual.value !== descriptor.public_key.value || actual.fingerprint_sha256 !== descriptor.public_key.fingerprint_sha256) {
    throw new VaultError('unlock_failed', '主密码错误或代际公钥损坏');
  }
  return pair.privateKey;
}

export async function verifyPublicKeyFingerprint(descriptor: GenerationDescriptor): Promise<void> {
  const { value, fingerprint_sha256: fingerprint } = descriptor.public_key;
  const bytes = fromBase64(value);
  const actual = await crypto.subtle.digest('SHA-256', bufferOf(bytes));
  if (bytes.length !== 32 || toBase64(new Uint8Array(actual)) !== fingerprint) {
    throw new VaultError('invalid_envelope', '保险箱活动公钥校验失败');
  }
}

export function assertGeneration(record: ItemContainer, descriptor: GenerationDescriptor): void {
  if (record.vault_id !== descriptor.vault_id || record.generation_id !== descriptor.generation_id
    || canonicalJson(record.kdf) !== canonicalJson(descriptor.kdf)
    || canonicalJson(record.public_key) !== canonicalJson(descriptor.public_key)) {
    throw new VaultError('invalid_envelope', '条目和保险箱代际不一致');
  }
}

function recordAad(record: RecordHeader, purpose: 'wrap' | 'summary' | 'secret'): Uint8Array<ArrayBuffer> {
  const { format, container_version, vault_id, generation_id, item_id, record_version_id, updated_at, kdf, public_key } = record;
  const header = { format, container_version, vault_id, generation_id, item_id, record_version_id, updated_at, kdf, public_key };
  return encoder.encode(canonicalJson({
    purpose, header: record.container_version === 2 ? { ...header, metadata: record.metadata } : header,
  }));
}

async function encryptSection(key: CryptoKey, nonce: Uint8Array, value: unknown, aad: Uint8Array<ArrayBuffer>): Promise<CipherSection> {
  const plaintext = encoder.encode(JSON.stringify(value));
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bufferOf(nonce), additionalData: aad }, key, plaintext);
    return { algorithm: 'AES-256-GCM', nonce: toBase64(nonce), ciphertext: toBase64(new Uint8Array(ciphertext)) };
  } finally {
    plaintext.fill(0);
  }
}

function recordHeader(keyring: Keyring, summary: ItemSummary, recordVersionId: string) {
  return {
    format: 'secret-vault-item' as const, vault_id: keyring.vault_id, generation_id: keyring.generation_id,
    item_id: summary.id, record_version_id: recordVersionId, updated_at: summary.updated_at, kdf: keyring.kdf, public_key: keyring.public_key,
  };
}

async function wrapRecordKey(header: RecordHeader, raw: Uint8Array<ArrayBuffer>): Promise<KeyWrap> {
  const recipientPublicKey = await kem.deserializePublicKey(fromBase64(header.public_key.value));
  const { enc, ct } = await suite.seal({ recipientPublicKey }, raw, recordAad(header, 'wrap'));
  return { ...wrapSuite, enc: toBase64(new Uint8Array(enc)), ciphertext: toBase64(new Uint8Array(ct)) };
}

export async function sealEncryptedRecord(
  keyring: Keyring, summary: ItemSummary, secret: ItemSecret, recordVersionId = newUuid(),
): Promise<EncryptedItemContainer> {
  const { format, ...descriptor } = recordHeader(keyring, summary, recordVersionId);
  const header = { format, container_version: 1 as const, ...descriptor };
  const raw = randomBytes(32);
  try {
    const dek = await crypto.subtle.importKey('raw', bufferOf(raw), 'AES-GCM', false, ['encrypt']);
    const key_wrap = await wrapRecordKey(header, raw);
    const summaryNonce = randomBytes(12);
    let secretNonce = randomBytes(12);
    while (toBase64(summaryNonce) === toBase64(secretNonce)) secretNonce = randomBytes(12);
    return {
      ...header,
      key_wrap,
      summary: await encryptSection(dek, summaryNonce, summary, recordAad(header, 'summary')),
      secret: await encryptSection(dek, secretNonce, secret, recordAad(header, 'secret')),
    };
  } finally {
    raw.fill(0);
  }
}

export async function sealRecord(keyring: Keyring, summary: ItemSummary, secret: ItemSecret): Promise<ItemContainer> {
  if (secret.type === 'article') return sealEncryptedRecord(keyring, summary, secret);

  const header: PasswordRecordHeader = {
    ...recordHeader(keyring, summary, newUuid()), container_version: 2,
    metadata: parsePasswordMetadata({ ...summary, url: secret.url }, summary.id, summary.updated_at),
  };
  const raw = randomBytes(32);
  try {
    const dek = await crypto.subtle.importKey('raw', bufferOf(raw), 'AES-GCM', false, ['encrypt']);
    const key_wrap = await wrapRecordKey(header, raw);
    const payload = { schema: 1, type: 'password', password: secret.password, note: secret.note };
    return { ...header, key_wrap, secret: await encryptSection(dek, randomBytes(12), payload, recordAad(header, 'secret')) };
  } finally {
    raw.fill(0);
  }
}

async function unwrapRecordKey(record: ItemContainer, recipientKey: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  const wrap = record.key_wrap;
  return new Uint8Array(await suite.open(
    { recipientKey, enc: fromBase64(wrap.enc) }, fromBase64(wrap.ciphertext), recordAad(record, 'wrap'),
  ));
}

export async function verifyPasswordMetadata(record: PasswordItemContainer, recipientKey: CryptoKey): Promise<void> {
  try {
    (await unwrapRecordKey(record, recipientKey)).fill(0);
  } catch (error) {
    throw new VaultError('invalid_envelope', '密码条目元数据认证失败', error);
  }
}

export async function openRecordSection<T>(record: ItemContainer, recipientKey: CryptoKey, part: 'summary' | 'secret'): Promise<T> {
  const section = part === 'secret' ? record.secret : record.container_version === 1 ? record.summary : undefined;
  if (!section) throw new VaultError('invalid_envelope', '条目密文段不存在');
  let raw: Uint8Array<ArrayBuffer> | undefined;
  let plaintext: Uint8Array<ArrayBuffer> | undefined;
  try {
    raw = await unwrapRecordKey(record, recipientKey);
    const dek = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    plaintext = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bufferOf(fromBase64(section.nonce)), additionalData: recordAad(record, part) },
      dek, bufferOf(fromBase64(section.ciphertext)),
    ));
    return JSON.parse(decoder.decode(plaintext)) as T;
  } catch (error) {
    throw new VaultError('invalid_envelope', '条目封装或密文认证失败', error);
  } finally {
    raw?.fill(0);
    plaintext?.fill(0);
  }
}

export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', bufferOf(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function normalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeJson);
  }
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(source).sort()) {
      if (source[key] !== undefined) {
        result[key] = normalizeJson(source[key]);
      }
    }
    return result;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeJson(value));
}

import { VaultError } from './errors';
import type { CipherSection } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PBKDF2_ITERATIONS = 600_000;

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export function randomBytes(length: number): Uint8Array {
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

export async function deriveKek(password: string, salt: Uint8Array, iterations = PBKDF2_ITERATIONS): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey('raw', bufferOf(encoder.encode(password)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: bufferOf(salt), iterations, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function generateDek(): Uint8Array {
  return randomBytes(32);
}

export async function importDek(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bufferOf(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export const DEFAULT_KDF_ITERATIONS = PBKDF2_ITERATIONS;

export function keywrapAad(vault_id: string): string {
  return `secret-vault:v1:keywrap:${vault_id}`;
}

export function summaryAad(vault_id: string, item_id: string): string {
  return `secret-vault:v1:item-summary:${vault_id}:${item_id}`;
}

export function secretAad(vault_id: string, item_id: string): string {
  return `secret-vault:v1:item-secret:${vault_id}:${item_id}`;
}

function validateSection(section: CipherSection, expectedAad: string): void {
  if (!section || section.name !== 'AES-256-GCM') {
    throw new VaultError('invalid_envelope', '不支持的加密段');
  }
  if (section.aad !== expectedAad) {
    throw new VaultError('invalid_envelope', '加密段绑定信息不匹配');
  }
  const iv = fromBase64(section.iv);
  if (iv.length !== 12) {
    throw new VaultError('invalid_envelope', 'IV 长度不正确');
  }
  const ciphertext = fromBase64(section.ciphertext);
  if (ciphertext.length < 16) {
    throw new VaultError('invalid_envelope', '密文长度不正确');
  }
}

export function validateCipherSection(section: CipherSection, expectedAad: string): void {
  validateSection(section, expectedAad);
}

async function encryptBytes(key: CryptoKey, bytes: Uint8Array, aad: string): Promise<CipherSection> {
  const iv = randomBytes(12);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: bufferOf(iv), additionalData: bufferOf(encoder.encode(aad)) },
    key,
    bufferOf(bytes),
  );
  return {
    name: 'AES-256-GCM',
    iv: toBase64(iv),
    aad,
    ciphertext: toBase64(new Uint8Array(encrypted)),
  };
}

async function decryptBytes(key: CryptoKey, section: CipherSection, expectedAad: string): Promise<Uint8Array> {
  validateSection(section, expectedAad);
  try {
    const decrypted = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: bufferOf(fromBase64(section.iv)),
        additionalData: bufferOf(encoder.encode(expectedAad)),
      },
      key,
      bufferOf(fromBase64(section.ciphertext)),
    );
    return new Uint8Array(decrypted);
  } catch (error) {
    throw new VaultError('invalid_envelope', '内容无法解密或已损坏', error);
  }
}

export async function wrapDek(kek: CryptoKey, rawDek: Uint8Array, vault_id: string): Promise<CipherSection> {
  return encryptBytes(kek, rawDek, keywrapAad(vault_id));
}

export async function unwrapDek(kek: CryptoKey, section: CipherSection, vault_id: string): Promise<Uint8Array> {
  try {
    const raw = await decryptBytes(kek, section, keywrapAad(vault_id));
    if (raw.length !== 32) {
      throw new VaultError('invalid_envelope', '数据密钥长度不正确');
    }
    return raw;
  } catch (error) {
    if (error instanceof VaultError && error.code === 'invalid_envelope') {
      throw new VaultError('unlock_failed', '主密码错误或密钥数据损坏', error);
    }
    throw error;
  }
}

export async function encryptSection(key: CryptoKey, value: unknown, aad: string): Promise<CipherSection> {
  return encryptBytes(key, encoder.encode(JSON.stringify(value)), aad);
}

export async function decryptSection<T>(key: CryptoKey, section: CipherSection, expectedAad: string): Promise<T> {
  const bytes = await decryptBytes(key, section, expectedAad);
  try {
    return JSON.parse(decoder.decode(bytes)) as T;
  } catch (error) {
    throw new VaultError('invalid_envelope', '解密内容不是合法 JSON', error);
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
    const result: Record<string, unknown> = {};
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
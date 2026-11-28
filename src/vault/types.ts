export type ItemType = 'password' | 'article';

export type ContentBlock =
  | { type: 'heading' | 'paragraph' | 'quote' | 'code'; text: string }
  | { type: 'list'; items: string[] };

export interface ItemSummary {
  schema: 1;
  id: string;
  type: ItemType;
  name: string;
  account: string;
  tag: string;
  favorite: boolean;
  deleted: boolean;
  created_at: string;
  updated_at: string;
}

export interface PasswordSecret {
  schema: 1;
  type: 'password';
  password: string;
  url: string;
  note: string;
}

export interface ArticleSecret {
  schema: 1;
  type: 'article';
  blocks: ContentBlock[];
}

export type ItemSecret = PasswordSecret | ArticleSecret;

export interface CipherSection {
  name: 'AES-256-GCM';
  iv: string;
  aad: string;
  ciphertext: string;
}

export interface ItemContainer {
  format: 'secret-vault-item';
  container_version: 1;
  vault_id: string;
  item_id: string;
  summary: CipherSection;
  secret: CipherSection;
  updated_at: string;
}

export interface Keyring {
  format: 'secret-vault-keyring';
  keyring_version: 1;
  vault_id: string;
  kdf: { name: 'PBKDF2-SHA-256'; iterations: number; salt: string };
  key_wrap: CipherSection;
  created_at: string;
  updated_at: string;
}

export interface Pointer {
  format: 'secret-vault-pointer';
  pointer_version: 1;
  generation: string;
  updated_at: string;
}

export interface StoredObject<T> {
  value: T;
  version: number;
  etag: string;
}

export interface HistoryEntry {
  version: number;
  created_at: number;
  size: number;
}

export interface HistoryVersionView {
  version: number;
  summary: ItemSummary;
  secret: ItemSecret;
}

export interface LoadIssue {
  id: string;
  error: unknown;
}

export interface PasswordInput {
  type: 'password';
  name: string;
  account: string;
  password: string;
  url: string;
  tag: string;
  note: string;
}

export interface ArticleInput {
  type: 'article';
  name: string;
  tag: string;
  blocks: ContentBlock[];
}

export type ItemInput = PasswordInput | ArticleInput;

export interface BackupItem {
  id: string;
  original_key: string;
  versions: Array<{ original_version: number; container: ItemContainer }>;
}

export interface BackupFile {
  format: 'secret-vault-backup';
  backup_version: 1;
  exported_at: string;
  vault_id: string;
  source_generation: string;
  keyring: Keyring;
  items: BackupItem[];
  checksum: string;
}

export interface ImportResult {
  cleanupWarning?: string;
  cleanupGeneration?: string;
}

export interface PasswordChangeResult {
  cleanupWarning?: string;
  cleanupGeneration?: string;
}

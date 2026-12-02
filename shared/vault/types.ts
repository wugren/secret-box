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
  markdown?: string;
}

export type ItemSecret = PasswordSecret | ArticleSecret;

export interface CipherSection {
  algorithm: 'AES-256-GCM';
  nonce: string;
  ciphertext: string;
}

export interface KeyWrap {
  algorithm: 'HPKE';
  mode: 0;
  kem_id: 32;
  kdf_id: 1;
  aead_id: 2;
  enc: string;
  ciphertext: string;
}

export interface VaultKdf {
  salt: string;
  stages: [
    { algorithm: 'PBKDF2-HMAC-SHA-256'; iterations: 600000; output_bytes: 32 },
    { algorithm: 'Argon2id'; version: 19; memory_kib: 65536; iterations: 3; parallelism: 4; output_bytes: 32 },
  ];
}

export interface GenerationDescriptor {
  vault_id: string;
  generation_id: string;
  kdf: VaultKdf;
  public_key: { algorithm: 'X25519'; value: string; fingerprint_sha256: string };
}

interface RecordDescriptor extends GenerationDescriptor {
  format: 'secret-vault-item';
  item_id: string;
  record_version_id: string;
  updated_at: string;
}

type EncryptedRecordHeader = RecordDescriptor & { container_version: 1 };
export type PasswordMetadata = Omit<ItemSummary, 'type'> & { type: 'password'; url: string };
export type PasswordRecordHeader = RecordDescriptor & { container_version: 2; metadata: PasswordMetadata };
export type RecordHeader = EncryptedRecordHeader | PasswordRecordHeader;

export interface EncryptedItemContainer extends EncryptedRecordHeader {
  key_wrap: KeyWrap;
  summary: CipherSection;
  secret: CipherSection;
}

export interface PasswordItemContainer extends PasswordRecordHeader {
  key_wrap: KeyWrap;
  secret: CipherSection;
}

export type ItemContainer = EncryptedItemContainer | PasswordItemContainer;

export interface Keyring extends GenerationDescriptor {
  format: 'secret-vault-keyring';
  keyring_version: 1;
  created_at: string;
}

export type LockedItemDirectory = Record<string, { name: string; objId: string }>;
export type LockedPasswordItem = { id: string; name: string; account?: string; tag?: string };

export interface Pointer {
  format: 'secret-vault-pointer';
  pointer_version: 1;
  generation: string;
  updated_at: string;
  lockedDirectory?: LockedItemDirectory;
}

export interface StoredObject<T> {
  value: T;
  version: number;
  etag: string;
}

export interface StoredPointer extends StoredObject<Pointer> {
  objId: string;
}

export interface StagedGeneration extends StoredObject<Keyring> {
  objId: string;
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
  markdown?: string;
}

export type ItemInput = PasswordInput | ArticleInput;

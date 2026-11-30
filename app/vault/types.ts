import type { ItemContainer, Keyring } from '../../shared/vault/types';

export interface BackupItem {
  id: string;
  original_key: string;
  versions: Array<{ original_version: number; container: ItemContainer }>;
}

export interface BackupData {
  vault_id: string;
  keyring: Keyring;
  items: BackupItem[];
}

export interface ImportResult {
  cleanupWarning?: string;
  cleanupGeneration?: string;
}

export interface PasswordChangeResult {
  cleanupWarning?: string;
  cleanupGeneration?: string;
}

export type VaultErrorCode =
  | 'storage_unavailable'
  | 'not_found'
  | 'conflict'
  | 'unlock_failed'
  | 'locked'
  | 'invalid_envelope'
  | 'invalid_backup'
  | 'backup_password_failed'
  | 'import_failed'
  | 'password_change_failed'
  | 'quota_exceeded'
  | 'uncertain_state';

export class VaultError extends Error {
  readonly code: VaultErrorCode;
  readonly cause?: unknown;

  constructor(code: VaultErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
    this.cause = cause;
  }
}

export function isNotFoundError(error: unknown): boolean {
  const value = error as { code?: unknown; status?: unknown; message?: unknown } | null;
  const code = typeof value?.code === 'string' ? value.code.toLowerCase() : '';
  if (value?.status === 404) {
    return true;
  }
  if (['not_found', 'key_not_found', 'no_such_key', 'object_not_found', 'bucket_not_found'].includes(code)) {
    return true;
  }
  return typeof value?.message === 'string' && /not\s*found|not_found/i.test(value.message);
}

export function isConflictError(error: unknown): boolean {
  const value = error as { code?: unknown; status?: unknown; message?: unknown } | null;
  const code = typeof value?.code === 'string' ? value.code.toLowerCase() : '';
  if (value?.status === 409 || value?.status === 412) {
    return true;
  }
  if (['conflict', 'precondition_failed', 'condition_not_met', 'version_conflict', 'etag_mismatch'].includes(code)) {
    return true;
  }
  return typeof value?.message === 'string' && /conflict|precondition|etag|version/i.test(value.message);
}

export function isQuotaError(error: unknown): boolean {
  const value = error as { code?: unknown; message?: unknown } | null;
  const code = typeof value?.code === 'string' ? value.code.toLowerCase() : '';
  if (['quota_exceeded', 'insufficient_storage', 'storage_full', 'quota'].includes(code)) {
    return true;
  }
  return typeof value?.message === 'string' && /quota|storage full|no space/i.test(value.message);
}

export function storageError(error: unknown): VaultError {
  if (error instanceof VaultError) {
    return error;
  }
  if (isNotFoundError(error)) {
    return new VaultError('not_found', '对象不存在', error);
  }
  if (isConflictError(error)) {
    return new VaultError('conflict', '远端数据已被修改，请重新加载', error);
  }
  if (isQuotaError(error)) {
    return new VaultError('quota_exceeded', '存储配额不足', error);
  }
  return new VaultError('storage_unavailable', '无法访问 BuckyOS 存储', error);
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function defaultBackupFilename(): string {
  const date = new Date();
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `secret-box_backup_${year}${month}${day}.zip`;
}

export function suffixedBackupFilename(fileName: string): string {
  const extension = fileName.slice(-4);
  const suffix = `-${crypto.randomUUID().slice(0, 8)}${extension}`;
  const stem = fileName.slice(0, -extension.length);
  // Leave room for the suffix within 255 bytes without splitting a Unicode character.
  const { read } = new TextEncoder().encodeInto(stem, new Uint8Array(255 - suffix.length));
  return `${stem.slice(0, read)}${suffix}`;
}

import { LocalizedError } from '../i18n/catalog';

const requirements = [
  ['至少 10 个字符', (value: string) => Array.from(value).length >= 10],
  ['大写字母 (A–Z)', (value: string) => /[A-Z]/.test(value)],
  ['小写字母 (a–z)', (value: string) => /[a-z]/.test(value)],
  ['数字 (0–9)', (value: string) => /[0-9]/.test(value)],
  ['特殊字符（标点或符号）', (value: string) => /[\p{P}\p{S}]/u.test(value)],
] as const;

export function missingMasterPasswordRules(value: string) {
  return requirements.filter(([, meets]) => !meets(value)).map(([label]) => label);
}

// Only for newly chosen master passwords. Never normalize input or gate legacy unlocks.
export function requireNewMasterPassword(value: string) {
  if (missingMasterPasswordRules(value).length) throw new LocalizedError('主密码未满足全部要求');
}

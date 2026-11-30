import { VaultError } from '../../shared/vault/errors';
import type { VaultErrorCode } from '../../shared/vault/errors';
import { dialogMessages } from './messages-dialogs';
import { itemMessages } from './messages-items';
import { shellMessages } from './messages-shell';

// Simplified Chinese is the source text. Columns hold the other desktop languages.
const translatedLocales = ['zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'ar'] as const;
const supportedLocales = ['zh-CN', ...translatedLocales] as const;
type TranslationRow = readonly [
  traditionalChinese: string, english: string, japanese: string, korean: string, french: string,
  german: string, spanish: string, russian: string, arabic: string,
];
const messages = {
  ...dialogMessages,
  ...itemMessages,
  ...shellMessages,
} satisfies Record<string, TranslationRow>;

export type Locale = (typeof supportedLocales)[number];
export type MessageKey = keyof typeof messages;
export type LocalizedText = MessageKey | { key: MessageKey; values: MessageValues };
type MessageValues = Record<string, string | number | { text: LocalizedText }>;
export type Translator = (text: LocalizedText, values?: MessageValues) => string;

function matchLocale(tag: string | undefined): Locale | undefined {
  const normalized = tag?.trim().replace(/_/g, '-').toLowerCase();
  if (!normalized || !/^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/.test(normalized)) return;
  const [language, subtag, region] = normalized.split('-');
  if (language === 'zh') {
    if (subtag === 'hant') return 'zh-TW';
    if (subtag === 'hans') return 'zh-CN';
    return [subtag, region].some((part) => part === 'tw' || part === 'hk' || part === 'mo')
      ? 'zh-TW' : 'zh-CN';
  }
  return supportedLocales.find((locale) => locale === language);
}

export function resolveLocale(system: string | undefined, browser: readonly string[]): Locale {
  return matchLocale(system) ?? browser.map(matchLocale).find((locale) => locale !== undefined) ?? 'en';
}

export function message(key: MessageKey, values: MessageValues): LocalizedText {
  return { key, values };
}

export function translate(locale: Locale, text: LocalizedText, values?: MessageValues): string {
  const key = typeof text === 'string' ? text : text.key;
  const variables = typeof text === 'string' ? values : text.values;
  const row = messages[key];
  const template = locale === 'zh-CN' ? key : row[translatedLocales.indexOf(locale)];
  return template.replace(/\{(\w+)\}/g, (placeholder, name: string) => {
    const value = variables?.[name];
    if (value === undefined) return placeholder;
    if (typeof value === 'object') return translate(locale, value.text);
    if (typeof value === 'number') return value.toLocaleString(locale);
    return `\u2068${value}\u2069`;
  });
}

export class LocalizedError extends Error {
  constructor(readonly text: LocalizedText) {
    super(typeof text === 'string' ? text : text.key);
  }
}

const errorMessages: Record<VaultErrorCode, MessageKey> = {
  storage_unavailable: '无法访问 BuckyOS 存储',
  not_found: '对象不存在',
  conflict: '远端数据已被修改，请重新加载',
  unlock_failed: '主密码错误或密钥数据损坏',
  locked: '保险箱已锁定',
  invalid_envelope: '数据格式不正确或内容已损坏',
  invalid_backup: '备份格式不正确或内容已损坏',
  backup_password_failed: '备份主密码错误或备份内容损坏',
  import_failed: '无法导入备份',
  password_change_failed: '无法修改主密码',
  quota_exceeded: '存储配额不足',
  uncertain_state: '保险箱指针状态不确定，请重新加载确认',
};

export function errorText(error: unknown): LocalizedText {
  if (error instanceof LocalizedError) return error.text;
  if (error instanceof VaultError) return errorMessages[error.code];
  return '操作失败，请重试';
}

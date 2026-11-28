import type { ContentBlock, ItemSummary } from './types';
import { translate } from '../i18n/catalog';
import type { Locale } from '../i18n/catalog';

export type NavKey = 'all' | 'password' | 'article' | 'fav' | 'deleted';
export type SegmentKey = 'all' | 'password' | 'article';

export function timeValue(value: string | number): number {
  if (typeof value === 'number') {
    return value < 1_000_000_000_000 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export function relativeTime(value: string | number, locale: Locale): string {
  const time = timeValue(value);
  const diff = Date.now() - time;
  if (diff < 60_000) {
    return translate(locale, '刚刚');
  }
  const format = new Intl.RelativeTimeFormat(locale);
  if (diff < 3_600_000) {
    return format.format(-Math.floor(diff / 60_000), 'minute');
  }
  if (diff < 86_400_000) {
    return format.format(-Math.floor(diff / 3_600_000), 'hour');
  }
  if (diff < 7 * 86_400_000) {
    return format.format(-Math.floor(diff / 86_400_000), 'day');
  }
  return formatDateTime(time, locale);
}

export function formatDateTime(value: string | number, locale: Locale): string {
  const date = new Date(timeValue(value));
  return date.toLocaleString(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatBytes(bytes: number, locale: Locale): string {
  if (bytes < 1024) {
    return `${bytes.toLocaleString(locale)} B`;
  }
  const number = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  if (bytes < 1024 * 1024) {
    return `${number.format(bytes / 1024)} KB`;
  }
  return `${number.format(bytes / 1024 / 1024)} MB`;
}

export function passwordStrength(password: string): { score: number; label: '很强' | '强' | '中等' | '弱' } {
  let score = 0;
  if (password.length >= 8) score += 18;
  if (password.length >= 12) score += 18;
  if (password.length >= 16) score += 14;
  if (/[a-z]/.test(password)) score += 10;
  if (/[A-Z]/.test(password)) score += 12;
  if (/[0-9]/.test(password)) score += 12;
  if (/[^A-Za-z0-9]/.test(password)) score += 16;
  if (new Set(password).size >= Math.min(10, password.length)) score += 8;
  const normalized = Math.max(0, Math.min(100, score));
  const label = normalized >= 85 ? '很强' : normalized >= 65 ? '强' : normalized >= 40 ? '中等' : '弱';
  return { score: normalized, label };
}

export function matchesQuery(summary: ItemSummary, query: string): boolean {
  const value = query.trim().toLowerCase();
  if (!value) {
    return true;
  }
  return [summary.name, summary.account, summary.tag].some((field) =>
    field.toLowerCase().includes(value),
  );
}

export function filterItems(
  items: ItemSummary[],
  nav: NavKey,
  segment: SegmentKey,
  query: string,
): ItemSummary[] {
  let list = items;
  if (nav === 'deleted') {
    list = list.filter((item) => item.deleted);
  } else {
    list = list.filter((item) => !item.deleted);
    if (nav === 'password') list = list.filter((item) => item.type === 'password');
    if (nav === 'article') list = list.filter((item) => item.type === 'article');
    if (nav === 'fav') list = list.filter((item) => item.favorite);
  }
  if (segment !== 'all' && nav !== 'deleted') {
    list = list.filter((item) => item.type === segment);
  }
  return list.filter((item) => matchesQuery(item, query));
}

export function badgeFor(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '??';
  const chars = Array.from(trimmed);
  const ascii = /^[A-Za-z0-9]/.test(trimmed);
  return chars.slice(0, 2).join('').toUpperCase().slice(0, ascii ? 2 : 1);
}

const GRADIENTS = [
  'linear-gradient(145deg,#4a6fe3,#3a5fd0)',
  'linear-gradient(145deg,#8b6bc7,#6f4fae)',
  'linear-gradient(145deg,#d98b2b,#b56f1c)',
  'linear-gradient(145deg,#2fa36b,#247f52)',
  'linear-gradient(145deg,#5b8def,#3a5fd0)',
  'linear-gradient(145deg,#c76b9b,#a34b78)',
];

export function gradientFor(name: string): string {
  let hash = 0;
  for (const char of name) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return GRADIENTS[hash % GRADIENTS.length];
}

export function parseArticleText(text: string): ContentBlock[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ContentBlock[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ type: 'paragraph', text: paragraph.join(' ') });
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list.length > 0) {
      blocks.push({ type: 'list', items: list });
      list = [];
    }
  };
  const flushText = () => {
    flushParagraph();
    flushList();
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (code !== null) {
      if (line === '```') {
        blocks.push({ type: 'code', text: code.join('\n') });
        code = null;
      } else {
        code.push(rawLine);
      }
      continue;
    }
    if (line.startsWith('```')) {
      flushText();
      code = [];
      continue;
    }
    if (!line) {
      flushText();
      continue;
    }
    if (line.startsWith('# ')) {
      flushText();
      blocks.push({ type: 'heading', text: line.slice(2).trim() });
      continue;
    }
    if (line.startsWith('> ')) {
      flushText();
      blocks.push({ type: 'quote', text: line.slice(2).trim() });
      continue;
    }
    if (line.startsWith('- ')) {
      flushParagraph();
      list.push(line.slice(2));
      continue;
    }
    flushList();
    paragraph.push(line);
  }

  if (code !== null && code.some((value) => value.trim())) {
    blocks.push({ type: 'code', text: code.join('\n') });
  }
  flushText();
  return blocks;
}

export function serializeArticleBlocks(blocks: ContentBlock[]): string {
  return blocks
    .map((block) => {
      if (block.type === 'heading') return `# ${block.text}`;
      if (block.type === 'quote') return `> ${block.text}`;
      if (block.type === 'code') return `\`\`\`\n${block.text}\n\`\`\``;
      if (block.type === 'list') return block.items.map((item) => `- ${item}`).join('\n');
      return block.text;
    })
    .join('\n\n');
}

export function countArticleBlocks(blocks: ContentBlock[]): number {
  return blocks.length;
}

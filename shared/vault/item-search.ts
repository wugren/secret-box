import type { ItemSummary } from './types';

export function matchesQuery(summary: ItemSummary, query: string): boolean {
  const value = query.trim().toLowerCase();
  if (!value) {
    return true;
  }
  return [summary.name, summary.account, summary.tag].some((field) =>
    field.toLowerCase().includes(value),
  );
}

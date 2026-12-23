import { originOf, passwordOriginMatch } from './credential-origin';
import type { SnapshotEntry } from './metadata-snapshot';
import { selectLongestOriginMatches } from './origin-match';
import type { AutomaticFillChoice } from './protocol';
import { updateTarget } from './update-target';

function metadataCandidate({ metadata, recordVersion }: SnapshotEntry, sourceOrigin?: string): AutomaticFillChoice {
  return {
    id: metadata.id, name: metadata.name, account: metadata.account, tag: metadata.tag,
    recordVersion, updatedAt: metadata.updated_at, sourceOrigin,
  };
}

export function siteAccountCandidates(
  rows: SnapshotEntry[], origin: string,
  options: { automatic: boolean; allowPublicSuffix: (source: string) => boolean },
): AutomaticFillChoice[] {
  const candidates: Array<{ item: AutomaticFillChoice; source: string }> = [];
  for (const row of rows) {
    const source = originOf(row.metadata.url);
    if (!source) continue;
    const match = passwordOriginMatch(origin, source);
    if (!match || (match === 'psl' && (options.automatic || !options.allowPublicSuffix(source)))) continue;
    candidates.push({ item: metadataCandidate(row, match === 'psl' ? source : undefined), source });
  }
  return selectLongestOriginMatches(origin, candidates);
}

export function pendingSiteCandidates(
  rows: SnapshotEntry[], origin: string,
  options: { allowPublicSuffix: (source: string) => boolean },
): AutomaticFillChoice[] {
  const entries: AutomaticFillChoice[] = [];
  for (const row of rows) {
    const source = originOf(row.metadata.url);
    if (!source) continue;
    const match = passwordOriginMatch(origin, source);
    if (!match || (match === 'psl' && !options.allowPublicSuffix(source))) continue;
    entries.push(metadataCandidate(row, match === 'psl' ? source : undefined));
  }
  return entries;
}

export function resolvePendingMatches(
  ordered: AutomaticFillChoice[],
  input: { account: string; usernameEdited: boolean; hasCurrentPassword: boolean; filledItemId?: string },
): { matchedId?: string; choices: AutomaticFillChoice[]; preferredUpdateId?: string } {
  const account = input.account.trim();
  if (input.filledItemId) {
    const filled = ordered.find((entry) => entry.id === input.filledItemId && !entry.sourceOrigin &&
      (entry.account === account || !account));
    if (filled) return { matchedId: filled.id, choices: [] };
  }
  return updateTarget(ordered, account, input.usernameEdited, input.hasCurrentPassword);
}

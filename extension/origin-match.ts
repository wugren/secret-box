export function originMatchDepth(origin: string, source: string): number {
  let target: string;
  let stored: string;
  try {
    target = new URL(origin).hostname.toLowerCase().replace(/\.$/u, '');
    stored = new URL(source).hostname.toLowerCase().replace(/\.$/u, '');
  } catch {
    return 0;
  }
  if (!target || !stored) return 0;
  const left = target.split('.');
  const right = stored.split('.');
  let depth = 0;
  while (depth < left.length && depth < right.length &&
    left[left.length - 1 - depth] === right[right.length - 1 - depth]) depth += 1;
  return depth;
}

export function selectLongestOriginMatches<T>(targetOrigin: string, candidates: Array<{ item: T; source: string }>): T[] {
  const scored = candidates.map(({ item, source }) => ({ item, depth: originMatchDepth(targetOrigin, source) }));
  let longest = 0;
  for (const { depth } of scored) if (depth > longest) longest = depth;
  if (!longest) return [];
  return scored.filter(({ depth }) => depth === longest).map(({ item }) => item);
}

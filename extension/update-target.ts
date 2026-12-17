type Match = { id: string; account: string; sourceOrigin?: string; passwordMatches: boolean; previousPasswordMatches: boolean };

// Both lists are in suggestion priority order. Only the best record per name
// may supply a weak match, but an exact duplicate can occur anywhere.
export function updateTarget<T extends Match>(ordered: T[], best: T[], account: string,
  usernameEdited: boolean, changingPassword: boolean): {
    matchedId?: string; weakMatch?: T; choices: T[]; preferredUpdateId?: string;
  } {
  const exact = ordered.filter(({ sourceOrigin }) => !sourceOrigin);
  const sameAccount = exact.filter((entry) => entry.account === account);
  const inferAccount = !account && !usernameEdited;
  const knownPassword = inferAccount ? exact.filter((entry) => entry.previousPasswordMatches) : [];
  if (inferAccount && !knownPassword.length) {
    const prior = best.find((entry) => entry.sourceOrigin && entry.previousPasswordMatches);
    if (prior) return prior.passwordMatches ? { weakMatch: prior, choices: [] } : { choices: [prior] };
  }
  const direct = knownPassword.length ? knownPassword : sameAccount;
  const fallback = inferAccount && !direct.length;
  const candidates = fallback ? exact : direct;
  const preferred = fallback ? exact[0] : undefined;
  const duplicate = preferred ? (preferred.passwordMatches ? preferred : undefined) : direct.find((entry) => entry.passwordMatches);
  if (duplicate) return { matchedId: duplicate.id, choices: [] };
  const previous = changingPassword ? candidates.filter((entry) => entry.previousPasswordMatches) : [];
  const weakMatch = best.find((entry) => entry.sourceOrigin && entry.account === account && entry.passwordMatches);
  return { weakMatch, choices: previous.length ? previous : candidates, preferredUpdateId: preferred?.id };
}

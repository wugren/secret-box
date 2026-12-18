type MatchTarget = { id: string; account: string; sourceOrigin?: string };

// Chromium 158 GetMatchForUpdating without password comparison: an exact-origin
// record with the submitted username is an update candidate; a related-domain
// (public-suffix) record only qualifies for password-change submissions. An
// empty, unedited username falls back to an exact empty-username record, then
// the first candidate in priority order. `ordered` is ordered by exact origin
// first, then recent use, update time and username.
export function updateTarget<T extends MatchTarget>(ordered: T[], account: string, usernameEdited: boolean,
  changingPassword: boolean): { choices: T[]; preferredUpdateId?: string } {
  if (!account && !usernameEdited) {
    const exact = ordered.filter((entry) => !entry.sourceOrigin);
    const empty = exact.find((entry) => entry.account === '');
    const chosen = empty ?? exact[0];
    return chosen ? { choices: [chosen], preferredUpdateId: chosen.id } : { choices: [] };
  }
  const usernameMatch = ordered.find((entry) => entry.account === account);
  if (!usernameMatch) return { choices: [] };
  if (usernameMatch.sourceOrigin) {
    return changingPassword ? { choices: [usernameMatch], preferredUpdateId: usernameMatch.id } : { choices: [] };
  }
  return { choices: ordered.filter((entry) => !entry.sourceOrigin && entry.account === account) };
}

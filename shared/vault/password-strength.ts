export function passwordStrengthScore(password: string): number {
  let score = 0;
  if (password.length >= 8) score += 18;
  if (password.length >= 12) score += 18;
  if (password.length >= 16) score += 14;
  if (/[a-z]/.test(password)) score += 10;
  if (/[A-Z]/.test(password)) score += 12;
  if (/[0-9]/.test(password)) score += 12;
  if (/[^A-Za-z0-9]/.test(password)) score += 16;
  if (new Set(password).size >= Math.min(10, password.length)) score += 8;
  return Math.max(0, Math.min(100, score));
}

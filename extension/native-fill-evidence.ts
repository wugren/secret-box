import { HINT_TTL } from './protocol';

// Chrome keeps autofill state on the field; the fallback record spans the
// candidate and prompt window instead of a short fixed timer.
export const NATIVE_FILL_LIFETIME = HINT_TTL;

export type NativeFillProblem = 'unobserved' | 'expired' | 'mismatch';

export interface NativeFillRecord {
  digest: string;
  expiresAt: number;
}

export interface NativeFillCheck {
  fieldMatches: boolean;
  valueUnchanged: boolean;
  sameContext: boolean;
  digestMatches: boolean;
  parentMatches: boolean;
  sectionMatches: boolean;
  triggerMatches: boolean;
  accountOtp: boolean;
  lengthOk: boolean;
}

export function nativeFillProblem(record: NativeFillRecord | undefined, now: number,
  check: NativeFillCheck): NativeFillProblem | undefined {
  if (!record || !check.fieldMatches) return 'unobserved';
  if (now >= record.expiresAt) return 'expired';
  if (check.accountOtp || !check.parentMatches || !check.sectionMatches || !check.triggerMatches ||
      !check.lengthOk || !check.valueUnchanged || !check.sameContext || !check.digestMatches) return 'mismatch';
  return undefined;
}

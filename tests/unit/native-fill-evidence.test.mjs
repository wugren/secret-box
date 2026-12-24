import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'vite';

const [{ output }] = await build({
  configFile: false, logLevel: 'silent',
  build: { write: false, lib: { entry: 'extension/native-fill-evidence.ts', formats: ['es'] } },
});
const { NATIVE_FILL_LIFETIME, nativeFillProblem } =
  await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'));

const valid = {
  fieldMatches: true, valueUnchanged: true, sameContext: true, digestMatches: true,
  parentMatches: true, sectionMatches: true, triggerMatches: true, accountOtp: false, lengthOk: true,
};
const record = { digest: 'digest', expiresAt: NATIVE_FILL_LIFETIME };

test('T-003 native fill evidence stays valid beyond the old 2s/30s windows and expires with the candidate window', () => {
  assert.equal(NATIVE_FILL_LIFETIME, 120_000);
  assert.equal(nativeFillProblem(record, 3_000, valid), undefined);
  assert.equal(nativeFillProblem(record, 30_001, valid), undefined);
  assert.equal(nativeFillProblem(record, NATIVE_FILL_LIFETIME - 1, valid), undefined);
  assert.equal(nativeFillProblem(record, NATIVE_FILL_LIFETIME, valid), 'expired');
});

test('T-003 missing records or a changed field are unobserved', () => {
  assert.equal(nativeFillProblem(undefined, 10, valid), 'unobserved');
  assert.equal(nativeFillProblem(record, 31_000, { ...valid, fieldMatches: false }), 'unobserved');
});

test('T-003 edit, clear, reset, replacement, value change and route change invalidate the evidence immediately', () => {
  for (const key of ['valueUnchanged', 'sameContext', 'digestMatches', 'parentMatches', 'sectionMatches', 'triggerMatches', 'lengthOk']) {
    assert.equal(nativeFillProblem(record, 31_000, { ...valid, [key]: false }), 'mismatch', key);
  }
  assert.equal(nativeFillProblem(record, 31_000, { ...valid, accountOtp: true }), 'mismatch');
});

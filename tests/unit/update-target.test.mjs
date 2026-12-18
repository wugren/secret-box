import { test } from 'node:test';
import assert from 'node:assert/strict';
import { updateTarget } from '../../extension/update-target.ts';

const entry = (id, account, sourceOrigin) => ({ id, account, ...(sourceOrigin ? { sourceOrigin } : {}) });
const ids = (result) => result.choices.map(({ id }) => id);

test('MD03 exact-origin candidates for the submitted username become update choices', () => {
  const entries = [entry('A', 'alice'), entry('B', 'bob'), entry('A2', 'alice')];
  const result = updateTarget(entries, 'alice', false, false);
  assert.deepEqual(ids(result), ['A', 'A2']);
  assert.equal(result.preferredUpdateId, undefined);
});

test('MD03 other usernames never become update choices', () => {
  const entries = [entry('A', 'alice'), entry('B', 'bob')];
  assert.deepEqual(ids(updateTarget(entries, 'carol', false, true)), []);
  assert.deepEqual(ids(updateTarget(entries, 'alice', true, true)), ['A']);
});

test('MD03 a related-domain weak match only qualifies for password-change submissions', () => {
  const related = entry('R', 'alice', 'https://login.example.test');
  assert.deepEqual(ids(updateTarget([related], 'alice', false, false)), []);
  const change = updateTarget([related], 'alice', false, true);
  assert.deepEqual(ids(change), ['R']);
  assert.equal(change.preferredUpdateId, 'R');
  const withExact = [entry('E', 'alice'), related];
  assert.deepEqual(ids(updateTarget(withExact, 'alice', false, true)), ['E']);
});

test('MD03 an empty unedited username prefers an exact empty-username record, then the first candidate', () => {
  const exactEmpty = entry('EMPTY', '');
  const entries = [entry('A', 'alice'), exactEmpty];
  const preferred = updateTarget(entries, '', false, false);
  assert.deepEqual(ids(preferred), ['EMPTY']);
  assert.equal(preferred.preferredUpdateId, 'EMPTY');

  const fallback = updateTarget([entry('A', 'alice'), entry('B', 'bob')], '', false, false);
  assert.deepEqual(ids(fallback), ['A']);
  assert.equal(fallback.preferredUpdateId, 'A');
  assert.deepEqual(ids(updateTarget([], '', false, false)), []);
});

test('MD03 an empty username falls back only to exact-origin candidates', () => {
  const relatedEmpty = entry('R', '', 'https://login.example.test');
  assert.deepEqual(ids(updateTarget([relatedEmpty], '', false, false)), []);
  assert.deepEqual(ids(updateTarget([relatedEmpty], '', false, true)), []);
  const related = entry('R', 'alice', 'https://login.example.test');
  assert.deepEqual(ids(updateTarget([related], '', false, false)), []);
  const fallback = updateTarget([related, entry('A', 'alice')], '', false, false);
  assert.deepEqual(ids(fallback), ['A']);
  assert.equal(fallback.preferredUpdateId, 'A');
});

test('MD03 an edited empty username only uses an exact empty-username record', () => {
  const entries = [entry('EMPTY', ''), entry('A', 'alice')];
  const edited = updateTarget(entries, '', true, false);
  assert.deepEqual(ids(edited), ['EMPTY']);
  assert.equal(edited.preferredUpdateId, undefined);
  assert.deepEqual(ids(updateTarget([entry('A', 'alice')], '', true, false)), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { updateTarget } from '../../extension/update-target.ts';

const alice = { id: 'A', account: 'alice', passwordMatches: false, previousPasswordMatches: false };
const bob = { ...alice, id: 'B', account: 'bob' };
const empty = { ...alice, id: 'empty', account: '' };
const known = { ...bob, previousPasswordMatches: true };
const duplicate = { ...known, passwordMatches: true };

test('C06 matching a password takes precedence over an unnamed record and the preferred record', () => {
  const entries = [alice, empty, known];
  const change = updateTarget(entries, entries, '', false, true);
  assert.deepEqual(change.choices, [known]);
  assert.equal(change.preferredUpdateId, undefined);
  const login = updateTarget([alice, empty, duplicate], [alice, empty, duplicate], '', false, false);
  assert.equal(login.matchedId, bob.id);
  assert.deepEqual(login.choices, []);
});

test('C06 exact fallback follows use order and still offers alternative records', () => {
  for (const entries of [[alice, bob], [bob, alice]]) {
    const result = updateTarget(entries, entries, '', false, false);
    assert.equal(result.preferredUpdateId, entries[0].id);
    assert.deepEqual(result.choices, entries);
  }
  const named = updateTarget([alice, empty], [alice, empty], '', false, false);
  assert.deepEqual(named.choices, [empty]);
  assert.equal(named.preferredUpdateId, undefined);
});

test('C06 edited, explicitly named, absent and weak-only candidates cannot trigger a preferred fallback', () => {
  const weak = { ...alice, sourceOrigin: 'https://other.fixture.test' };
  for (const [entries, account, edited] of [[[alice, bob], '', true], [[duplicate], 'new-name', true],
    [[duplicate], 'new-name', false], [[], '', false], [[weak], '', false]]) {
    const result = updateTarget(entries, entries, account, edited, false);
    assert.equal(result.preferredUpdateId, undefined);
    assert.equal(result.matchedId, undefined);
    assert.deepEqual(result.choices, []);
  }
});

test('C06 a same-name duplicate outside preferred records wins over a password change', () => {
  const other = { ...duplicate, account: alice.account, previousPasswordMatches: false };
  const changing = { ...alice, previousPasswordMatches: true };
  const result = updateTarget([changing, other], [changing], alice.account, false, true);
  assert.equal(result.matchedId, other.id);
  assert.deepEqual(result.choices, []);
});

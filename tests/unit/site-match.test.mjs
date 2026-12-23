import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { pendingSiteCandidates, resolvePendingMatches, siteAccountCandidates } = await server.ssrLoadModule('/extension/site-match.ts');
const { parseSnapshot } = await server.ssrLoadModule('/extension/metadata-snapshot.ts');

const target = 'https://accounts.psl-fixture.test';
const related = 'https://login.psl-fixture.test';
const uuid = (value) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const entry = (n, account, url, overrides = {}) => ({
  metadata: {
    schema: 1, id: uuid(n), type: 'password', name: `Record ${n}`, account, tag: 'test',
    favorite: false, deleted: false, created_at: '2026-01-01T00:00:00.000Z',
    updated_at: overrides.updated_at ?? '2026-01-02T00:00:00.000Z', url,
  },
  recordVersion: overrides.recordVersion ?? uuid(1000 + n),
});
const action = ({ matchedId, choices }) => (matchedId ? 'none' : choices.length ? 'update' : 'new');

test('U01 site account candidates keep longest-domain rules, duplicates and empty accounts', () => {
  const rows = [
    entry(1, 'alice', target),
    entry(2, 'alice', target),
    entry(3, '', target),
    entry(4, 'related-user', related),
    entry(5, 'outsider', 'https://other.example.test'),
    entry(6, 'bob', 'https://profile.psl-fixture.test'),
  ];
  const exactTier = siteAccountCandidates(rows, target, { automatic: false, allowPublicSuffix: () => true });
  assert.deepEqual(exactTier.map(({ account, id }) => [account, id]), [
    ['alice', uuid(1)], ['alice', uuid(2)], ['', uuid(3)],
  ]);
  assert.equal(exactTier.every((candidate) => candidate.sourceOrigin === undefined), true);
  assert.equal(exactTier[0].recordVersion, uuid(1001));
  assert.equal(exactTier[0].updatedAt, '2026-01-02T00:00:00.000Z');

  const automatic = siteAccountCandidates(rows, target, { automatic: true, allowPublicSuffix: () => true });
  assert.deepEqual(automatic.map(({ id }) => id), [uuid(1), uuid(2), uuid(3)], 'automatic fill stays exact-origin only');

  const relatedOnly = [entry(4, 'related-user', related)];
  const pslAllowed = siteAccountCandidates(relatedOnly, target, { automatic: false, allowPublicSuffix: () => true });
  assert.deepEqual(pslAllowed.map(({ account, sourceOrigin }) => [account, sourceOrigin]), [
    ['related-user', related],
  ]);
  assert.deepEqual(siteAccountCandidates(relatedOnly, target, { automatic: false, allowPublicSuffix: () => false }), []);
  assert.deepEqual(siteAccountCandidates(relatedOnly, target, { automatic: true, allowPublicSuffix: () => true }), []);
  assert.deepEqual(siteAccountCandidates([entry(7, 'broken', 'not a url')], target, {
    automatic: false, allowPublicSuffix: () => true,
  }), []);
});

test('U01 pending candidates separate exact and related-domain matches for save classification', () => {
  const rows = [entry(1, 'exact-user', target), entry(2, 'related-user', related), entry(3, 'outsider', 'https://other.example.test')];
  const allowed = pendingSiteCandidates(rows, target, { allowPublicSuffix: () => true });
  assert.deepEqual(allowed.map(({ account, sourceOrigin, recordVersion }) => [account, sourceOrigin, recordVersion]), [
    ['exact-user', undefined, uuid(1001)],
    ['related-user', related, uuid(1002)],
  ]);
  const denied = pendingSiteCandidates(rows, target, { allowPublicSuffix: () => false });
  assert.deepEqual(denied.map(({ account }) => account), ['exact-user']);
});

test('U01 pending classification matches Chrome update rules for new, update and already-saved cases', () => {
  const ordered = [
    { ...pendingSiteCandidates([entry(1, 'alice', target)], target, { allowPublicSuffix: () => true })[0] },
    { ...pendingSiteCandidates([entry(2, 'bob', target)], target, { allowPublicSuffix: () => true })[0] },
    { ...pendingSiteCandidates([entry(3, 'dup', target)], target, { allowPublicSuffix: () => true })[0] },
    { ...pendingSiteCandidates([entry(4, 'dup', target)], target, { allowPublicSuffix: () => true })[0] },
  ];
  const asUpdate = (input) => resolvePendingMatches(ordered, { usernameEdited: false, hasCurrentPassword: false, ...input });
  assert.equal(action(asUpdate({ account: 'alice' })), 'update');
  assert.deepEqual(asUpdate({ account: 'alice' }).choices.map(({ id }) => id), [uuid(1)]);
  assert.equal(action(asUpdate({ account: 'dup' })), 'update');
  assert.deepEqual(asUpdate({ account: 'dup' }).choices.map(({ id }) => id), [uuid(3), uuid(4)]);
  assert.equal(action(asUpdate({ account: 'unknown' })), 'new');
  assert.equal(action(asUpdate({ account: 'alice', filledItemId: uuid(1) })), 'none');
  assert.deepEqual(asUpdate({ account: 'alice', filledItemId: uuid(1) }).choices, []);
  assert.equal(action(asUpdate({ account: '', filledItemId: uuid(2) })), 'none');
  assert.equal(action(asUpdate({ account: 'bob', filledItemId: uuid(1) })), 'update');
  assert.equal(action(asUpdate({ account: 'alice', filledItemId: 'not-a-match' })), 'update');

  const relatedOrdered = pendingSiteCandidates([entry(5, 'related-user', related)], target, { allowPublicSuffix: () => true });
  assert.equal(action(resolvePendingMatches(relatedOrdered, {
    account: 'related-user', usernameEdited: false, hasCurrentPassword: false,
  })), 'new', 'related-domain records never become ordinary-login updates');
  assert.equal(action(resolvePendingMatches(relatedOrdered, {
    account: 'related-user', usernameEdited: false, hasCurrentPassword: true,
  })), 'update');
  assert.equal(action(resolvePendingMatches(relatedOrdered, {
    account: 'related-user', usernameEdited: false, hasCurrentPassword: false, filledItemId: uuid(5),
  })), 'new', 'the already-filled shortcut only covers exact-origin records');

  const withEmpty = pendingSiteCandidates([entry(6, '', target), entry(7, 'alice', target)], target, { allowPublicSuffix: () => true });
  const emptyFallback = resolvePendingMatches(withEmpty, { account: '', usernameEdited: false, hasCurrentPassword: false });
  assert.deepEqual(emptyFallback.choices.map(({ id }) => id), [uuid(6)]);
  assert.equal(emptyFallback.preferredUpdateId, uuid(6));
  const prefixed = resolvePendingMatches(withEmpty, { account: 'other', usernameEdited: false, hasCurrentPassword: false });
  assert.equal(action(prefixed), 'new');
});

test('U01 snapshots carry only matching metadata and reject deleted or non-v2 records', () => {
  const bindingId = 'binding-u01';
  const generation = '11111111-1111-4111-8111-111111111111';
  const snapshot = (entries) => ({
    schema: 1, bindingId, savedAt: 1000,
    version: { generation, version: 4, etag: 'pointer-4', objId: 'pointer-obj' }, entries,
  });
  const valid = parseSnapshot(snapshot([{
    metadata: { ...entry(1, 'alice', target).metadata, password: 'synthetic-secret', note: 'synthetic-note' },
    recordVersion: uuid(1001),
  }]), bindingId);
  assert.ok(valid);
  assert.equal(JSON.stringify(valid).includes('synthetic-secret'), false);
  assert.equal(JSON.stringify(valid).includes('synthetic-note'), false);
  const candidates = siteAccountCandidates(valid.entries, target, { automatic: false, allowPublicSuffix: () => true });
  assert.deepEqual(candidates.map(({ account }) => account), ['alice']);

  const deleted = parseSnapshot(snapshot([{ metadata: { ...entry(1, 'alice', target).metadata, deleted: true }, recordVersion: uuid(1001) }]), bindingId);
  assert.equal(deleted, undefined);
  const nonV2 = parseSnapshot(snapshot([{ metadata: { ...entry(1, 'alice', target).metadata, type: 'article' }, recordVersion: uuid(1001) }]), bindingId);
  assert.equal(nonV2, undefined);
});

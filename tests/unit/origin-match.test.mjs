import { test } from 'node:test';
import assert from 'node:assert/strict';
import { originMatchDepth, selectLongestOriginMatches } from '../../extension/origin-match.ts';

test('LD01 computes shared domain suffix labels for exact, parent, child, sibling and unrelated hosts', () => {
  assert.equal(originMatchDepth('https://accounts.psl-fixture.test', 'https://accounts.psl-fixture.test'), 3);
  assert.equal(originMatchDepth('https://accounts.psl-fixture.test', 'https://login.psl-fixture.test'), 2);
  assert.equal(originMatchDepth('https://a.b.example.com', 'https://b.example.com'), 3);
  assert.equal(originMatchDepth('https://a.b.example.com', 'https://c.b.example.com'), 3);
  assert.equal(originMatchDepth('https://a.b.example.com', 'https://example.com'), 2);
  assert.equal(originMatchDepth('https://a.b.example.com', 'https://x.example.org'), 0);
  assert.equal(originMatchDepth('https://accounts.google.com', 'https://myaccount.google.com'), 2);
  assert.equal(originMatchDepth('https://a.example.com:444', 'https://a.example.com'), 3);
  assert.equal(originMatchDepth('not a url', 'https://a.example.com'), 0);
  assert.equal(originMatchDepth('https://www.example.com', 'https://www.example.com'), 3);
});

test('LD01 keeps only the longest shared-suffix tier and every candidate in it', () => {
  const candidates = [
    { item: 'sibling', source: 'https://login.psl-fixture.test' },
    { item: 'exact', source: 'https://accounts.psl-fixture.test' },
    { item: 'parent', source: 'https://psl-fixture.test' },
  ];
  assert.deepEqual(selectLongestOriginMatches('https://accounts.psl-fixture.test', candidates), ['exact']);

  const deeper = [
    { item: 'parent', source: 'https://example.com' },
    { item: 'sibling', source: 'https://c.b.example.com' },
    { item: 'child', source: 'https://b.example.com' },
  ];
  assert.deepEqual(selectLongestOriginMatches('https://a.b.example.com', deeper), ['sibling', 'child']);
  assert.deepEqual(selectLongestOriginMatches('https://a.b.example.com', [{ item: 'none', source: 'https://x.example.org' }]), []);
  assert.deepEqual(selectLongestOriginMatches('https://a.b.example.com', []), []);
});

test('LD05 same-tier candidates keep the incoming priority order without deduplicating usernames', () => {
  const ordered = [
    { item: 'alice-exact', source: 'https://a.example.com' },
    { item: 'bob-exact', source: 'https://a.example.com' },
    { item: 'alice-duplicate', source: 'https://a.example.com' },
  ];
  assert.deepEqual(selectLongestOriginMatches('https://a.example.com', ordered),
    ['alice-exact', 'bob-exact', 'alice-duplicate']);

  const mixed = [
    { item: 'weak-input-first', source: 'https://login.example.com' },
    { item: 'exact-first', source: 'https://a.example.com' },
    { item: 'exact-second', source: 'https://a.example.com' },
  ];
  assert.deepEqual(selectLongestOriginMatches('https://a.example.com', mixed), ['exact-first', 'exact-second']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PanelAccess } from '../../extension/panel-access.ts';

test('L05 only connected panels admitted before expiry retain access', () => {
  const panels = new PanelAccess();
  const expiry = 300_000;
  panels.open('first');
  panels.admit('first', expiry, 0);
  panels.close('first');
  assert.equal(panels.retained, false);
  assert.equal(panels.allows(undefined, expiry, expiry - 1), true);
  assert.equal(panels.allows('first', expiry, expiry), false);

  panels.open('live');
  panels.admit('live', expiry, expiry - 1);
  panels.admit('disconnected', expiry, expiry - 1);
  panels.open('late');
  panels.admit('late', expiry, expiry);
  for (const now of [expiry, expiry + 60_000]) {
    assert.equal(panels.allows('live', expiry, now), true);
    assert.equal(panels.allows(undefined, expiry, now), false, 'web fill has no panel identity');
    assert.equal(panels.allows('late', expiry, now), false);
    assert.equal(panels.allows('disconnected', expiry, now), false);
  }
  assert.equal(panels.retained, true);
  panels.close('live');
  panels.open('live');
  assert.equal(panels.retained, false);
  assert.equal(panels.allows('live', expiry, expiry + 60_000), false);
});

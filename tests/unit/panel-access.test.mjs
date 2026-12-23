import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PanelAccess } from '../../extension/panel-access.ts';

test('U02 L05 live panels, reopened panels and web fills share the original deadline', () => {
  const panels = new PanelAccess();
  const expiry = 300_000;
  // Exercise the original admission path when replaying this regression against an older build.
  panels.open?.('live');
  panels.admit?.('live', expiry, 0);
  for (const documentId of ['live', undefined]) {
    assert.equal(panels.allows(documentId, expiry, 0), true);
    assert.equal(panels.allows(documentId, expiry, expiry - 1), true);
    assert.equal(panels.allows(documentId, 0, expiry - 1), false, 'manual lock revokes access early');
  }
  for (const now of [expiry, expiry + 1, expiry + 60_000]) {
    for (const documentId of ['live', 'reopened', undefined]) {
      assert.equal(panels.allows(documentId, expiry, now), false);
      assert.equal(panels.allows(documentId, 0, now), false);
    }
  }
});

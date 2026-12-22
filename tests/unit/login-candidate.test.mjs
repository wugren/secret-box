import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loginCandidateState } from '../../extension/protocol.ts';

test('U01 fill markers cannot substitute for submission, field attribution or authentication', () => {
  for (const marked of [false, true]) {
    for (const submitted of [false, true]) {
      for (const attributed of [false, true]) {
        const candidate = { marked, submitted, attributed };
        const states = [false, true].map((authenticated) => loginCandidateState({ ...candidate, authenticated }));
        assert.deepEqual(states, submitted && attributed ? ['pending', 'confirmed'] : ['reject', 'reject'],
          JSON.stringify(candidate));
      }
    }
  }
});

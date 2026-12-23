import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { IdleLock, isIdleExpired } = await server.ssrLoadModule('/app/vault/idle-lock.ts');

test('U02 idle access ends exactly five minutes after the last valid input', () => {
  const start = 1234;
  assert.equal(isIdleExpired(start, start + 299999), false);
  assert.equal(isIdleExpired(start, start + 300000), true);
  assert.equal(isIdleExpired(start, start + 300001), true);
  const idle = new IdleLock(start);
  assert.equal(idle.remaining(start + 299999), 1);
  assert.equal(idle.touch(start + 299999), true);
  assert.equal(idle.remaining(start + 300000), 299999);
  assert.equal(idle.touch(start + 599999), false);
  assert.equal(idle.remaining(start + 600000), 0);
  assert.equal(idle.touch(start), false);
});

test('U02 manual lock and delayed expiry checks permanently revoke the old clock', () => {
  for (const manual of [true, false]) {
    const idle = new IdleLock(0);
    if (manual) idle.lock();
    else assert.equal(idle.remaining(400000), 0);
    assert.equal(idle.touch(1), false);
    idle.lock();
    assert.equal(idle.remaining(2), 0);
  }
});

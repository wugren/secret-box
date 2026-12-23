import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { missingMasterPasswordRules, requireNewMasterPassword } =
  await server.ssrLoadModule('/app/vault/master-password.ts');
const { VaultSession } = await server.ssrLoadModule('/app/vault/session.ts');

test('U01 only new master passwords with at least ten code points and all four classes pass', async () => {
  for (const value of ['Aa1234567!', 'Aa12345678_', 'Aa1234567。', 'Ab1234567🔑', 'Aa123456! ']) {
    assert.deepEqual(missingMasterPasswordRules(value), []);
    assert.doesNotThrow(() => requireNewMasterPassword(value));
  }
  for (const [value, missing] of [
    ['', 5], ['Aa123456!', 1], ['Aa123456🔑', 1], ['aa1234567!', 1], ['AA1234567!', 1],
    ['Aaabcdefg!', 1], ['Aa12345678', 1], ['Aa1234567 ', 1], ['Aa1234567字', 1],
  ]) {
    assert.equal(missingMasterPasswordRules(value).length, missing);
    assert.throws(() => requireNewMasterPassword(value), /主密码未满足全部要求/);
    await assert.rejects(VaultSession.create({}, value), /主密码未满足全部要求/);
  }
});

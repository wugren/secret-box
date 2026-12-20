import assert from 'node:assert/strict';
import { test } from 'node:test';
import { passwordManagementUrl } from '../../extension/origins.ts';

const zoneHost = 'node.example.test';
test('A03 a direct binding keeps the installed app site, including a custom hostname', () => {
  for (const appOrigin of ['https://secret-box.node.example.test', 'https://vault.example.test']) {
    assert.equal(passwordManagementUrl({ appOrigin, zoneHost }), appOrigin);
  }
});

test('A03 Zone and system hosts open the Secret Box subdomain directly', () => {
  for (const appOrigin of ['https://node.example.test', 'https://sys.node.example.test']) {
    assert.equal(passwordManagementUrl({ appOrigin, zoneHost }), 'https://secret-box.node.example.test');
  }
  assert.throws(() => passwordManagementUrl({ appOrigin: 'http://node.example.test', zoneHost }));
});

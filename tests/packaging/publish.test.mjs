import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { publishProduction } from '../../scripts/publish-production.mjs';

const app = { name: 'secret-box', owner: 'did:bns:wugren', did: 'did:bns:secret-box.wugren', version: '1.0.0' };
const valid = { valid: true, app: { ...app, app_doc_object_id: 'object' }, pikg_digest: 'sha256:' + 'a'.repeat(64) };
const zoneArgs = ['--zone', 'zone.example.com'];
const unconfirmed = 'Publication failed or unconfirmed. Check the shelf for version conflicts or partial changes before retrying.';
const conflict = 'The shelf refused the package as a same-version content conflict; nothing was changed. Publish a new version or unpublish it first. VERSION_CONFLICT';

function ok(data) {
  return { status: 0, stdout: JSON.stringify({ ok: true, data }) };
}

function mockPublish(t, publish) {
  const calls = [];
  const cli = t.mock.method(childProcess, 'spawnSync', (_, args) => {
    calls.push(args.join(' '));
    if (calls.length === 1) return ok({ syntax: 'buckyos app publish <pikg>' });
    if (calls.length === 2) return ok(valid);
    if (calls.length === 3) return ok({ zone: 'zone.example.com', principal_kind: 'user', principal: 'wugren' });
    if ('stdout' in publish) return { status: publish.status ?? 0, stdout: publish.stdout };
    return { status: publish.status ?? 6, stdout: JSON.stringify({ ok: false, error: publish.error }) };
  });
  syncBuiltinESMExports();
  t.after(() => {
    cli.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({ result: { zone_did: 'did:bns:wugren' } }),
  }));
  return calls;
}

const submissions = calls => calls.filter(call => call.includes(' app publish ')).length;

test('T-002 rejects invalid or mismatched packages before target selection', async (t) => {
  let info;
  const calls = [];
  const cli = t.mock.method(childProcess, 'spawnSync', (_, args) => {
    calls.push(args.join(' '));
    const data = calls.length === 1 ? { syntax: 'buckyos app publish <pikg>' } : info;
    return { status: 0, stdout: JSON.stringify({ ok: true, data }) };
  });
  syncBuiltinESMExports();
  t.after(() => {
    cli.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected Zone lookup'));
  const mismatches = [
    { name: 'other' }, { version: '0.9.0' }, { owner: 'did:bns:dev' }, { did: 'did:bns:secret-box.dev' },
    { app_doc_object_id: '' },
  ].map(fields => ({ app: { ...valid.app, ...fields } }));
  for (const patch of [{ valid: false }, { pikg_digest: '' }, ...mismatches]) {
    info = { ...valid, ...patch };
    calls.length = 0;
    await assert.rejects(publishProduction('new.pikg', app, []), /Invalid production package/);
    assert.equal(calls.length, 2);
    assert.match(calls[1], /pikg info new\.pikg/);
  }
});

test('publish failure T-001: sign-in refusals report that nothing was published', async (t) => {
  for (const reason of ['Invalid password', 'Invalid nonce', 'Login nonce already used']) {
    await t.test(reason, async (t) => {
      const calls = mockPublish(t, { error: { code: 'OPERATION_FAILED', message: `RPC call error: ${reason} secret-marker` } });
      await assert.rejects(publishProduction('new.pikg', app, zoneArgs), (error) => {
        assert.equal(error.message, 'Sign-in for publication failed; nothing was published. AUTH_FAILED');
        assert.ok(!error.message.includes('secret-marker'));
        return true;
      });
      assert.equal(submissions(calls), 1);
    });
  }
});

test('publish failure T-002: local and upload failures report not submitted', async (t) => {
  for (const code of ['PIKG_UPLOAD_FAILED', 'PIKG_NOT_FOUND', 'PIKG_READ_FAILED', 'INVALID_PIKG_SOURCE', 'PIKG_DIGEST_MISMATCH']) {
    await t.test(code, async (t) => {
      const calls = mockPublish(t, { error: { code, message: 'secret-marker' } });
      await assert.rejects(publishProduction('new.pikg', app, zoneArgs), (error) => {
        assert.equal(error.message, `Publication was not submitted; nothing was published. ${code}`);
        assert.ok(!error.message.includes('secret-marker'));
        return true;
      });
      assert.equal(submissions(calls), 1);
    });
  }
});

test('publish failure T-003: same-version content conflict is a definite refusal', async (t) => {
  const errors = [
    { name: 'server reason', error: { code: 'OPERATION_FAILED', message: 'RPC call error: Failed due to reason: same_version_different_content: secret-marker' } },
    { name: 'conflict code', error: { code: 'VERSION_CONFLICT', message: 'secret-marker' } },
  ];
  for (const item of errors) {
    await t.test(item.name, async (t) => {
      const calls = mockPublish(t, { error: item.error });
      await assert.rejects(publishProduction('new.pikg', app, zoneArgs), (error) => {
        assert.equal(error.message, conflict);
        assert.ok(!error.message.includes('secret-marker'));
        return true;
      });
      assert.equal(submissions(calls), 1);
    });
  }
});

test('publish failure T-004: unknown outcomes stay unconfirmed and never echo CLI text', async (t) => {
  const cases = [
    { name: 'timeout', publish: { error: { code: 'TIMEOUT', message: 'secret-marker' } }, expected: unconfirmed + ' TIMEOUT' },
    { name: 'unknown code', publish: { error: { code: 'secret-marker', message: 'secret-marker' } }, expected: unconfirmed },
    { name: 'operation failed', publish: { error: { code: 'OPERATION_FAILED', message: 'secret-marker' } }, expected: unconfirmed },
    { name: 'unreadable JSON', publish: { stdout: 'secret-marker', status: 0 }, expected: unconfirmed },
  ];
  for (const item of cases) {
    await t.test(item.name, async (t) => {
      const calls = mockPublish(t, item.publish);
      await assert.rejects(publishProduction('new.pikg', app, zoneArgs), (error) => {
        assert.equal(error.message, item.expected);
        assert.ok(!error.message.includes('secret-marker'));
        return true;
      });
      assert.equal(submissions(calls), 1);
    });
  }
});

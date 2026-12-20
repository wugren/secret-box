import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';
import { checkedAppCallback, selectAppInstance } from '../../extension/app-launch.ts';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
const { ZoneAccess } = await server.ssrLoadModule('/extension/zone.ts').finally(() => server.close());
const id = 'secret-box.wugren100.bns.did';
const binding = { appOrigin: 'https://node.example.test', zoneHost: 'node.example.test', userId: 'alice' };
const site = 'https://secret-box.node.example.test';
const app = { app_id: id, app_instance_id: id + '@owner', web_hosts: ['secret-box'] };
const callback = site + '/sso_callback?nonce=493&redirect_url=' + encodeURIComponent(site + '/');

test('S03 only the unique installed instance at the expected site is eligible', () => {
  const other = { ...app, app_id: 'other' };
  assert.equal(selectAppInstance({ apps: [other, app] }, id, 'secret-box'), id + '@owner');
  for (const apps of [null, [], [other], [app, app], [{ ...app, web_hosts: ['other'] }],
    [{ ...app, app_instance_id: 'other@alice' }], [{ ...app, app_instance_id: id + '@' }]]) {
    assert.throws(() => selectAppInstance({ apps }, id, 'secret-box'), /应用实例/);
  }
});

test('S03 S04 only the bound identity can delegate and node secrets stay out of errors and URLs', async t => {
  const identity = { kind: 'account', user_id: 'alice', did: 'did:bns:alice', zone_host: binding.zoneHost,
    user_type: 'admin', restricted: false };
  const encode = data => Buffer.from(JSON.stringify(data)).toString('base64url');
  const tokenFor = sub => encode({ alg: 'EdDSA' }) + '.' + encode({ sub, exp: Date.now() / 1000 + 600 }) + '.sensitive';
  const token = tokenFor('alice');
  const bobToken = tokenFor('bob');
  let source = { identity, session_token: token };
  let switchOnLaunch = false;
  const logs = [];
  for (const name of ['log', 'warn', 'error', 'debug', 'info']) t.mock.method(console, name, (...args) => logs.push(args));
  const calls = [];
  let leak = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url === binding.appOrigin + '/sso_refresh') {
      assert.equal(init.credentials, 'include');
      return Response.json(source);
    }
    assert.equal(url, binding.appOrigin + '/kapi/control-panel');
    assert.equal(init.credentials, 'omit');
    const { method, sys, params } = JSON.parse(init.body);
    assert.equal(sys[1], token);
    calls.push({ method, params });
    if (leak) return Response.json({ error: token, sys: [sys[0]] });
    if (switchOnLaunch && method === 'auth.prepare_app_launch') {
      source = { identity: { ...identity, user_id: 'bob', did: 'did:bns:bob' }, session_token: bobToken };
    }
    const result = method === 'apps.list' ? { apps: [app] } : { status: 'ready', callback_url: callback };
    return Response.json({ result, sys: [sys[0]] });
  });
  const zone = new ZoneAccess(binding.appOrigin);
  await assert.rejects(zone.prepareAppLaunch({ ...binding, userId: 'bob' }), /切换/);
  await assert.rejects(zone.prepareAppLaunch({ ...binding, zoneHost: 'another.test' }), /切换/);
  assert.equal(calls.length, 0);
  assert.equal(await zone.prepareAppLaunch(binding), callback);
  assert.deepEqual(calls, [{ method: 'apps.list', params: {} },
    { method: 'auth.prepare_app_launch', params: { app_instance_id: id + '@owner', redirect_url: site + '/' } }]);
  leak = true;
  await assert.rejects(zone.prepareAppLaunch(binding), error => !error.message.includes(token) && /授权/.test(error.message));
  leak = false;
  switchOnLaunch = true;
  await assert.rejects(zone.prepareAppLaunch(binding), /账号或节点已切换/);
  assert.equal(source.identity.user_id, 'bob');
  assert.ok(!JSON.stringify(logs).includes(bobToken));
  assert.ok(!JSON.stringify(logs).includes(token));
});

test('S04 reject substituted hosts, redirects, malformed tickets and extra callback data', () => {
  assert.equal(checkedAppCallback(callback, site), callback);
  for (const value of [null, '', 'invalid', callback.replace('https:', 'http:'), callback.replace(site, site + '.evil.test'),
    callback.replace(site, site + ':444'), callback.replace('https://', 'https://user@'), callback.replace('callback', 'other'),
    callback.replace('493', ''), callback.replace('493', '-1'), callback.replace('493', '18446744073709551616'),
    callback.replace('493', '123&nonce=9'), callback + '#unexpected', callback + '&token=sensitive',
    callback.replace(encodeURIComponent(site + '/'), encodeURIComponent('https://other.test/')), callback + 'other']) {
    assert.throws(() => checkedAppCallback(value, site), { message: '密匣登录回调无效，请重试' });
  }
});

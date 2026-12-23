import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
after(() => server.close());
const { ZoneAccess, ZoneAuthorizationError } = await server.ssrLoadModule('/extension/zone.ts');

const appOrigin = 'https://vault.example.test';
const identity = (userId, overrides = {}) => ({
  kind: 'account', user_id: userId, did: `did:bns:${userId}`, user_type: 'user', restricted: false,
  zone_host: 'vault.example.test', show_name: `User ${userId}`, ...overrides,
});
const sessionToken = (sub, expSeconds) =>
  `header.${Buffer.from(JSON.stringify({ sub, exp: expSeconds })).toString('base64url')}.signature`;
const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const sessionResponse = (userId, expSeconds, overrides = {}) =>
  jsonResponse({ identity: identity(userId, overrides), session_token: sessionToken(userId, expSeconds) });

function stubFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push({ url, method: init?.method, credentials: init?.credentials });
    return await handler(url, init, calls.length);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('U04 a valid session token is reused across steps and refreshed only when forced', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const fetchStub = stubFetch(() => sessionResponse('user-a', future));
  try {
    const access = new ZoneAccess(appOrigin);
    const first = await access.account();
    const second = await access.account();
    assert.equal(first.userId, 'user-a');
    assert.equal(second.userId, 'user-a');
    assert.equal(fetchStub.calls.length, 1);
    assert.equal(fetchStub.calls[0].url, appOrigin + '/sso_refresh');
    assert.equal(fetchStub.calls[0].method, 'POST');
    assert.equal(fetchStub.calls[0].credentials, 'include');

    const forced = await access.account({ refresh: true });
    assert.equal(forced.userId, 'user-a');
    assert.equal(fetchStub.calls.length, 2, 'forced checks refresh identity from the server');
    await access.account();
    assert.equal(fetchStub.calls.length, 2, 'the refreshed session is cached again');
  } finally {
    fetchStub.restore();
  }
});

test('U04 concurrent refreshes share one request and an identity switch only appears after refresh', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let identityUserId = 'user-a';
  const fetchStub = stubFetch(async (_url, _init, count) => {
    if (count === 1) await gate;
    return sessionResponse(identityUserId, future);
  });
  try {
    const access = new ZoneAccess(appOrigin);
    const pending = [access.account(), access.account()];
    release();
    assert.deepEqual((await Promise.all(pending)).map(({ userId }) => userId), ['user-a', 'user-a']);
    assert.equal(fetchStub.calls.length, 1);

    identityUserId = 'user-b';
    assert.equal((await access.account()).userId, 'user-a', 'cached session is kept until a refresh');
    assert.equal((await access.account({ refresh: true })).userId, 'user-b');
    assert.equal(fetchStub.calls.length, 2);
  } finally {
    fetchStub.restore();
  }
});

test('U04 sessions near expiry, missing tokens and rejected refreshes are re-acquired', async () => {
  const realNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  let calls = 0;
  const fetchStub = stubFetch((_url, _init, count) => {
    calls = count;
    if (count === 1) return sessionResponse('user-a', Math.floor(clock / 1000) + 60);
    return sessionResponse('user-a', Math.floor(clock / 1000) + 600);
  });
  try {
    const access = new ZoneAccess(appOrigin);
    await access.account();
    assert.equal(calls, 1);
    clock += 10_000;
    await access.account();
    assert.equal(calls, 1, 'well before expiry the token is reused');
    clock += 21_000;
    await access.account();
    assert.equal(calls, 2, 'within the refresh margin the session is refreshed');

    fetchStub.restore();
    const rejected = stubFetch(() => jsonResponse({ error: 'login required' }, 401));
    try {
      const fresh = new ZoneAccess(appOrigin);
      await assert.rejects(
        () => fresh.account(),
        (error) => error instanceof ZoneAuthorizationError && error.message === '请先打开网页 App 登录 BuckyOS，再连接保险箱',
      );
      assert.equal(rejected.calls.length, 1);
      await assert.rejects(() => fresh.account(), ZoneAuthorizationError);
      assert.equal(rejected.calls.length, 2, 'a rejected session is not cached');
    } finally {
      rejected.restore();
    }
  } finally {
    Date.now = realNow;
    fetchStub.restore();
  }
});

test('U04 invalid identities, mismatched tokens and server failures keep existing error rules', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const cases = [
    [jsonResponse({ identity: identity('user-a'), session_token: sessionToken('user-b', future) }), '当前网页未使用可访问保险箱的 BuckyOS 账号'],
    [sessionResponse('user-a', Math.floor(Date.now() / 1000) - 5), '当前网页未使用可访问保险箱的 BuckyOS 账号'],
    [jsonResponse({ identity: identity('user-a'), session_token: sessionToken('user-a', future) }, 403), '请先打开网页 App 登录 BuckyOS，再连接保险箱'],
    [jsonResponse({ error: 'unavailable' }, 500), 'BuckyOS 会话暂不可用，请重试'],
    [jsonResponse({ identity: identity('user-a', { kind: 'anonymous' }), session_token: sessionToken('user-a', future) }), '当前网页未使用可访问保险箱的 BuckyOS 账号'],
  ];
  for (const [response, message] of cases) {
    const fetchStub = stubFetch(() => response);
    try {
      const access = new ZoneAccess(appOrigin);
      await assert.rejects(() => access.account(), (error) => error.message === message);
    } finally {
      fetchStub.restore();
    }
  }
});

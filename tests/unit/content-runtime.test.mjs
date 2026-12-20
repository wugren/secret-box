import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';

const [{ output }] = await build({
  configFile: false, logLevel: 'silent',
  build: { write: false, lib: { entry: 'extension/content.ts', formats: ['iife'], name: 'SecretBoxContent' } },
});

function start(runtime) {
  const page = { addEventListener() {} };
  page.parent = page.top = page;
  runInNewContext(output[0].code, {
    window: page, document: page, location: new URL('https://example.test/app/region'), URL,
    chrome: { runtime },
  });
}

test('RT01 startup handles only invalidated extension calls and registers a working listener otherwise', () => {
  const calls = [];
  let listener;
  const runtime = {
    id: 'active',
    getURL(path) { calls.push(path); return 'chrome-extension://active/' + path; },
    onMessage: { addListener(handler) { listener = handler; } },
    async sendMessage(message) { calls.push(message.type); return { value: null }; },
  };
  start(runtime);
  assert.deepEqual(calls, ['', 'site-status']);
  assert.equal(typeof listener, 'function');
  const failure = new Error('Extension context invalidated. Other error');
  const unexpected = () => { throw failure; };
  assert.throws(() => start({ ...runtime, getURL: unexpected }), (error) => error === failure);
  const invalidated = () => { throw new Error('Extension context invalidated.'); };
  assert.doesNotThrow(() => start({ ...runtime, getURL: invalidated }));
  assert.doesNotThrow(() => start({ ...runtime, get id() { return invalidated(); } }));
  assert.doesNotThrow(() => start({ ...runtime, onMessage: { addListener: invalidated } }));
  assert.deepEqual(calls, ['', 'site-status', '']);

  const responses = [];
  const query = (id) => listener({ type: 'hint-hold', hintId: 'absent' }, { id }, (value) => responses.push(value));
  query('active');
  assert.deepEqual(responses, [false]);
  query('another-extension');
  runtime.id = undefined;
  query(undefined);
  Object.defineProperty(runtime, 'id', { get: invalidated });
  query('active');
  assert.deepEqual(responses, [false]);
});

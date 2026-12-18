import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createServer } from 'vite';

// Load the same TypeScript and raw vocabulary imports as the content script.
const server = await createServer({
  configFile: false, optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null },
});
const { shadowRootOf } = await server.ssrLoadModule('/extension/login-fields.ts').finally(() => server.close());

class Host {}
afterEach(() => {
  delete globalThis.HTMLElement;
  delete globalThis.chrome;
});

test('SC01 a context invalidated during either extension lookup has no accessible shadow root', () => {
  globalThis.HTMLElement = Host;
  const invalidated = () => { throw new Error('Extension context invalidated.'); };
  globalThis.chrome = { runtime: { get id() { return invalidated(); } } };
  assert.equal(shadowRootOf(new Host()), null);
  globalThis.chrome = { runtime: { id: 'active' }, dom: { openOrClosedShadowRoot: invalidated } };
  assert.equal(shadowRootOf(new Host()), null);
  const foreignError = runInNewContext("new Error('Extension context invalidated.')");
  chrome.dom.openOrClosedShadowRoot = () => { throw foreignError; };
  assert.equal(shadowRootOf(new Host()), null);
});

test('SC02 open and closed roots remain accessible and unrelated failures propagate', () => {
  globalThis.HTMLElement = Host;
  const open = {};
  const closed = {};
  const host = new Host();
  globalThis.chrome = { runtime: { id: 'active' }, dom: { openOrClosedShadowRoot: () => closed } };
  assert.equal(shadowRootOf({ shadowRoot: open }), open);
  assert.equal(shadowRootOf(host), closed);
  for (const failure of [new Error('Unexpected DOM error'), runInNewContext("new Error('Extension context invalidated. Other error')")]) {
    chrome.dom.openOrClosedShadowRoot = () => { throw failure; };
    assert.throws(() => shadowRootOf(host), (error) => error === failure);
  }
});

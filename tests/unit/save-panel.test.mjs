import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { build } from 'vite';
import { matchesPanelSender, savePanelUrl } from '../../extension/save-panel.ts';

const panel = { panelId: 'presentation', hintId: 'candidate', documentId: 'top', frameDocumentId: 'frame' };
const session = {
  'login-navigation:10': { source: { tabId: 10 }, signature: { formId: 'form' },
    savePanel: panel, progressDeadline: 1 },
  'login-navigation:11': { source: { tabId: 11 }, signature: { formId: 'form' },
    savePanel: panel, progressDeadline: Date.now() + 60_000 },
};
globalThis.chrome = {
  runtime: { getURL: (path) => 'chrome-extension://fixture/' + path },
  storage: { session: { get: async () => session, remove: async (key) => { delete session[key]; } } },
};

test('T04 binds the active panel to its extension, tab, presentation and document', () => {
  const url = savePanelUrl(panel.hintId, panel.panelId);
  const sender = { url, frameId: 2, tab: { id: 11 }, documentId: 'frame', documentLifecycle: 'active' };
  assert.equal(matchesPanelSender(sender, 11, panel), true);
  for (const patch of [
    { url: 'https://example.test/hint.html' }, { tab: { id: 10 } }, { frameId: 0 },
    { documentId: 'replaced' }, { documentId: undefined }, { documentLifecycle: 'cached' },
    { url: savePanelUrl('wrong-candidate', panel.panelId) },
    { url: savePanelUrl(panel.hintId, 'withdrawn') },
  ]) assert.equal(matchesPanelSender({ ...sender, ...patch }, 11, panel), false);
});

test('T04 an expired or revoked login cannot supply a panel owner', async () => {
  const [{ output }] = await build({
    configFile: false, logLevel: 'silent',
    build: { write: false, lib: { entry: 'extension/login-navigation.ts', formats: ['es'] } },
  });
  const api = await import('data:text/javascript;base64,' + Buffer.from(output[0].code).toString('base64'));
  assert.equal(await api.trackedLogin(10), undefined);
  const live = await api.trackedLogin(11);
  assert.equal(live.savePanel, panel);
  await api.forgetLogin(11, live);
  assert.equal(await api.trackedLogin(11), undefined);
});

test('T04 host commands carry only presentation identifiers and visibility flags', async () => {
  const protocol = await readFile('extension/protocol.ts', 'utf8');
  const commands = protocol.match(/export type SavePanelCommand\s*=([\s\S]*?);\s*\n/);
  assert.ok(commands);
  assert.deepEqual(commands[1].split('|').slice(1).map((member) => member.replace(/\s+/gu, '')), [
    "{type:'save-panel-show';hintId:string;panelId:string}",
    "{type:'save-panel-check';panelId:string;visible:boolean}",
    "{type:'save-panel-close';panelId:string}",
  ]);
});

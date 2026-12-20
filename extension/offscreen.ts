import type { AccountUseTimes, PanelLifecycle, Result, VaultRequest, VaultSessionReset, WritePermission } from './protocol';

let worker: Worker | undefined;
const panels = new Map<string, chrome.runtime.Port>();
const outstanding = new Map<number, { respond: (result: Result<unknown>) => void; timer: ReturnType<typeof setTimeout> }>();
let nextId = 0;

type WorkerMessage = { id: number; result: Result<unknown> } |
  { accountUseRequest: number; keys: string[] } |
  ({ permit: number } & Omit<WritePermission, 'channel'>) | VaultSessionReset;

function interrupt(current: Worker, error: string) {
  if (worker !== current) return;
  worker = undefined;
  current.terminate();
  for (const port of panels.values()) port.disconnect();
  panels.clear();
  for (const { respond, timer } of outstanding.values()) {
    clearTimeout(timer);
    respond({ error });
  }
  outstanding.clear();
}

function getWorker() {
  if (worker) return worker;
  const current = new Worker(new URL('./vault-worker.ts', import.meta.url), { type: 'module' });
  worker = current;
  const onError = () => interrupt(current, '密钥工作进程已中断，请重新操作');
  current.addEventListener('error', onError);
  current.addEventListener('messageerror', onError);
  current.addEventListener('message', (event: MessageEvent<WorkerMessage>) => {
    if (worker !== current) return;
    const message = event.data;
    if ('channel' in message) {
      void chrome.runtime.sendMessage(message).catch(() => undefined);
      return;
    }
    if ('accountUseRequest' in message) {
      const input = { channel: 'account-use-times', keys: message.keys } satisfies AccountUseTimes;
      void chrome.runtime.sendMessage(input).catch(() => undefined).then((result: Result<Record<string, unknown>> | undefined) => {
        if (worker === current) current.postMessage({ accountUseRequest: message.accountUseRequest, uses: result?.value ?? {} });
      });
      return;
    }
    if ('permit' in message) {
      const reply = (allowed: boolean) => {
        if (worker === current) current.postMessage({ permit: message.permit, allowed });
      };
      void chrome.runtime.sendMessage({
        channel: 'write-permission', binding: message.binding, target: message.target, epoch: message.epoch,
        submissionId: message.submissionId, browser: message.browser, automatic: message.automatic, saveOfferHintId: message.saveOfferHintId,
      } satisfies WritePermission).then(
        (result: Result<boolean> | undefined) => reply(result?.value === true),
        () => reply(false),
      );
      return;
    }
    const request = outstanding.get(message.id);
    if (request) {
      clearTimeout(request.timer);
      outstanding.delete(message.id);
      request.respond(message.result);
    }
  });
  return current;
}

chrome.runtime.onConnect.addListener((port) => {
  const sender = port.sender;
  if (port.name !== 'vault-panel' || sender?.id !== chrome.runtime.id || sender.frameId ||
      sender.url !== chrome.runtime.getURL('popup.html') || (sender.tab && !sender.documentId)) return;
  // Chrome omits documentId for action popups. Give only this port a fresh identity.
  const documentId = sender.documentId ?? `popup:${crypto.randomUUID()}`;
  const ready = { type: 'ready', panelToken: sender.documentId ? undefined : documentId };
  if (panels.has(documentId)) return;
  const current = getWorker();
  panels.set(documentId, port);
  current.postMessage({ panel: 'open', documentId } satisfies PanelLifecycle);
  port.onMessage.addListener((message) => {
    if (message === 'ping') port.postMessage(ready);
  });
  port.onDisconnect.addListener(() => {
    if (panels.get(documentId) !== port) return;
    panels.delete(documentId);
    current.postMessage({ panel: 'close', documentId } satisfies PanelLifecycle);
  });
  port.postMessage(ready);
});

chrome.runtime.onMessage.addListener((message: VaultRequest, sender, respond) => {
  if (message?.channel !== 'vault' || sender.id !== chrome.runtime.id || sender.tab ||
      (sender.url && sender.url !== chrome.runtime.getURL('background.js'))) return false;
  if (message.panelId && !panels.has(message.panelId)) message = { ...message, panelId: undefined };
  if (outstanding.size >= 32 && !['lock', 'state', 'policy-sync'].includes(message.command.type)) {
    respond({ error: '密匣操作繁忙，请稍后重试' });
    return false;
  }
  try {
    const current = getWorker();
    const id = ++nextId;
    const timer = setTimeout(() => interrupt(current, '密钥操作超时，已结束会话，请重新操作'), 85_000);
    outstanding.set(id, { respond, timer });
    current.postMessage({ id, request: message });
    return true;
  } catch {
    if (worker) interrupt(worker, '密钥工作进程未能启动，请重试');
    else respond({ error: '密钥工作进程未能启动，请重试' });
    return false;
  }
});

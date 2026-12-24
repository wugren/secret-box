type TraceEntry = { ms: number; code: string };
const duration = 180_000;
let trace: { tabId: number; startedAt: number; until: number; events: TraceEntry[] } | undefined;

export function stopLoginTrace(tabId?: number) {
  if (tabId === undefined || trace?.tabId === tabId) trace = undefined;
}

export function loginTraceUntil(tabId?: number) {
  return trace && trace.tabId === tabId && Date.now() < trace.until ? trace.until : undefined;
}

export function tracedLoginTab() {
  return trace && loginTraceUntil(trace.tabId) ? trace.tabId : undefined;
}

export function recordLoginTrace(tabId: number | undefined, code: string) {
  const current = trace;
  if (!current || !loginTraceUntil(tabId) || current.events.at(-1)?.code === code) return;
  if (current.events.length === 100) current.events.shift();
  current.events.push({ ms: Date.now() - current.startedAt, code });
}

export async function startLoginTrace(tab: chrome.tabs.Tab | undefined) {
  if (tab?.id === undefined || !/^https?:\/\//u.test(tab.url ?? '')) {
    throw new Error('请在 Chrome 主窗口选中 HTTP(S) 登录标签页，再启动诊断');
  }
  const startedAt = Date.now();
  const current = { tabId: tab.id, startedAt, until: startedAt + duration, events: [] };
  trace = current;
  setTimeout(() => { if (trace === current) stopLoginTrace(); }, duration);
  recordLoginTrace(tab.id, 'trace-started');
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'login-trace-enable', until: current.until });
  } catch {
    if (trace === current) recordLoginTrace(tab.id, 'trace-content-unavailable');
  }
  return { durationSeconds: duration / 1000 };
}

export function readLoginTrace() {
  if (!trace || !loginTraceUntil(trace.tabId)) return { active: false, events: [] };
  return { active: true, events: trace.events.map((entry) => ({ ...entry })) };
}

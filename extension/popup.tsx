import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { matchesQuery } from '../shared/vault/item-search';
import { ask as send } from './protocol';
import type { Duration, ExtensionRequest, ManualFillField, PasswordDetail, PopupItems, PopupState, Target, VaultSessionReset } from './protocol';
import { appOriginOf } from './origins';
import './styles.css';

const params = new URLSearchParams(location.search);
const hintId = params.get('unlock') ?? undefined;
const fillId = params.get('fill') ?? undefined;
const connectionDraftKey = 'buckyosConnectionDraft';
const offscreenUrl = chrome.runtime.getURL('offscreen.html');
const connectionCheckInterval = 10_000;
// Only a successful state response with binding: null confirms an unbound vault.
const emptyState: Omit<PopupState, 'binding'> & { binding?: PopupState['binding'] } = { expiresAt: 0 };

function Popup() {
  const [state, setState] = useState(emptyState);
  const [toolbarTarget, setToolbarTarget] = useState<PopupState['toolbarTarget']>();
  const [toolbarAccounts, setToolbarAccounts] = useState<PopupState['toolbarAccounts']>();
  const panel = useRef<{ panelToken?: string } | null>(hintId ? {} : null);
  const [originDraft, setOriginDraft] = useState(() => hintId ? null : localStorage.getItem(connectionDraftKey));
  const [settings, setSettings] = useState(false);
  const [password, setPassword] = useState('');
  const [duration, setDuration] = useState<Duration>(5);
  const [items, setItems] = useState<PopupItems>();
  const [query, setQuery] = useState('');
  const [detail, setDetail] = useState<PasswordDetail>();
  const [manualFill, setManualFill] = useState<{ target: Target; field: ManualFillField; itemId: string; source: string;
    recordVersion: string }>();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [notice, setNotice] = useState('');
  const viewRevision = useRef(0);
  const reloadRevision = useRef(0);
  const deadline = useRef(0);
  const unlocked = state.expiresAt > Date.now();
  const binding = state.binding;
  const origin = originDraft ?? binding?.appOrigin ?? '';

  function ask<T>(message: ExtensionRequest) {
    const request = panel.current?.panelToken ? { ...message, ...panel.current } : message;
    return send<T>(request);
  }

  function clearSensitive() {
    viewRevision.current += 1;
    reloadRevision.current += 1;
    deadline.current = 0;
    setBusy(false);
    setNotice('');
    setDetail(undefined);
    setManualFill(undefined);
    setVisible(false);
    setItems(undefined);
    setQuery('');
    setToolbarAccounts(undefined);
  }

  function lockView() {
    clearSensitive();
    setToolbarTarget(undefined);
    setPassword('');
    setState((current) => ({ binding: current.binding, expiresAt: 0 }));
  }

  function currentView(revision: number) {
    if (revision !== viewRevision.current || !deadline.current) return false;
    if (Date.now() < deadline.current) return true;
    lockView();
    return false;
  }

  function changeOrigin(value: string) {
    setOriginDraft(value);
    localStorage.setItem(connectionDraftKey, value);
  }

  async function reload(captureTarget = false) {
    if (!panel.current) return;
    const revision = ++reloadRevision.current;
    const next = await ask<PopupState>({ type: 'state', captureTarget });
    if (revision !== reloadRevision.current) return;
    const expiresAt = next.expiresAt > Date.now() ? next.expiresAt : 0;
    if (deadline.current !== expiresAt) clearSensitive();
    deadline.current = expiresAt;
    if (captureTarget) {
      setToolbarTarget((current) => current ?? next.toolbarTarget);
      setToolbarAccounts(expiresAt ? next.toolbarAccounts : undefined);
    }
    setState({ binding: next.binding, expiresAt, pendingSite: next.pendingSite });
  }

  useEffect(() => {
    document.body.classList.add(hintId ? 'unlock-window' : 'toolbar-popup');
    let port: chrome.runtime.Port | undefined;
    let timeout: number | undefined;
    function disconnected() {
      window.clearTimeout(timeout);
      panel.current = null;
      port?.disconnect();
      lockView();
      setState(emptyState);
      setError('面板连接已断开，请重新打开密匣');
    }
    async function start() {
      if (!hintId) {
        await ask({ type: 'prepare-panel' });
        const connection = chrome.runtime.connect({ name: 'vault-panel' });
        port = connection;
        panel.current = await new Promise<{ panelToken?: string }>((resolve, reject) => {
          function lost() {
            disconnected();
            reject(new Error('面板连接已断开，请重新打开密匣'));
          }
          // The service worker also receives this port, so losing offscreen alone
          // need not fire onDisconnect. Only offscreen answers a ping.
          function ping() {
            window.clearTimeout(timeout);
            try {
              connection.postMessage('ping');
              timeout = window.setTimeout(lost, 5000);
            } catch {
              lost();
            }
          }
          timeout = window.setTimeout(lost, 5000);
          connection.onDisconnect.addListener(ping);
          connection.onMessage.addListener((message) => {
            if (message?.type !== 'ready') return;
            window.clearTimeout(timeout);
            timeout = window.setTimeout(ping, 3000);
            resolve({ panelToken: message.panelToken });
          });
        });
      }
      await reload(!hintId);
    }
    void start().catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : '无法读取密匣状态');
    });
    return () => {
      window.clearTimeout(timeout);
      port?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!binding || !unlocked || hintId || settings) return;
    let canceled = false;
    let reading = false;
    function refreshItems() {
      const revision = viewRevision.current;
      if (reading || !currentView(revision)) return;
      reading = true;
      void ask<PopupItems>({ type: 'items' }).then((next) => {
        if (canceled || !currentView(revision)) return;
        setConnectionError('');
        if (next.locked) lockView();
        else setItems(next);
      }).catch((reason: unknown) => {
        if (canceled || !currentView(revision)) return;
        lockView();
        setConnectionError(reason instanceof Error ? reason.message : '无法读取密码列表');
      }).finally(() => { reading = false; });
    }
    refreshItems();
    window.addEventListener('focus', refreshItems);
    return () => {
      canceled = true;
      window.removeEventListener('focus', refreshItems);
    };
  }, [unlocked, state.expiresAt, binding?.bindingId, binding?.appOrigin, binding?.userId, settings]);

  useLayoutEffect(() => {
    if (!state.expiresAt || hintId || !currentView(viewRevision.current)) return;
    // A suspended popup can receive input before the timeout callback runs.
    const events = ['pageshow', 'focus', 'resume', 'visibilitychange', 'pointerdown', 'keydown', 'click', 'copy'];
    function check(event?: Event) {
      if (!deadline.current || Date.now() < deadline.current) return;
      if (event?.cancelable) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      flushSync(lockView);
    }
    let timer: number;
    function schedule() {
      const remaining = deadline.current - Date.now();
      if (remaining > 0) timer = window.setTimeout(schedule, remaining);
      else check();
    }
    timer = window.setTimeout(schedule, Math.max(0, state.expiresAt - Date.now()));
    for (const event of events) window.addEventListener(event, check, true);
    return () => {
      window.clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, check, true);
    };
  }, [state.expiresAt]);

  useEffect(() => {
    if (hintId) return;
    let canceled = false;
    let checking = false;
    function clearConnection(message: string) {
      lockView();
      setConnectionError(message);
    }
    function sessionReset(message: VaultSessionReset, sender: chrome.runtime.MessageSender) {
      if (message?.channel !== 'vault-session-reset' || sender.id !== chrome.runtime.id ||
          sender.url !== offscreenUrl || sender.tab || (binding && message.bindingId !== binding.bindingId)) return;
      if (message.connectionInvalid) clearConnection('BuckyOS 登录已失效或账号已切换，请重新登录或连接。');
      else if (deadline.current || !binding) lockView();
      else {
        // A delayed worker timeout may arrive after the local timer and during a fresh unlock.
        reloadRevision.current += 1;
        setState((current) => ({ ...current, pendingSite: undefined }));
      }
      if (!binding) void reload().catch(() => setError('无法读取密匣状态，请重新打开密匣'));
    }
    function checkConnection() {
      const revision = viewRevision.current;
      if (checking || !currentView(revision)) return;
      checking = true;
      void ask<{ expiresAt: number }>({ type: 'check-connection' }).then((next) => {
        if (canceled || !currentView(revision)) return;
        setConnectionError('');
        if (next.expiresAt !== deadline.current) lockView();
      }).catch((reason: unknown) => {
        if (canceled || !currentView(revision)) return;
        clearConnection(reason instanceof Error ? reason.message : '无法验证 BuckyOS 登录状态');
      }).finally(() => { checking = false; });
    }
    const timer = unlocked ? window.setInterval(checkConnection, connectionCheckInterval) : undefined;
    chrome.runtime.onMessage.addListener(sessionReset);
    return () => {
      canceled = true;
      window.clearInterval(timer);
      chrome.runtime.onMessage.removeListener(sessionReset);
    };
  }, [binding?.bindingId, binding?.appOrigin, binding?.userId, state.expiresAt, unlocked]);

  useEffect(() => {
    function sync(changes: Record<string, chrome.storage.StorageChange>, area: string) {
      if (!panel.current || area !== 'local' || (!changes.binding && !changes.revision)) return;
      setToolbarTarget(undefined);
      if (changes.binding) {
        lockView();
        setConnectionError('');
        setState(emptyState);
        setSettings(false);
        setError('');
      }
      void reload().catch(() => setError('无法读取密匣状态，请重新打开密匣'));
    }
    chrome.storage.onChanged.addListener(sync);
    return () => chrome.storage.onChanged.removeListener(sync);
  }, []);

  async function run(action: () => Promise<unknown>) {
    const revision = viewRevision.current;
    if (busy || (unlocked && !hintId && !currentView(revision))) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (reason) {
      if (revision === viewRevision.current) setError(reason instanceof Error ? reason.message : '操作失败，请重试');
    } finally {
      if (revision === viewRevision.current) setBusy(false);
    }
  }

  function lock() {
    lockView();
    setSettings(false);
    setBusy(true);
    const revision = viewRevision.current;
    void ask({ type: 'lock' }).catch((reason: unknown) => {
      if (revision === viewRevision.current) setError(reason instanceof Error ? reason.message : '锁定失败，请重新打开密匣');
    }).finally(() => {
      if (revision === viewRevision.current) setBusy(false);
    });
  }

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = password;
    const revision = viewRevision.current;
    setPassword('');
    void run(async () => {
      await ask({ type: 'unlock', password: key, duration, hintId, fillId });
      if (hintId) window.close();
      else if (revision === viewRevision.current) await reload(true);
    });
  }

  async function openApp(url: string) {
    await chrome.tabs.create({ url: appOriginOf(url) });
  }

  function bind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void run(async () => {
      const appOrigin = appOriginOf(origin);
      await ask({ type: 'bind', appOrigin });
      lockView();
      await reload();
      setSettings(false);
    });
  }

  async function openDetail(id: string, action: 'open' | 'show' | 'account' | 'password' = 'open') {
    const revision = viewRevision.current;
    if (!currentView(revision)) return;
    if (action === 'open') {
      setVisible(false);
      setManualFill(undefined);
    }
    try {
      const next = await ask<PasswordDetail>({ type: 'detail', itemId: id });
      if (!currentView(revision)) return;
      setDetail(next);
      if (action === 'show') setVisible(true);
      if (action === 'account' || action === 'password') {
        await navigator.clipboard.writeText(action === 'account' ? next.summary.account : next.secret.password);
        if (currentView(revision)) setNotice(action === 'account' ? '已复制账号' : '已复制密码');
      }
    } catch (reason) {
      if (currentView(revision)) {
        setDetail(undefined);
        setVisible(false);
        setManualFill(undefined);
      }
      throw reason;
    }
  }

  const filtered = unlocked && items && !items.locked ? items.items.filter((item) => matchesQuery(item, query)) : [];
  const sourceOrigin = (() => {
    try {
      const url = new URL(detail?.secret.url ?? '');
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
    } catch {
      return undefined;
    }
  })();
  const canFill = !!sourceOrigin && sourceOrigin === toolbarTarget?.origin;
  const filteredById = new Map(filtered.map((item) => [item.id, item]));
  const recommended = (toolbarAccounts ?? []).flatMap((id) => {
    const item = filteredById.get(id);
    if (!item) return [];
    filteredById.delete(id);
    return [item];
  });
  const otherPasswords = [...filteredById.values()];

  function passwordRows(records: typeof filtered, heading?: string) {
    if (!records.length) return null;
    return <section aria-label={heading}>
      {heading && <h3>{heading}</h3>}
      <div className="rows password-list">
        {records.map((item) => <button className="row" key={item.id} disabled={busy} onClick={() => void run(() => openDetail(item.id))}>
          <span className="avatar" aria-hidden="true">{item.name.slice(0, 1).toUpperCase()}</span>
          <span className="row-label"><strong>{item.name}</strong>
            {item.account !== undefined && <small>{item.account || '未填写账号'}</small>}
          </span>
          <span aria-hidden="true">›</span>
        </button>)}
      </div>
    </section>;
  }

  async function fillField(operation: NonNullable<typeof manualFill>) {
    const revision = viewRevision.current;
    if (!currentView(revision)) return;
    const { target, field, itemId, source, recordVersion } = operation;
    await ask({ type: 'toolbar-fill', itemId, target, manual: { field, sourceOrigin: source, formId: target.formId, recordVersion } });
    if (currentView(revision)) window.close();
  }

  async function chooseFillField(field: ManualFillField) {
    if (!toolbarTarget || !detail || !sourceOrigin) return;
    const revision = viewRevision.current;
    const target = await ask<Target>({ type: 'toolbar-field', target: toolbarTarget, field });
    if (!currentView(revision)) return;
    const operation = { target, field, itemId: detail.summary.id, source: sourceOrigin, recordVersion: detail.recordVersion };
    if (sourceOrigin === target.origin) await fillField(operation);
    else setManualFill(operation);
  }

  return <main className="popup">
    <header className="popup-header">
      <img className="brand-mark" src="./icons/128.png" alt="" />
      <div className="identity"><h1>密匣</h1>
        {binding && <p title={`${binding.label} · ${binding.zoneHost}`}>{binding.label} · {binding.zoneHost}</p>}
      </div>
      {binding && <span className={`status ${unlocked ? 'unlocked' : ''}`}>{unlocked ? '已解锁' : '已锁定'}</span>}
    </header>
    {error && <p role="alert" className="notice error">{error}</p>}
    {connectionError && connectionError !== error && <p role="alert" className="notice error">{connectionError}</p>}
    {notice && <p role="status" className="notice success">{notice}</p>}
    {binding === undefined ? !error && <p role="status" className="muted">正在读取密匣状态…</p> : <>
      {!hintId && (!binding || settings) && <form className="panel" onSubmit={bind}>
        <h2>{binding ? '连接保险箱' : '连接 BuckyOS 密匣'}</h2>
        <p className="muted">BuckyOS 节点示例：<code>https://xxx.web3.buckyos.ai</code></p>
        <p className="muted">请输入已安装密匣的 HTTPS 首页，打开网页并登录后连接。</p>
        <label className="field">网页 App 地址
          <input type="url" value={origin} onChange={(event) => changeOrigin(event.target.value)}
            placeholder="https://xxx.web3.buckyos.ai" required autoComplete="url" />
        </label>
        <div className="actions">
          <button className="button" type="button" disabled={!origin || busy} onClick={() => void run(() => openApp(origin))}>打开网页登录</button>
          <button className="button primary" disabled={busy || !origin}>连接保险箱</button>
        </div>
      </form>}
      {binding && (hintId || !unlocked) && !settings && <form className="unlock-form panel" onSubmit={unlock}>
        <h2>解锁保险箱</h2>
        <label className="field">保险箱主密码
          <input type="password" autoFocus autoComplete="off" value={password} required
            onChange={(event) => setPassword(event.target.value)} />
        </label>
        <label className="field">解锁时长
          <select value={duration} onChange={(event) => setDuration(Number(event.target.value) as Duration)}>
            <option value={5}>5 分钟</option><option value={15}>15 分钟</option>
            <option value={30}>30 分钟</option><option value={60}>1 小时</option>
          </select>
        </label>
        <button className="button primary full" disabled={busy || !password}>解锁</button>
      </form>}
      {hintId && !binding && <p className="notice error">请先从工具栏连接密匣。</p>}
      {!hintId && binding && <>
        {state.pendingSite && !settings &&
          <button className="button full" disabled={busy} onClick={() => void run(async () => {
            await ask({ type: 'open-pending' });
            window.close();
          })}>查看待保存的登录信息</button>}
        {!settings && unlocked && (detail ? <section className="panel detail">
          <button className="link" onClick={() => { setDetail(undefined); setVisible(false); setManualFill(undefined); }}>← 返回密码列表</button>
          <h2>{detail.summary.name}</h2>
          <label className="field">账号
            <span className="value-line"><span>{detail.summary.account || '未填写'}</span>
              {!!detail.summary.account && <button className="button small" disabled={busy}
                onClick={() => void run(() => openDetail(detail.summary.id, 'account'))}>复制</button>}
            </span>
          </label>
          <label className="field">密码
            <span className="value-line"><span className="secret">{visible ? detail.secret.password : '••••••••••••'}</span>
              <button className="button small" disabled={busy} onClick={() => {
                if (visible) setVisible(false);
                else void run(() => openDetail(detail.summary.id, 'show'));
              }}>{visible ? '隐藏' : '显示'}</button>
              <button className="button small" disabled={busy}
                onClick={() => void run(() => openDetail(detail.summary.id, 'password'))}>复制</button>
            </span>
          </label>
          {detail.secret.url && <p className="muted detail-url">{detail.secret.url}</p>}
          <button className="button primary full" disabled={busy || !canFill} onClick={() => void run(async () => {
            if (!toolbarTarget) return;
            const revision = viewRevision.current;
            await ask({ type: 'toolbar-fill', itemId: detail.summary.id, target: toolbarTarget });
            if (currentView(revision)) window.close();
          })}>填充到当前站点</button>
          {toolbarTarget && sourceOrigin && (manualFill?.itemId === detail.summary.id ? <section className="notice" role="group" aria-label="跨站填充确认">
            <p>将 {manualFill.source} 的{manualFill.field === 'account' ? '账号' : '密码'}填入 {manualFill.target.origin}？</p>
            <button className="button" disabled={busy} onClick={() => void run(() => fillField(manualFill))}>确认填充</button>
            <button className="button" disabled={busy} onClick={() => setManualFill(undefined)}>取消</button>
          </section> : <div className="actions">
            <button className="button" disabled={busy || !detail.summary.account}
              onClick={() => void run(() => chooseFillField('account'))}>填入选中的账号字段</button>
            <button className="button" disabled={busy}
              onClick={() => void run(() => chooseFillField('password'))}>填入选中的密码字段</button>
          </div>)}
        </section> : <section className="panel">
          <h2>密码</h2>
          <input className="search" type="search" aria-label="搜索密码" placeholder="搜索名称、账号或标签" value={query}
            onChange={(event) => setQuery(event.target.value)} />
          {!items ? <p className="muted" role="status">正在读取密码列表…</p> : filtered.length ? <>
            {passwordRows(recommended, '当前站点的建议账号')}
            {passwordRows(otherPasswords, recommended.length ? '其他密码' : undefined)}
          </> : <p className="muted">{query.trim() ? '没有匹配的密码。' : '没有可显示的密码。'}</p>}
        </section>)}
        {settings && <section className="panel" aria-label="保险箱绑定">
          <button className="link danger" disabled={busy} onClick={() => void run(async () => {
            await ask({ type: 'unbind' });
            lockView();
            setSettings(false);
            await reload();
          })}>解除绑定</button>
        </section>}
      </>}
    </>}
    {binding && <footer className="actions footer">
      <button className="button" disabled={busy} onClick={() => void run(() =>
        ask({ type: 'open-app', bindingId: binding.bindingId ?? '' }))}>打开网页 App ↗</button>
      {!hintId && <button className="button" disabled={busy} onClick={() => {
        setPassword('');
        setDetail(undefined);
        setVisible(false);
        setSettings((current) => !current);
      }}>{settings ? '返回' : '设置'}</button>}
      {unlocked && !hintId && <button className="button" onClick={lock}>锁定</button>}
    </footer>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Popup />);

import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { matchesQuery } from '../shared/vault/item-search';
import { ask } from './protocol';
import type { Duration, ManualFillField, PasswordDetail, PopupItems, PopupState, Target, VaultSessionReset } from './protocol';
import { appOriginOf } from './origins';
import './styles.css';

const params = new URLSearchParams(location.search);
const hintId = params.get('unlock') ?? undefined;
const fillId = params.get('fill') ?? undefined;
const connectionDraftKey = 'buckyosConnectionDraft';
const offscreenUrl = chrome.runtime.getURL('offscreen.html');
const connectionCheckInterval = 10_000;
const emptyState: PopupState = { binding: null, expiresAt: 0 };

function Popup() {
  const [state, setState] = useState(emptyState);
  const [toolbarTarget, setToolbarTarget] = useState<PopupState['toolbarTarget']>();
  const [toolbarAccounts, setToolbarAccounts] = useState<PopupState['toolbarAccounts']>();
  const [loading, setLoading] = useState(true);
  const [originDraft, setOriginDraft] = useState(() => hintId ? null : localStorage.getItem(connectionDraftKey));
  const [settings, setSettings] = useState(false);
  const [password, setPassword] = useState('');
  const [duration, setDuration] = useState<Duration>(5);
  const [items, setItems] = useState<PopupItems>();
  const [query, setQuery] = useState('');
  const [detail, setDetail] = useState<PasswordDetail>();
  const [manualFill, setManualFill] = useState<{ target: Target; field: ManualFillField; itemId: string; source: string;
    recordVersion: string }>();
  const [unlockFor, setUnlockFor] = useState<{ itemId?: string } | null>(null);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [connectionError, setConnectionError] = useState('');
  const [notice, setNotice] = useState('');
  const viewRevision = useRef(0);
  const reloadRevision = useRef(0);
  const unlocked = state.expiresAt > Date.now();
  const binding = state.binding;
  const origin = originDraft ?? binding?.appOrigin ?? '';

  function clearSensitive() {
    viewRevision.current += 1;
    setDetail(undefined);
    setManualFill(undefined);
    setVisible(false);
    setItems((current) => current?.locked ? current : undefined);
  }

  function clearBindingView() {
    clearSensitive();
    setItems(undefined);
    setQuery('');
    setUnlockFor(null);
    setPassword('');
  }

  function changeOrigin(value: string) {
    setOriginDraft(value);
    localStorage.setItem(connectionDraftKey, value);
  }

  async function reload(captureTarget = false) {
    const revision = ++reloadRevision.current;
    const next = await ask<PopupState>({ type: 'state', captureTarget });
    if (revision !== reloadRevision.current) return;
    if (captureTarget) {
      setToolbarTarget(next.toolbarTarget);
      setToolbarAccounts(next.toolbarAccounts);
    }
    setState(next);
  }

  useEffect(() => {
    document.body.classList.add(hintId ? 'unlock-window' : 'toolbar-popup');
    void reload(!hintId).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : '无法读取密匣状态');
    }).finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!binding || hintId || settings) return;
    let canceled = false;
    let reading = false;
    function refreshItems() {
      if (reading) return;
      reading = true;
      const revision = viewRevision.current;
      void ask<PopupItems>({ type: 'items' }).then((next) => {
        if (canceled || revision !== viewRevision.current) return;
        setConnectionError('');
        if (next.locked && unlocked) {
          clearSensitive();
          setState((current) => ({ ...current, expiresAt: 0 }));
        }
        setItems(next);
        if (!next.locked && !unlocked) void reload().catch(() => undefined);
      }).catch((reason: unknown) => {
        if (canceled || revision !== viewRevision.current) return;
        clearSensitive();
        setItems(undefined);
        setConnectionError(reason instanceof Error ? reason.message : '无法读取密码列表');
        void reload().catch(() => undefined);
      }).finally(() => { reading = false; });
    }
    refreshItems();
    window.addEventListener('focus', refreshItems);
    const timer = unlocked ? undefined : window.setInterval(refreshItems, connectionCheckInterval);
    return () => {
      canceled = true;
      window.removeEventListener('focus', refreshItems);
      window.clearInterval(timer);
    };
  }, [unlocked, state.expiresAt, binding?.bindingId, binding?.appOrigin, binding?.userId, settings]);

  useEffect(() => {
    if (!unlocked) return;
    const timer = setTimeout(() => {
      clearSensitive();
      setState((current) => ({ ...current, expiresAt: 0 }));
      void reload().catch(() => undefined);
    }, Math.max(0, state.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [unlocked, state.expiresAt]);

  useEffect(() => {
    if (!binding || hintId) return;
    let canceled = false;
    let checking = false;
    function clearConnection(message: string) {
      reloadRevision.current += 1;
      clearBindingView();
      setState((current) => ({ ...current, expiresAt: 0 }));
      setConnectionError(message);
    }
    function sessionReset(message: VaultSessionReset, sender: chrome.runtime.MessageSender) {
      if (message?.channel !== 'vault-session-reset' || sender.id !== chrome.runtime.id ||
          sender.url !== offscreenUrl || sender.tab || message.bindingId !== binding?.bindingId) return;
      if (message.connectionInvalid) clearConnection('BuckyOS 登录已失效或账号已切换，请重新登录或连接。');
      else {
        clearSensitive();
        setState((current) => ({ ...current, expiresAt: 0 }));
        void reload().catch(() => undefined);
      }
    }
    function checkConnection() {
      if (checking) return;
      checking = true;
      const revision = viewRevision.current;
      void ask<{ expiresAt: number }>({ type: 'check-connection' }).then((next) => {
        if (canceled || viewRevision.current !== revision) return;
        setConnectionError('');
        if (next.expiresAt !== state.expiresAt) {
          clearSensitive();
          setState((current) => ({ ...current, expiresAt: next.expiresAt }));
        }
      }).catch((reason: unknown) => {
        if (canceled || viewRevision.current !== revision) return;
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
      if (area !== 'local' || (!changes.binding && !changes.revision)) return;
      setToolbarTarget(undefined);
      if (changes.binding) {
        clearBindingView();
        setConnectionError('');
        setState((current) => ({ ...current, binding: null, expiresAt: 0 }));
      }
      void reload().catch(() => undefined);
    }
    chrome.storage.onChanged.addListener(sync);
    return () => chrome.storage.onChanged.removeListener(sync);
  }, []);

  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = password;
    const selected = unlockFor?.itemId;
    const revision = viewRevision.current;
    setPassword('');
    void run(async () => {
      const next = await ask<{ expiresAt: number }>({ type: 'unlock', password: key, duration, hintId, fillId });
      if (hintId) window.close();
      else if (revision === viewRevision.current) {
        setState((current) => ({ ...current, expiresAt: next.expiresAt }));
        setUnlockFor(null);
        if (selected) await openDetail(selected, next.expiresAt);
      }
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
      clearBindingView();
      await reload();
      setSettings(false);
    });
  }

  async function openDetail(id: string, expiresAt = state.expiresAt) {
    if (expiresAt <= Date.now()) {
      setUnlockFor({ itemId: id });
      return;
    }
    setVisible(false);
    setManualFill(undefined);
    const next = await currentDetail(id, expiresAt);
    if (next) setDetail(next);
  }

  async function currentDetail(id: string, expiresAt: number) {
    if (expiresAt <= Date.now()) throw new Error('保险箱已锁定，请重新解锁');
    const revision = viewRevision.current;
    try {
      const next = await ask<PasswordDetail>({ type: 'detail', itemId: id });
      if (revision === viewRevision.current && expiresAt > Date.now()) return next;
    } catch (reason) {
      if (revision === viewRevision.current) clearSensitive();
      throw reason;
    }
  }

  async function copyDetail(id: string, field: 'account' | 'password') {
    const current = await currentDetail(id, state.expiresAt);
    if (!current) return;
    setDetail(current);
    await navigator.clipboard.writeText(field === 'account' ? current.summary.account : current.secret.password);
    setNotice(field === 'account' ? '已复制账号' : '已复制密码');
  }

  const search = query.trim().toLowerCase();
  const displayedItems = items?.locked === !unlocked ? items : undefined;
  const filtered: { id: string; name: string; account?: string }[] = displayedItems?.locked
    ? displayedItems.items.filter((item) =>
      [item.name, item.account, item.tag].some((field) => field?.toLowerCase().includes(search)),
    )
    : displayedItems?.items.filter((item) => matchesQuery(item, query)) ?? [];
  const sourceOrigin = (() => {
    try {
      const url = new URL(detail?.secret.url ?? '');
      if (url.protocol === 'https:') return url.origin;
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
    const { target, field, itemId, source, recordVersion } = operation;
    await ask({ type: 'toolbar-fill', itemId, target, manual: { field, sourceOrigin: source, formId: target.formId, recordVersion } });
    window.close();
  }

  async function chooseFillField(field: ManualFillField) {
    if (!toolbarTarget || !detail || !sourceOrigin) return;
    const target = await ask<Target>({ type: 'toolbar-field', target: toolbarTarget, field });
    const operation = { target, field, itemId: detail.summary.id, source: sourceOrigin, recordVersion: detail.recordVersion };
    if (sourceOrigin === target.origin) await fillField(operation);
    else setManualFill(operation);
  }

  return <main className="popup">
    <header className="popup-header">
      <span className="brand-mark" aria-hidden="true">密</span>
      <div className="identity"><h1>密匣</h1>
        {binding && <p title={`${binding.label} · ${binding.zoneHost}`}>{binding.label} · {binding.zoneHost}</p>}
      </div>
      {binding && <span className={`status ${unlocked ? 'unlocked' : ''}`}>{unlocked ? '已解锁' : '已锁定'}</span>}
    </header>
    {error && <p role="alert" className="notice error">{error}</p>}
    {connectionError && connectionError !== error && <p role="alert" className="notice error">{connectionError}</p>}
    {notice && <p role="status" className="notice success">{notice}</p>}
    {loading ? <p role="status" className="muted">正在读取密匣状态…</p> : <>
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
      {binding && (hintId || unlockFor) && !settings && <form className="unlock-form panel" onSubmit={unlock}>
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
        {!hintId && <button className="link" type="button" disabled={busy} onClick={() => {
          setUnlockFor(null);
          setPassword('');
        }}>← 返回密码列表</button>}
      </form>}
      {hintId && !binding && <p className="notice error">请先从工具栏连接密匣。</p>}
      {!hintId && binding && <>
        {state.pendingSite && !settings &&
          <button className="button full" disabled={busy} onClick={() => void run(async () => {
            await ask({ type: 'open-pending' });
            window.close();
          })}>查看待保存的登录信息</button>}
        {!settings && !unlockFor && (unlocked && detail ? <section className="panel detail">
          <button className="link" onClick={() => { setDetail(undefined); setVisible(false); setManualFill(undefined); }}>← 返回密码列表</button>
          <h2>{detail.summary.name}</h2>
          <label className="field">账号
            <span className="value-line"><span>{detail.summary.account || '未填写'}</span>
              {!!detail.summary.account && <button className="button small" disabled={busy}
                onClick={() => void run(() => copyDetail(detail.summary.id, 'account'))}>复制</button>}
            </span>
          </label>
          <label className="field">密码
            <span className="value-line"><span className="secret">{visible ? detail.secret.password : '••••••••••••'}</span>
              <button className="button small" disabled={busy} onClick={() => {
                if (visible) setVisible(false);
                else void run(async () => {
                  const current = await currentDetail(detail.summary.id, state.expiresAt);
                  if (!current) return;
                  setDetail(current);
                  setVisible(true);
                });
              }}>{visible ? '隐藏' : '显示'}</button>
              <button className="button small" disabled={busy}
                onClick={() => void run(() => copyDetail(detail.summary.id, 'password'))}>复制</button>
            </span>
          </label>
          {detail.secret.url && <p className="muted detail-url">{detail.secret.url}</p>}
          <button className="button primary full" disabled={busy || !canFill} onClick={() => void run(async () => {
            if (!toolbarTarget) return;
            await ask({ type: 'toolbar-fill', itemId: detail.summary.id, target: toolbarTarget });
            window.close();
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
          {filtered.length ? <>
            {passwordRows(recommended, '当前站点的建议账号')}
            {passwordRows(otherPasswords, recommended.length ? '其他密码' : undefined)}
          </> : <p className="muted">{query.trim() ? '没有匹配的密码。' : '没有可显示的密码。'}</p>}
        </section>)}
        {settings && <section className="panel" aria-label="保险箱绑定">
          <button className="link danger" disabled={busy} onClick={() => void run(async () => {
            await ask({ type: 'unbind' });
            clearBindingView();
            setSettings(false);
            await reload();
          })}>解除绑定</button>
        </section>}
      </>}
    </>}
    {binding && <footer className="actions footer">
      <button className="button" disabled={busy} onClick={() => void run(() => openApp(binding.appOrigin))}>打开网页 App ↗</button>
      {!hintId && <button className="button" disabled={busy} onClick={() => {
        setUnlockFor(null);
        setPassword('');
        setDetail(undefined);
        setVisible(false);
        setSettings((current) => !current);
      }}>{settings ? '返回' : '设置'}</button>}
      {!unlocked && !hintId && !settings && !unlockFor &&
        <button className="button" disabled={busy} onClick={() => setUnlockFor({})}>解锁</button>}
      {unlocked && !hintId && <button className="button" disabled={busy} onClick={() => void run(async () => {
        await ask({ type: 'lock' });
        clearSensitive();
        setState((current) => ({ ...current, expiresAt: 0 }));
        await reload();
      })}>锁定</button>}
    </footer>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Popup />);

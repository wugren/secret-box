import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { accountSuggestionText, ask } from './protocol';
import type { HintQuery, HintState, HintView, SaveMode, SavePromptDismissal, SaveResult } from './protocol';
import './styles.css';

const hintId = location.hash.slice(1);
const standalone = window.parent === window && location.search === '?surface=save';
const panel = window.parent !== window && new URLSearchParams(location.search).get('surface') === 'panel';

function closePresentation() {
  if (window.parent === window) window.close();
  else window.parent.postMessage({ type: panel ? 'secret-box-panel-close' : 'secret-box-dismissed' }, '*');
}

function initialUpdate(view: HintView) {
  if (view.kind !== 'save') return '';
  return view.preferredUpdateId ?? (view.account && view.updates.length === 1 ? view.updates[0].id : '');
}

export function Hint() {
  const [view, setView] = useState<HintView & { tracePresentation?: boolean }>();
  const [result, setResult] = useState<SaveResult>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState('');
  const [previewId, setPreviewId] = useState<string>();
  const [accountEdit, setAccountEdit] = useState<string>();
  const [passwordEdit, setPasswordEdit] = useState<string>();
  const [query, setQuery] = useState<{ prefix: string; revision: number }>();
  const [presentationExpiresAt, setPresentationExpiresAt] = useState<number>();
  const root = useRef<HTMLElement>(null);
  const refreshing = useRef<Promise<void> | null>(null);
  const refreshFailed = useRef(false);
  const lastRefreshMessage = useRef(0);
  const reportedPresentation = useRef(false);
  const promptConnection = useRef<chrome.runtime.Port>(null);

  function refresh() {
    refreshing.current ??= ask<HintView & { tracePresentation?: boolean }>({ type: 'hint-view', hintId }).then((next) => {
      refreshFailed.current = false;
      if (standalone || panel) {
        if (next.kind !== 'save' || !next.presentationExpiresAt || next.presentationExpiresAt <= Date.now()) {
          closePresentation();
          return;
        }
        setPresentationExpiresAt(next.presentationExpiresAt);
      }
      setView(next);
      setSelection(initialUpdate(next));
      setResult(next.kind === 'save' ? next.result : undefined);
      setError('');
      if (next.kind === 'save' && next.action === 'none') void dismiss();
    }, (reason: unknown) => {
      refreshFailed.current = true;
      const message = reason instanceof Error ? reason.message : '提示已失效';
      if (panel || (standalone && !presentationExpiresAt)) {
        closePresentation();
        return;
      }
      if (window.parent === window && /(?:提示|待保存登录)已失效|待保存登录页面已变化/u.test(message)) {
        if (standalone) window.close();
        else location.replace(chrome.runtime.getURL('popup.html'));
        return;
      }
      setError(message);
      window.parent.postMessage({ type: 'secret-box-unavailable' }, '*');
    }).finally(() => { refreshing.current = null; });
    return refreshing.current;
  }

  function buttons() {
    return Array.from(root.current?.querySelectorAll<HTMLButtonElement>('button[data-option]:not(:disabled)') ?? []);
  }

  useEffect(() => {
    if (!hintId) return;
    if (window.parent === window) void ask({ type: 'login-hint-started', hintId }).catch(() => undefined);
    void refresh();
    // A save panel never accepts commands from its embedding page.
    if (panel) return;
    if (window.parent === window) {
      function withdraw(message: { type?: string; hintId?: string }, sender: chrome.runtime.MessageSender) {
        if (sender.url === chrome.runtime.getURL('background.js') &&
            message?.type === 'save-prompt-withdrawn' && message.hintId === hintId) window.close();
      }
      chrome.runtime.onMessage.addListener(withdraw);
      return () => chrome.runtime.onMessage.removeListener(withdraw);
    }
    const box = root.current;
    if (!box) return;
    const observer = new ResizeObserver(() => {
      window.parent.postMessage({ type: 'secret-box-size', height: box.getBoundingClientRect().height + 2 }, '*');
    });
    observer.observe(box);
    function message(event: MessageEvent) {
      if (event.source !== window.parent || event.data?.hintId !== hintId) return;
      if (event.data.type === 'secret-box-refresh' && Date.now() - lastRefreshMessage.current > 750) {
        lastRefreshMessage.current = Date.now();
        void refresh();
      }
      if (event.data?.type === 'secret-box-focus') {
        const options = buttons();
        (event.data.last ? options.at(-1) : options[0])?.focus();
      }
      const request = event.data as Partial<HintQuery>;
      if (request.type === 'secret-box-query' && typeof request.prefix === 'string' && request.prefix.length <= 1000 &&
          typeof request.revision === 'number' && Number.isSafeInteger(request.revision)) {
        const { prefix, revision } = request as HintQuery;
        setQuery((previous) => !previous || revision > previous.revision ? { prefix, revision } : previous);
      }
    }
    function blur() {
      window.parent.postMessage({ type: 'secret-box-leave' }, '*');
    }
    async function retryWhenVisible(event: Event) {
      if (!event.isTrusted || document.visibilityState !== 'visible') return;
      // An in-flight read may have failed while this tab was in the background.
      await refreshing.current;
      if (refreshFailed.current && document.visibilityState === 'visible') await refresh();
    }
    window.addEventListener('message', message);
    window.addEventListener('blur', blur);
    document.addEventListener('visibilitychange', retryWhenVisible);
    window.parent.postMessage({ type: 'secret-box-ready' }, '*');
    return () => {
      observer.disconnect();
      window.removeEventListener('message', message);
      window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', retryWhenVisible);
    };
  }, []);

  useEffect(() => {
    if (!presentationExpiresAt) return;
    const deadline = presentationExpiresAt;
    function closeIfExpired() {
      if (Date.now() >= deadline) closePresentation();
    }
    const timer = setTimeout(closeIfExpired, Math.max(0, deadline - Date.now()));
    window.addEventListener('focus', closeIfExpired);
    document.addEventListener('visibilitychange', closeIfExpired);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', closeIfExpired);
      document.removeEventListener('visibilitychange', closeIfExpired);
    };
  }, [presentationExpiresAt]);

  const prefix = query?.prefix.toLowerCase() ?? '';
  const accounts = view?.kind === 'accounts' ? view.accounts.filter(({ account }) =>
    account.toLowerCase().startsWith(prefix)) : [];
  const canGenerate = view?.kind === 'accounts' && view.canGenerate;
  const hasSuggestions = accounts.length > 0 || !!canGenerate;
  useEffect(() => {
    if (!view?.tracePresentation || view.kind !== 'save' || view.action === 'none' || reportedPresentation.current) return;
    let frame: number | undefined;
    function reportVisibleView() {
      if (reportedPresentation.current || document.visibilityState !== 'visible' || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (!root.current?.getClientRects().length || document.visibilityState !== 'visible') return;
        reportedPresentation.current = true;
        void ask({ type: 'login-hint-rendered', hintId }).catch(() => undefined);
      });
    }
    reportVisibleView();
    document.addEventListener('visibilitychange', reportVisibleView);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', reportVisibleView);
    };
  }, [view]);

  useEffect(() => {
    if (query && (view || error) && view?.kind !== 'save') {
      window.parent.postMessage({ type: 'secret-box-state', revision: query.revision, hasSuggestions } satisfies HintState, '*');
    }
  }, [query, view, error, hasSuggestions]);

  useEffect(() => {
    if (view?.kind === 'save' && view.trackDismissal && window.parent === window && !promptConnection.current) {
      promptConnection.current = chrome.runtime.connect({ name: `save-prompt:${hintId}` });
    }
  }, [view]);

  async function dismiss(reason?: SavePromptDismissal) {
    if (reason === 'never') {
      await act(async () => {
        await ask({ type: 'hint-dismiss', hintId, reason });
        closePresentation();
      });
      return;
    }
    try {
      await ask({ type: 'hint-dismiss', hintId, reason });
    } catch {
      // The parent can still remove an expired hint.
    }
    closePresentation();
  }

  async function act(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function save(mode: SaveMode, itemId?: string) {
    const next = await ask<SaveResult>({ type: 'hint-save', hintId, mode, itemId });
    if (next.state === 'failed') await refresh();
    setResult(next);
  }

  function keydown(event: KeyboardEvent<HTMLElement>) {
    if (!event.nativeEvent.isTrusted) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      void dismiss('ignore');
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && view?.kind !== 'save') {
      const options = buttons();
      if (!options.length) return;
      event.preventDefault();
      const current = options.indexOf(document.activeElement as HTMLButtonElement);
      const next = current < 0 ? (event.key === 'ArrowUp' ? options.length - 1 : 0) :
        (current + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      options[next].focus();
    }
  }

  const verifyClick = (action: () => void) => (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.nativeEvent.isTrusted) action();
  };
  const saveView = view?.kind === 'save' ? view : undefined;
  const hasPrompt = !!saveView && saveView.action !== 'none';
  useLayoutEffect(() => {
    const box = root.current;
    if (!panel || !hasPrompt || !box) return;
    let lastHeight = 0;
    const reportSize = () => {
      const height = Math.ceil(box.getBoundingClientRect().height);
      if (!height || height === lastHeight) return;
      lastHeight = height;
      window.parent.postMessage({ type: 'secret-box-panel-size', height }, '*');
    };
    // Hidden cross-origin frames may have their first observer callback throttled.
    reportSize();
    const observer = new ResizeObserver(reportSize);
    observer.observe(box);
    return () => observer.disconnect();
  }, [hasPrompt]);
  const fitWindow = standalone && hasPrompt;
  useEffect(() => {
    const box = root.current;
    if (!fitWindow || !box) return;
    let disposed = false;
    let observer: ResizeObserver | undefined;
    void chrome.windows.getCurrent().then((popup) => {
      const id = popup.id;
      if (disposed || id === undefined || popup.type !== 'popup') return;
      observer = new ResizeObserver(() => {
        // Window bounds include browser decorations, while the content box doesn't.
        const frame = Math.max(0, window.outerHeight - window.innerHeight);
        const height = Math.min(Math.ceil(box.getBoundingClientRect().height) + frame,
          Math.floor(screen.availHeight * 0.8));
        if (height !== window.outerHeight) {
          void chrome.windows.update(id, { height }).catch(() => undefined);
        }
      });
      observer.observe(box);
    }).catch(() => undefined);
    return () => {
      disposed = true;
      observer?.disconnect();
    };
  }, [fitWindow]);

  const saved = result?.state === 'saved';
  const unknown = result?.state === 'unknown';
  const updates = saveView?.action === 'update';
  const lockedUpdate = updates && !saveView?.canEditPassword;
  function submit(mode: SaveMode) {
    const itemId = mode === 'update' ? selection : undefined;
    void act(() => save(mode, itemId));
  }

  function applyEdit() {
    void act(async () => {
      const next = await ask<HintView>({ type: 'hint-edit', hintId,
        edit: { account: accountEdit, password: passwordEdit } });
      if (next.kind !== 'save') return;
      setAccountEdit(undefined);
      setPasswordEdit(undefined);
      setView(next);
      setSelection(initialUpdate(next));
      setResult(next.result);
      if (next.action === 'none') void dismiss();
    });
  }

  const preview = accounts.find(({ id }) => id === previewId);
  if (saveView?.action === 'none' || (panel && !hasPrompt)) return null;

  const title = saveView ? saved ? '密匣' : updates ? '更新密码' : '保存登录信息' : '密匣账号';
  const closeButton = <button className="icon-button" aria-label="关闭"
    onClick={verifyClick(() => void dismiss('ignore'))}>×</button>;
  return <main className={panel ? 'hint save-prompt save-panel' : standalone ? 'hint save-prompt' : 'hint'}
    ref={root} onKeyDown={keydown} aria-label={standalone || panel ? title : undefined}>
    {standalone || panel ? closeButton : <header className="hint-header">
      <img className="brand-mark" src="./icons/48.png" alt="" />
      <strong>{title}</strong>
      {closeButton}
    </header>}
    {error && <p role="alert" className="notice error">{error}</p>}
    {!view && !error && <p role="status" className="muted">正在载入…</p>}
    {view?.kind === 'accounts' && hasSuggestions && <>
      {canGenerate && <button className="button primary full" data-option disabled={busy}
        onClick={verifyClick(() => void act(() => ask({ type: 'hint-generate', hintId })))}>生成密码，成功后保存</button>}
      {accounts.length > 0 && <div className="rows hint-accounts" aria-label="可填充的账号">
        {accounts.map((item) => <button key={item.id} className="row" data-option disabled={busy}
          onFocus={() => setPreviewId(item.id)} onBlur={() => setPreviewId(undefined)}
          onClick={verifyClick(() => void act(() => ask({ type: 'hint-fill', hintId, itemId: item.id })))}>
          <span className="avatar" aria-hidden="true">{(item.account || item.name).slice(0, 1).toUpperCase()}</span>
          <span className="row-label"><strong>{accountSuggestionText(item.account)}</strong>
            <small>{item.sourceOrigin ? new URL(item.sourceOrigin).host : item.name}</small></span>
        </button>)}
      </div>}
      {preview && <dl className="credentials account-preview">
        <div><dt>账号</dt><dd>{accountSuggestionText(preview.account)}</dd></div>
        <div><dt>密码</dt><dd aria-label="密码已遮挡">••••••••</dd></div>
      </dl>}
      <footer className="hint-footer">
        <button className="link" data-option disabled={busy}
          onClick={verifyClick(() => void act(() => ask({ type: 'hint-manage', hintId })))}>管理密码</button>
      </footer>
    </>}
    {saveView && <>
      {saveView.saveOffer && !saved && <p>这是刚提交的登录信息，尚未确认登录成功。</p>}
      <dl className="credentials">
        <div><dt>站点</dt><dd>{saveView.origin}</dd></div>
        <div><dt>账号</dt><dd>{saveView.account || '未填写账号'}</dd></div>
        <div><dt>密码</dt><dd aria-label="密码已遮挡">••••••••</dd></div>
      </dl>
      {result && <p role="status" className={`notice ${saved ? 'success' : 'error'}`}>{result.message}</p>}
      {!saved && <>
        {!unknown && <p className="muted">请在确认网站接受登录后继续。</p>}
        {!unknown && (accountEdit !== undefined ? <>
          <label className="field">账号
            <input value={accountEdit} onChange={(event) => setAccountEdit(event.target.value)} />
          </label>
          {passwordEdit !== undefined ? <label className="field">密码
            <input type="password" value={passwordEdit} autoComplete="new-password"
              onChange={(event) => setPasswordEdit(event.target.value)} />
          </label> : saveView.canEditPassword && <button className="link" disabled={busy}
            onClick={verifyClick(() => setPasswordEdit(''))}>修改密码</button>}
          <div className="edit-actions">
            <button className="link" disabled={busy || passwordEdit === ''}
              onClick={verifyClick(applyEdit)}>应用修改</button>
            <button className="link" disabled={busy} onClick={verifyClick(() => {
              setAccountEdit(undefined);
              setPasswordEdit(undefined);
            })}>取消修改</button>
          </div>
        </> : <button className="link" disabled={busy}
          onClick={verifyClick(() => setAccountEdit(saveView.account))}>修改登录信息</button>)}
        {updates && !unknown && <label className="field">更新的条目
          <select value={selection} onChange={(event) => setSelection(event.target.value)}>
            <option value="" disabled>选择条目</option>
            {saveView.updates.map((item) => <option key={item.id} value={item.id}>
              {item.name} · {item.account}{item.sourceOrigin && ' · ' + item.sourceOrigin}
            </option>)}
          </select>
        </label>}
        {lockedUpdate && !unknown && <button className="link" disabled={busy}
          onClick={verifyClick(() => void act(async () => {
            await ask({ type: 'hint-unlock', hintId });
            closePresentation();
          }))}>解锁以更新密码</button>}
        <div className="actions">
          {saveView.action === 'new' && !result && <button className="link" disabled={busy}
            onClick={verifyClick(() => void dismiss('never'))}>此站点不再自动询问</button>}
          <button className="button" disabled={busy} onClick={verifyClick(() => void dismiss('ignore'))}>
            {updates ? '保留原密码' : '忽略'}
          </button>
          {unknown ? result.retry && <button className="button primary" disabled={busy}
            onClick={verifyClick(() => { if (result.retry) submit(result.retry); })}>
              {result.retry === 'update' ? '重试更新' : '重试保存'}
            </button> :
            !lockedUpdate && <button className="button primary"
              disabled={busy || accountEdit !== undefined || (updates && !selection)}
              onClick={verifyClick(() => submit(updates ? 'update' : 'new'))}>
              {updates ? '更新密码' : '保存登录信息'}
            </button>}
        </div>
      </>}
    </>}
  </main>;
}

// Only the top document's direct child can present a save panel.
if (!panel || window.parent === window.top) createRoot(document.getElementById('root')!).render(<Hint />);

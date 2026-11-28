import { useLocale } from '../i18n/LocaleProvider';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Identity } from '../buckyos-client';
import { errorText, message } from '../i18n/catalog';
import type { LocalizedText, MessageKey } from '../i18n/catalog';
import type { VaultSession } from '../vault/session';
import type {
  HistoryEntry,
  HistoryVersionView,
  ItemInput,
  ItemSecret,
  ItemSummary,
  ItemType,
  LoadIssue,
} from '../vault/types';
import {
  filterItems,
  type NavKey,
  type SegmentKey,
} from '../vault/format';
import { Icon } from './Icons';
import { ItemCard } from './ItemCard';
import { ItemDetailDialog, ItemEditorDialog, TagEditDialog } from './ItemDialog';
import { HistoryDialog } from './HistoryDialog';
import { BackupDialog } from './BackupDialog';
import { ChangePasswordDialog } from './ChangePasswordDialog';
import { ConfirmDialog } from './Modal';
import { ToastHost, useToasts } from './Toast';

type AccountIdentity = Extract<Identity, { kind: 'account' }>;

interface VaultShellProps {
  identity: AccountIdentity;
  session: VaultSession;
  onLock: () => void;
}

type ModalState =
  | { kind: 'none' }
  | { kind: 'detail'; id: string }
  | { kind: 'editor'; mode: 'create' | 'edit'; id?: string; initialType: ItemType }
  | { kind: 'history'; id: string }
  | { kind: 'tag'; id: string }
  | { kind: 'backup' }
  | { kind: 'password' }
  | { kind: 'confirm'; id: string; permanent: boolean };

const NAV_DEFS: Array<{ key: NavKey; label: MessageKey; shortLabel: MessageKey; icon: string }> = [
  { key: 'all', label: '全部条目', shortLabel: '全部', icon: 'grid' },
  { key: 'password', label: '密码库', shortLabel: '密码', icon: 'key' },
  { key: 'article', label: '加密文章', shortLabel: '文章', icon: 'file' },
  { key: 'fav', label: '收藏夹', shortLabel: '收藏夹', icon: 'star' },
  { key: 'deleted', label: '回收站', shortLabel: '回收站', icon: 'trash' },
];

const PAGE_META: Record<NavKey, { title: MessageKey; subtitle: MessageKey }> = {
  all: { title: '全部条目', subtitle: '你的秘密，已安全加密保存' },
  password: { title: '密码库', subtitle: '账号凭据与访问密钥' },
  article: { title: '加密文章', subtitle: '只有你能阅读的私密文字' },
  fav: { title: '收藏夹', subtitle: '标记为重要的条目' },
  deleted: { title: '回收站', subtitle: '已删除的条目，可恢复或永久删除' },
};

async function writeClipboard(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  if (!ok) {
    throw new Error('Clipboard copy failed');
  }
}

function articleText(secret: ItemSecret): string {
  if (secret.type === 'password') return secret.password;
  return secret.blocks
    .map((block) => (block.type === 'list' ? block.items.join('\n') : block.text))
    .join('\n\n');
}

export function VaultShell({ identity, session, onLock }: VaultShellProps) {
  const { locale, t } = useLocale();
  const [summaries, setSummaries] = useState<ItemSummary[]>([]);
  const [issues, setIssues] = useState<LoadIssue[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<LocalizedText | null>(null);
  const [nav, setNav] = useState<NavKey>('all');
  const [segment, setSegment] = useState<SegmentKey>('all');
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<'updated' | 'created' | 'name'>('updated');
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<LocalizedText | null>(null);
  const [pendingCleanup, setPendingCleanup] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [secretCache, setSecretCache] = useState<Map<string, ItemSecret>>(new Map());
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [detailError, setDetailError] = useState<LocalizedText | null>(null);
  const [editorError, setEditorError] = useState<LocalizedText | null>(null);
  const [tagError, setTagError] = useState<LocalizedText | null>(null);
  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);
  const [historySelected, setHistorySelected] = useState<HistoryVersionView | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<LocalizedText | null>(null);
  const [backupError, setBackupError] = useState<LocalizedText | null>(null);
  const [passwordError, setPasswordError] = useState<LocalizedText | null>(null);
  const { toasts, notify } = useToasts();
  const lastActivity = useRef(Date.now());
  const locking = useRef(false);
  const busyRef = useRef<string | null>(null);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  const reload = useCallback(async (): Promise<boolean> => {
    setLoading(true);
    setLoadError(null);
    setSummaries([]);
    setIssues([]);
    setSecretCache(new Map());
    setRevealed(new Set());
    try {
      const list = await session.loadList();
      setSummaries(list);
      setIssues(session.loadIssues);
      return true;
    } catch (error) {
      setLoadError(errorText(error));
      return false;
    } finally {
      setLoading(false);
    }
  }, [session]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    const touch = () => {
      lastActivity.current = Date.now();
    };
    window.addEventListener('pointerdown', touch, { passive: true });
    window.addEventListener('keydown', touch);
    window.addEventListener('touchstart', touch, { passive: true });
    const timer = window.setInterval(() => {
      if (busyRef.current !== null) {
        lastActivity.current = Date.now();
        return;
      }
      if (!locking.current && Date.now() - lastActivity.current > 5 * 60 * 1000) {
        locking.current = true;
        notify('5 分钟无操作，保险箱已自动锁定', 'warn');
        session.lock();
        onLock();
      }
    }, 15_000);
    return () => {
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', touch);
      window.removeEventListener('touchstart', touch);
      window.clearInterval(timer);
    };
  }, [notify, onLock, session]);

  const replaceSummary = useCallback((summary: ItemSummary) => {
    setSummaries((current) => current.map((item) => (item.id === summary.id ? summary : item)));
  }, []);

  const loadSecret = useCallback(
    async (id: string): Promise<ItemSecret | null> => {
      const cached = secretCache.get(id);
      if (cached) return cached;
      const token = `secret:${id}`;
      setBusy(token);
      try {
        const secret = await session.openSecret(id);
        setDetailError(null);
        setSecretCache((current) => {
          const next = new Map(current);
          next.set(id, secret);
          return next;
        });
        return secret;
      } catch (error) {
        setDetailError(errorText(error));
        notify(errorText(error), 'error');
        return null;
      } finally {
        setBusy((current) => (current === token ? null : current));
      }
    },
    [notify, secretCache, session],
  );

  const copy = useCallback(
    async (text: string, label: MessageKey = '内容') => {
      if (!text) {
        notify('没有可复制的内容', 'warn');
        return;
      }
      try {
        await writeClipboard(text);
        notify(message('已复制{label}', { label: { text: label } }));
      } catch {
        notify('复制失败', 'warn');
      }
    },
    [notify],
  );

  const handleReveal = async (summary: ItemSummary) => {
    if (revealed.has(summary.id)) {
      setRevealed((current) => {
        const next = new Set(current);
        next.delete(summary.id);
        return next;
      });
      return;
    }
    const secret = await loadSecret(summary.id);
    if (secret?.type === 'password') {
      setRevealed((current) => new Set(current).add(summary.id));
    }
  };

  const handleCopyItem = async (summary: ItemSummary) => {
    const secret = await loadSecret(summary.id);
    if (!secret) return;
    await copy(articleText(secret), summary.type === 'password' ? '密码' : '全文');
  };

  const handleFavorite = async (summary: ItemSummary) => {
    setBusy(`favorite:${summary.id}`);
    try {
      const next = await session.toggleFavorite(summary.id);
      replaceSummary(next);
      notify(next.favorite ? '已加入收藏' : '已取消收藏');
    } catch (error) {
      notify(errorText(error), 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleRestore = async (summary: ItemSummary) => {
    setBusy(`restore:${summary.id}`);
    try {
      const next = await session.setDeleted(summary.id, false);
      replaceSummary(next);
      notify('已从回收站恢复');
    } catch (error) {
      notify(errorText(error), 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = (summary: ItemSummary) => {
    setModal({ kind: 'confirm', id: summary.id, permanent: summary.deleted });
  };

  const handleTagEdit = (summary: ItemSummary) => {
    setTagError(null);
    setModal({ kind: 'tag', id: summary.id });
  };

  const handleTagSave = async (tag: string) => {
    if (modal.kind !== 'tag') return;
    setTagError(null);
    setBusy('tag');
    try {
      const next = await session.updateSummary(modal.id, { tag });
      replaceSummary(next);
      setModal({ kind: 'none' });
      notify('标签已更新（未解密密码/正文）');
    } catch (error) {
      setTagError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const handleRetryCleanup = async () => {
    if (!pendingCleanup) return;
    setBusy('cleanup');
    try {
      await session.retryCleanup(pendingCleanup);
      setPendingCleanup(null);
      notify('旧代际已清理');
    } catch (error) {
      notify(message('清理仍未完成：{error}', { error: { text: errorText(error) } }), 'warn');
    } finally {
      setBusy(null);
    }
  };

  const confirmDelete = async () => {
    if (modal.kind !== 'confirm') return;
    const summary = summaries.find((item) => item.id === modal.id);
    setBusy('delete');
    try {
      if (modal.permanent) {
        await session.permanentDelete(modal.id);
        setSummaries((current) => current.filter((item) => item.id !== modal.id));
        notify('条目已永久删除');
      } else {
        const next = await session.setDeleted(modal.id, true);
        replaceSummary(next);
        notify('条目已移入回收站');
      }
      setModal({ kind: 'none' });
    } catch (error) {
      notify(message('删除失败：{error}', { error: { text: errorText(error) } }), 'error');
    } finally {
      setBusy(null);
      if (summary) setDetailError(null);
    }
  };

  const handleEdit = async (summary: ItemSummary) => {
    setEditorError(null);
    if (!secretCache.get(summary.id)) {
      const secret = await loadSecret(summary.id);
      if (!secret) return;
    }
    setModal({ kind: 'editor', mode: 'edit', id: summary.id, initialType: summary.type });
  };

  const handleSave = async (input: ItemInput) => {
    if (modal.kind !== 'editor') return;
    setEditorError(null);
    setBusy('save');
    try {
      if (modal.mode === 'create') {
        const next = await session.createItem(input);
        setSummaries((current) => [next, ...current]);
        notify('已加密保存到保险箱');
      } else if (modal.id) {
        const next = await session.updateItem(modal.id, input);
        replaceSummary(next);
        setSecretCache((current) => {
          const copyMap = new Map(current);
          copyMap.delete(modal.id as string);
          return copyMap;
        });
        notify('修改已保存并重新加密');
      }
      setModal({ kind: 'none' });
    } catch (error) {
      setEditorError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const handleHistory = async (summary: ItemSummary) => {
    setModal({ kind: 'history', id: summary.id });
    setHistoryEntries([]);
    setHistorySelected(null);
    setHistoryError(null);
    setHistoryLoading(true);
    try {
      const entries = await session.listHistory(summary.id);
      setHistoryEntries(entries);
      if (entries.length > 0) {
        const view = await session.readHistoryVersion(summary.id, entries[0].version);
        setHistorySelected(view);
      }
    } catch (error) {
      setHistoryError(errorText(error));
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleHistorySelect = async (version: number) => {
    if (modal.kind !== 'history') return;
    const historyId = modal.id;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const view = await session.readHistoryVersion(historyId, version);
      setHistorySelected(view);
    } catch (error) {
      setHistoryError(errorText(error));
      if ((error as { code?: string }).code === 'not_found') {
        try {
          setHistoryEntries(await session.listHistory(historyId));
          setHistorySelected(null);
          notify('该历史版本已不存在，已刷新历史记录', 'warn');
        } catch (refreshError) {
          setHistoryError(errorText(refreshError));
        }
      }
    } finally {
      setHistoryLoading(false);
    }
  };

  const downloadBackup = (text: string) => {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    anchor.href = url;
    anchor.download = `secret-box-backup-${stamp}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  };

  const handleExport = async () => {
    setBackupError(null);
    setBusy('export');
    setProgress('正在读取全部版本…');
    try {
      const text = await session.exportBackup((done, total) => {
        setProgress(message('正在读取版本 {done}/{total}', { done, total }));
      });
      downloadBackup(text);
      notify('加密备份已导出');
    } catch (error) {
      setBackupError(errorText(error));
      notify(errorText(error), 'error');
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const handleImport = async (text: string, password: string, confirmed: boolean) => {
    setBackupError(null);
    setPendingCleanup(null);
    setBusy('import');
    setProgress('正在校验备份并写入新代际…');
    try {
      const result = await session.importBackup(text, password, confirmed);
      setProgress('正在重新加载保险箱…');
      const reloaded = await reload();
      setModal({ kind: 'none' });
      if (reloaded) {
        notify('备份已导入，当前保险箱已被完全覆盖');
      } else {
        notify('备份已导入，但重新加载失败；请刷新页面确认当前数据', 'error');
      }
      if (result.cleanupWarning) notify('导入/改密已生效，但旧数据清理未完成；旧密文可能仍可用旧主密码解密。', 'warn');
      if (result.cleanupGeneration) setPendingCleanup(result.cleanupGeneration);
    } catch (error) {
      setBackupError(errorText(error));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const handleChangePassword = async (current: string, next: string, acknowledged: boolean) => {
    setPasswordError(null);
    setPendingCleanup(null);
    setBusy('password');
    setProgress('正在验证当前主密码…');
    try {
      const result = await session.changePassword(current, next, acknowledged, (done, total) => {
        setProgress(message('正在重新加密版本 {done}/{total}', { done, total }));
      });
      setProgress('正在重新加载保险箱…');
      const reloaded = await reload();
      setModal({ kind: 'none' });
      if (reloaded) {
        notify('主密码已修改，旧主密码不再解锁当前数据；旧备份仍需旧密码，建议立即导出新备份');
      } else {
        notify('主密码已修改，但重新加载失败；请刷新页面确认当前数据', 'error');
      }
      if (result.cleanupWarning) notify('导入/改密已生效，但旧数据清理未完成；旧密文可能仍可用旧主密码解密。', 'warn');
      if (result.cleanupGeneration) setPendingCleanup(result.cleanupGeneration);
    } catch (error) {
      setPasswordError(errorText(error));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const handleLock = () => {
    if (busy === 'import' || busy === 'password') {
      notify('导入/改密进行中，完成或失败后才能锁定', 'warn');
      return;
    }
    locking.current = true;
    session.lock();
    onLock();
  };

  const filtered = useMemo(() => {
    const list = filterItems(summaries, nav, segment, query);
    return list.sort((left, right) => {
      if (sortMode === 'name') {
        return left.name.localeCompare(right.name, locale);
      }
      if (sortMode === 'created') {
        return right.created_at.localeCompare(left.created_at);
      }
      return right.updated_at.localeCompare(left.updated_at);
    });
  }, [locale, nav, query, segment, sortMode, summaries]);
  const active = useMemo(() => summaries.filter((item) => !item.deleted), [summaries]);
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const counts = {
    all: active.length,
    password: active.filter((item) => item.type === 'password').length,
    article: active.filter((item) => item.type === 'article').length,
    fav: active.filter((item) => item.favorite).length,
    deleted: summaries.length - active.length,
  };
  const meta = PAGE_META[nav];
  const sortLabel = sortMode === 'updated' ? '最近更新' : sortMode === 'created' ? '最新创建' : '名称排序';
  const initials = Array.from(identity.show_name || identity.did).slice(0, 2).join('').toUpperCase();

  const detailSummary = modal.kind === 'detail' ? summaries.find((item) => item.id === modal.id) : undefined;
  const detailSecret = detailSummary ? secretCache.get(detailSummary.id) ?? null : null;
  const editorSummary = modal.kind === 'editor' && modal.id ? summaries.find((item) => item.id === modal.id) : undefined;
  const editorSecret = editorSummary ? secretCache.get(editorSummary.id) ?? null : null;
  const historySummary = modal.kind === 'history' ? summaries.find((item) => item.id === modal.id) : undefined;
  const tagSummary = modal.kind === 'tag' ? summaries.find((item) => item.id === modal.id) : undefined;
  const confirmSummary = modal.kind === 'confirm' ? summaries.find((item) => item.id === modal.id) : undefined;

  return (
    <>
      <div className="app">
        <aside className="sidebar">
          <div className="logo">
            <div className="logo-mark"><Icon name="shield" /></div>
            <div className="logo-text"><strong>{t('密匣')}</strong><small>{t('加密保险箱')}</small></div>
          </div>
          <p className="nav-label">{t('保险箱')}</p>
          <div className="nav-list">
            {NAV_DEFS.map((item) => (
              <button
                key={item.key}
                className={`nav-item ${nav === item.key ? 'active' : ''}`}
                type="button"
                onClick={() => {
                  setNav(item.key);
                  setSegment('all');
                  setQuery('');
                }}
              >
                <Icon name={item.icon} /> {t(item.label)}
                <span className="count">{number.format(counts[item.key])}</span>
              </button>
            ))}
          </div>
          <div className="nav-sep" />
          <p className="nav-label">{t('管理')}</p>
          <div className="nav-list">
            <button className="nav-item" type="button" onClick={() => { setBackupError(null); setModal({ kind: 'backup' }); }}>
              <Icon name="download" /> {t('备份与恢复')}
            </button>
            <button className="nav-item" type="button" onClick={() => { setPasswordError(null); setModal({ kind: 'password' }); }}>
              <Icon name="key" /> {t('修改主密码')}
            </button>
          </div>
          <div className="side-bottom">
            <div className="secure-box">
              <div className="row"><Icon name="shield" /> {t('保险箱已加密')}</div>
              <p>{t('AES-256-GCM · 数据仅保存在 BuckyOS')}<br />{t('每条记录独立加密，按需解密')}</p>
            </div>
            <button className="lock-btn" type="button" onClick={handleLock} disabled={busy === 'import' || busy === 'password'}>
              <Icon name="logout" /> {t('立即锁定')}
            </button>
          </div>
        </aside>

        <div className="main-wrap">
          <header className="topbar">
            <div className="mobile-brand"><Icon name="shield" /> {t('密匣')}</div>
            <div className="search-box">
              <Icon name="search" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('搜索名称、账号、标签…')}
              />
            </div>
            <div className="top-actions">
              <button className="btn primary" type="button" onClick={() => setModal({ kind: 'editor', mode: 'create', initialType: 'password' })}>
                <Icon name="plus" /> {t('新建条目')}
              </button>
              <div className="avatar">{initials || 'S'}</div>
            </div>
          </header>

          <main className="content">
            <div className="page-head">
              <div><h1>{t(meta.title)}</h1><p>{t(meta.subtitle)}</p></div>
              <button className="btn ghost" type="button" onClick={() => setModal({ kind: 'editor', mode: 'create', initialType: 'password' })}>
                <Icon name="plus" /> {t('添加')}
              </button>
            </div>

            {loading ? <div className="note-box" style={{ marginBottom: 18 }}>{t('正在加载保险箱摘要…')}</div> : null}
            {loadError ? (
              <div className="notice error" style={{ marginBottom: 18 }}>
                <strong>{t('无法加载保险箱')}</strong>
                <p>{t(loadError)}</p>
                <button className="btn ghost" type="button" onClick={() => void reload()}><Icon name="refresh" /> {t('重试')}</button>
              </div>
            ) : null}
            {issues.length > 0 ? (
              <div className="warning-box" style={{ marginBottom: 18 }}>
                <Icon name="warn" />
                <div>
                  <strong>{t('{count} 个条目摘要无法解密', { count: issues.length })}</strong>
                  <ul className="issue-list">
                    {issues.map((issue) => <li key={issue.id}><bdi>{issue.id.slice(0, 8)}…</bdi> · {t(errorText(issue.error))}</li>)}
                  </ul>
                </div>
              </div>
            ) : null}
            {pendingCleanup ? (
              <div className="warning-box" style={{ marginBottom: 18 }}>
                <Icon name="warn" />
                <div style={{ flex: 1 }}>
                  <strong>{t('旧代际尚未清理')}</strong>
                  <p>{t('导入/改密已生效，但旧数据清理未完成；旧密文可能仍可用旧主密码解密。')}</p>
                  <button className="btn ghost" type="button" onClick={() => void handleRetryCleanup()} disabled={busy !== null}>
                    <Icon name="refresh" /> {t('重试清理旧数据')}
                  </button>
                </div>
              </div>
            ) : null}

            {nav === 'all' && !query && !loading ? (
              <div className="stat-row">
                <div className="stat-card"><div className="stat-top"><Icon name="shield" /> {t('加密条目')}</div><div className="stat-num">{number.format(active.length)}</div></div>
                <div className="stat-card c"><div className="stat-top"><Icon name="key" /> {t('密码')}</div><div className="stat-num">{number.format(counts.password)}</div></div>
                <div className="stat-card v"><div className="stat-top"><Icon name="file" /> {t('加密文章')}</div><div className="stat-num">{number.format(counts.article)}</div></div>
                <div className="stat-card g"><div className="stat-top"><Icon name="star" /> {t('收藏夹')}</div><div className="stat-num">{number.format(counts.fav)}</div></div>
              </div>
            ) : null}

            {nav !== 'fav' && nav !== 'deleted' ? (
              <div className="toolbar">
                <div className="segment">
                  <button className={segment === 'all' ? 'active' : ''} type="button" onClick={() => setSegment('all')}><Icon name="grid" /> {t('全部')}</button>
                  <button className={segment === 'password' ? 'active t' : ''} type="button" onClick={() => setSegment('password')}><Icon name="key" /> {t('密码')}</button>
                  <button className={segment === 'article' ? 'active v' : ''} type="button" onClick={() => setSegment('article')}><Icon name="file" /> {t('文章')}</button>
                </div>
                <button
                  className="sort-btn"
                  type="button"
                  onClick={() => setSortMode((current) => current === 'updated' ? 'created' : current === 'created' ? 'name' : 'updated')}
                >
                  <Icon name="clock" /> {t(sortLabel)} <Icon name="down" />
                </button>
              </div>
            ) : null}

            <div className="grid">
              {filtered.length === 0 ? (
                <div className="empty">
                  <Icon name="search" />
                  <h3>{loading ? t('正在加载…') : t('没有找到匹配的条目')}</h3>
                  <p>{nav === 'deleted' ? t('回收站为空') : t('换个关键词，或新建一个条目')}</p>
                </div>
              ) : (
                filtered.map((summary) => {
                  const secret = secretCache.get(summary.id);
                  return (
                    <ItemCard
                      key={summary.id}
                      summary={summary}
                      secret={revealed.has(summary.id) && secret?.type === 'password' ? secret.password : undefined}
                      busy={busy === `secret:${summary.id}`}
                      onOpen={() => {
                        setDetailError(null);
                        setModal({ kind: 'detail', id: summary.id });
                        if (summary.type === 'password') void loadSecret(summary.id);
                      }}
                      onReveal={() => void handleReveal(summary)}
                      onCopy={() => void handleCopyItem(summary)}
                      onFavorite={() => void handleFavorite(summary)}
                      onEditTag={() => handleTagEdit(summary)}
                      onRestore={() => void handleRestore(summary)}
                      onPermanentDelete={() => setModal({ kind: 'confirm', id: summary.id, permanent: true })}
                    />
                  );
                })
              )}
              {nav === 'all' && !query
                ? issues.map((issue) => (
                    <article className="card" key={`issue-${issue.id}`} aria-label={t('无法解密的条目')}>
                      <div className="card-top">
                        <div className="service-icon" style={{ background: 'linear-gradient(145deg,#c94a4a,#a33a36)' }}>
                          <Icon name="warn" />
                        </div>
                        <div className="grow">
                          <h3 className="card-title">{t('无法解密的条目')}</h3>
                          <p className="card-sub">{issue.id.slice(0, 8)}…</p>
                        </div>
                      </div>
                      <div className="article-preview">
                        <span className="censor" />
                        <span className="censor" />
                        <span className="censor" />
                        <span className="decrypt-hint"><Icon name="warn" /> {t('摘要损坏')}</span>
                      </div>
                      <div className="card-foot">
                        <div className="left"><span className="tag warn"><Icon name="warn" /> {t('需要处理')}</span></div>
                        <span className="time">{t(errorText(issue.error))}</span>
                      </div>
                    </article>
                  ))
                : null}
            </div>
          </main>

          <nav className="mobile-nav five">
            {NAV_DEFS.map((item) => (
              <button
                key={item.key}
                className={nav === item.key ? 'active' : ''}
                type="button"
                onClick={() => {
                  setNav(item.key);
                  setSegment('all');
                  setQuery('');
                }}
              >
                <Icon name={item.icon} /><span>{t(item.shortLabel)}</span>
              </button>
            ))}
          </nav>
          <button className="fab" type="button" onClick={() => setModal({ kind: 'editor', mode: 'create', initialType: 'password' })} aria-label={t('新建')}>
            <Icon name="plus" />
          </button>
        </div>
      </div>

      {detailSummary ? (
        <ItemDetailDialog
          summary={detailSummary}
          secret={detailSecret}
          loading={busy === `secret:${detailSummary.id}`}
          error={detailError && t(detailError)}
          onClose={() => { setModal({ kind: 'none' }); setDetailError(null); }}
          onDecrypt={() => void loadSecret(detailSummary.id)}
          onHideSecret={() => {
            setSecretCache((current) => {
              const next = new Map(current);
              next.delete(detailSummary.id);
              return next;
            });
          }}
          onEdit={() => void handleEdit(detailSummary)}
          onDelete={() => handleDelete(detailSummary)}
          onHistory={() => void handleHistory(detailSummary)}
          onFavorite={() => void handleFavorite(detailSummary)}
          onEditTag={() => handleTagEdit(detailSummary)}
          onCopyText={(text, label) => void copy(text, label)}
          onCopyPassword={(text) => void copy(text, '密码')}
        />
      ) : null}

      {modal.kind === 'editor' ? (
        <ItemEditorDialog
          mode={modal.mode}
          initialType={modal.initialType}
          summary={editorSummary}
          secret={editorSecret}
          busy={busy === 'save'}
          error={editorError && t(editorError)}
          onClose={() => { setModal({ kind: 'none' }); setEditorError(null); }}
          onSubmit={handleSave}
        />
      ) : null}

      {modal.kind === 'history' && historySummary ? (
        <HistoryDialog
          title={historySummary.name}
          entries={historyEntries}
          selected={historySelected}
          loading={historyLoading}
          error={historyError && t(historyError)}
          onSelect={(version) => void handleHistorySelect(version)}
          onClose={() => { setModal({ kind: 'none' }); setHistoryEntries([]); setHistorySelected(null); }}
        />
      ) : null}

      {modal.kind === 'tag' && tagSummary ? (
        <TagEditDialog
          summary={tagSummary}
          busy={busy === 'tag'}
          error={tagError && t(tagError)}
          onClose={() => { setModal({ kind: 'none' }); setTagError(null); }}
          onSave={handleTagSave}
        />
      ) : null}

      {modal.kind === 'backup' ? (
        <BackupDialog
          busy={busy !== null}
          error={backupError && t(backupError)}
          progress={progress && t(progress)}
          onClose={() => { setModal({ kind: 'none' }); setBackupError(null); }}
          onExport={handleExport}
          onImport={handleImport}
        />
      ) : null}

      {modal.kind === 'password' ? (
        <ChangePasswordDialog
          busy={busy !== null}
          error={passwordError && t(passwordError)}
          progress={progress && t(progress)}
          onClose={() => { setModal({ kind: 'none' }); setPasswordError(null); }}
          onExport={handleExport}
          onChange={handleChangePassword}
        />
      ) : null}

      {modal.kind === 'confirm' && confirmSummary ? (
        <ConfirmDialog
          title={modal.permanent ? t('永久删除条目') : t('移入回收站')}
          message={
            modal.permanent
              ? t('永久删除“{name}”？当前条目会被移除；旧桶版本可能物理保留，但 App 不再提供入口。', { name: confirmSummary.name })
              : t('将“{name}”移入回收站？历史版本会保留，可随时恢复。', { name: confirmSummary.name })
          }
          confirmLabel={modal.permanent ? t('永久删除') : t('移入回收站')}
          danger
          busy={busy === 'delete'}
          onCancel={() => setModal({ kind: 'none' })}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}

      <ToastHost toasts={toasts} />
    </>
  );
}

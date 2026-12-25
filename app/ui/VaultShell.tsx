import { useLocale } from '../i18n/LocaleProvider';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Identity } from '../buckyos-client';
import { errorText, LocalizedError, message } from '../i18n/catalog';
import type { LocalizedText, MessageKey } from '../i18n/catalog';
import type { VaultSession } from '../vault/session';
import { IdleLock } from '../vault/idle-lock';
import { VaultError } from '../../shared/vault/errors';
import type {
  ArticleInput,
  ArticleSecret,
  HistoryEntry,
  HistoryVersionView,
  ItemInput,
  ItemSecret,
  ItemSummary,
  ItemType,
  LoadIssue,
} from '../../shared/vault/types';
import {
  filterItems,
  formatDateTime,
  type NavKey,
  type SegmentKey,
} from '../vault/format';
import { Icon } from './Icons';
import { ExtensionDownload } from './ExtensionDownload';
import { RepoLink } from './RepoLink';
import { ItemCard } from './ItemCard';
import { ItemDetailDialog, ItemEditorDialog, TagEditDialog } from './ItemDialog';
import { ArticleWorkspace } from './ArticleWorkspace';
import type { ArticleDraft, ArticleView } from './ArticleWorkspace';
import { articleMarkdown } from './article-markdown';
import { HistoryDialog } from './HistoryDialog';
import { BackupDialog } from './BackupDialog';
import { defaultBackupFilename, suffixedBackupFilename } from './backup-filename';
import { ChangePasswordDialog } from './ChangePasswordDialog';
import { ConfirmDialog, ModalFeedback, ModalLock } from './Modal';
import { ToastHost, useToasts } from './Toast';

type AccountIdentity = Extract<Identity, { kind: 'account' }>;

interface VaultShellProps {
  identity: AccountIdentity;
  session: VaultSession;
  onLock: (writes: ReadonlySet<Promise<unknown>>, expired: boolean) => void;
}

type ModalState =
  | { kind: 'none' }
  | { kind: 'detail'; id: string }
  | { kind: 'editor'; mode: 'create' | 'edit'; id?: string; initialType: ItemType }
  | { kind: 'history'; id: string }
  | { kind: 'tag'; id: string }
  | { kind: 'backup' }
  | { kind: 'password' }
  | { kind: 'confirm'; id: string; permanent: boolean; quota?: true };

const NAV_DEFS: Array<{ key: NavKey; label: MessageKey; shortLabel: MessageKey; icon: string }> = [
  { key: 'password', label: '密码库', shortLabel: '密码', icon: 'key' },
  { key: 'article', label: '加密文章', shortLabel: '文章', icon: 'file' },
  { key: 'all', label: '全部条目', shortLabel: '全部', icon: 'grid' },
  { key: 'fav', label: '收藏夹', shortLabel: '收藏夹', icon: 'star' },
  { key: 'deleted', label: '回收站', shortLabel: '回收站', icon: 'trash' },
];

const PAGE_META: Record<Exclude<NavKey, 'password' | 'article'>, { title: MessageKey; subtitle: MessageKey }> = {
  all: { title: '全部条目', subtitle: '你的秘密，已安全加密保存' },
  fav: { title: '收藏夹', subtitle: '标记为重要的条目' },
  deleted: { title: '回收站', subtitle: '已删除的条目，可恢复或永久删除' },
};

const SORT_LABELS = { updated: '最近更新', created: '最新创建', name: '名称排序' } as const;
type SortMode = keyof typeof SORT_LABELS;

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

async function pickBackupDirectory(): Promise<FileSystemDirectoryHandle | null> {
  const browser = window as Window & {
    showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
  };
  const unavailable = '当前页面无法选择备份目录，请在支持目录保存的浏览器中直接打开密匣';
  if (!browser.showDirectoryPicker) throw new LocalizedError(unavailable);
  try {
    return await browser.showDirectoryPicker({ mode: 'readwrite' });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null;
    throw new LocalizedError(unavailable);
  }
}

async function saveBackupArchive(directory: FileSystemDirectoryHandle, archive: Blob, fileName: string): Promise<string> {
  const write = async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const name = attempt === 0 ? fileName : suffixedBackupFilename(fileName);
      try {
        await directory.getFileHandle(name);
        continue;
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
        if (error.name === 'TypeMismatchError') continue;
        if (error.name !== 'NotFoundError') throw error;
      }
      const file = await directory.getFileHandle(name, { create: true });
      if ((await file.getFile()).size !== 0) continue;
      await archive.stream().pipeTo(await file.createWritable());
      return name;
    }
    throw new Error('No available backup filename');
  };

  try {
    // Serialize filename selection and writing across tabs of this app.
    return await (navigator.locks ? navigator.locks.request('secret-box-backup-save', write) : write());
  } catch {
    throw new LocalizedError('无法保存备份，请重新选择保存目录');
  }
}

export function VaultShell({ identity, session, onLock }: VaultShellProps) {
  const { locale, t } = useLocale();
  const [summaries, setSummaries] = useState<ItemSummary[]>([]);
  const [lockedItems, setLockedItems] = useState<VaultSession['lockedItems']>([]);
  const [issues, setIssues] = useState<LoadIssue[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<LocalizedText | null>(null);
  const [nav, setNav] = useState<NavKey>('password');
  const [segment, setSegment] = useState<SegmentKey>('all');
  const [query, setQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('updated');
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<LocalizedText | null>(null);
  const [pendingCleanup, setPendingCleanup] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalState>({ kind: 'none' });
  const [pendingRead, setPendingRead] = useState<string | null>(null);
  const [dialogSecret, setDialogSecret] = useState<{ id: string; secret: ItemSecret } | null>(null);
  const [revealed, setRevealed] = useState<{ id: string; password: string } | null>(null);
  const [detailError, setDetailError] = useState<{ id: string; message: LocalizedText } | null>(null);
  const [articleView, setArticleView] = useState<ArticleView | null>(null);
  const [articleDrafts, setArticleDrafts] = useState<Map<string | null, ArticleDraft>>(() => new Map());
  const [articleSaving, setArticleSaving] = useState(false);
  const [articleSaveError, setArticleSaveError] = useState<LocalizedText | null>(null);
  const [editorError, setEditorError] = useState<LocalizedText | null>(null);
  const [tagError, setTagError] = useState<LocalizedText | null>(null);
  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([]);
  const [historySelected, setHistorySelected] = useState<HistoryVersionView | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<LocalizedText | null>(null);
  const [backupError, setBackupError] = useState<LocalizedText | null>(null);
  const [passwordError, setPasswordError] = useState<LocalizedText | null>(null);
  const { toasts, notify } = useToasts();
  const [idle] = useState(() => new IdleLock(Date.now()));
  const pendingWrites = useRef(new Set<Promise<unknown>>());
  const articleRequest = useRef(0);
  const articleSavePending = useRef(false);
  const mobileManagement = useRef<HTMLDetailsElement>(null);
  const itemRequest = useRef(0);
  const listRequest = useRef(0);
  const historyRequest = useRef(0);

  const handleLock = useCallback(() => {
    if (session.isLocked) return;
    const expired = idle.remaining(Date.now()) === 0;
    idle.lock();
    session.lock();
    // Remove the entire unlocked tree before another event or a page-cache snapshot.
    flushSync(() => onLock(pendingWrites.current, expired));
  }, [idle, onLock, session]);

  const hasAccess = useCallback(() => {
    if (session.isLocked) return false;
    if (idle.remaining(Date.now()) > 0) return true;
    handleLock();
    return false;
  }, [handleLock, idle, session]);

  useEffect(() => {
    const guard = (event: Event) => {
      if (event.isTrusted ? idle.touch(Date.now()) : hasAccess()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      handleLock();
    };
    let timer: number;
    const check = () => {
      window.clearTimeout(timer);
      const remaining = idle.remaining(Date.now());
      if (remaining === 0) handleLock();
      else timer = window.setTimeout(check, remaining);
    };
    const events = ['pointerdown', 'keydown', 'touchstart', 'wheel', 'beforeinput', 'input', 'click', 'submit', 'copy', 'cut', 'paste'];
    for (const name of events) window.addEventListener(name, guard, { capture: true, passive: false });
    window.addEventListener('pagehide', handleLock);
    window.addEventListener('pageshow', check);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    document.addEventListener('resume', check);
    check();
    return () => {
      for (const name of events) window.removeEventListener(name, guard, true);
      window.removeEventListener('pagehide', handleLock);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      document.removeEventListener('resume', check);
      window.clearTimeout(timer);
    };
  }, [handleLock, hasAccess, idle]);

  const trackWrite = async <T,>(operation: Promise<T>): Promise<T> => {
    pendingWrites.current.add(operation);
    try {
      return await operation;
    } finally {
      pendingWrites.current.delete(operation);
    }
  };

  const clearItem = useCallback(() => {
    itemRequest.current += 1;
    setPendingRead(null);
    setDialogSecret(null);
    setRevealed(null);
    setDetailError(null);
  }, []);

  const hideContent = () => {
    clearItem();
    articleRequest.current += 1;
    setArticleView((current) => current?.kind === 'read'
      ? { kind: 'read', id: current.id, secret: null }
      : current);
  };

  const reload = useCallback(async (): Promise<boolean> => {
    const request = ++listRequest.current;
    const isCurrent = () => listRequest.current === request && hasAccess();
    clearItem();
    historyRequest.current += 1;
    setHistorySelected(null);
    setHistoryEntries([]);
    articleRequest.current += 1;
    setArticleView(null);
    setArticleDrafts(new Map());
    setLoading(true);
    setLoadError(null);
    setSummaries([]);
    setLockedItems([]);
    setIssues([]);
    try {
      const list = await session.loadList();
      if (!isCurrent()) return false;
      setSummaries(list);
      setLockedItems(session.lockedItems);
      setIssues(session.loadIssues);
      return true;
    } catch (error) {
      if (isCurrent()) setLoadError(errorText(error));
      return false;
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [clearItem, hasAccess, session]);

  useEffect(() => {
    void reload();
    return () => {
      listRequest.current += 1;
      itemRequest.current += 1;
      articleRequest.current += 1;
      historyRequest.current += 1;
    };
  }, [reload]);

  const replaceSummary = useCallback((summary: ItemSummary) => {
    setSummaries((current) => current.map((item) => (item.id === summary.id ? summary : item)));
  }, []);

  // Only the latest item action may display or copy its result.
  const readItem = async <T,>(id: string, read: () => Promise<T>, accept: (value: T) => void) => {
    if (!hasAccess()) return;
    const request = ++itemRequest.current;
    const isCurrent = () => itemRequest.current === request && hasAccess();
    setPendingRead(id);
    setDetailError(null);
    try {
      const value = await read();
      if (isCurrent()) accept(value);
    } catch (error) {
      if (!isCurrent()) return;
      hideContent();
      setDetailError({ id, message: errorText(error) });
      notify(errorText(error), 'error');
    } finally {
      if (isCurrent()) setPendingRead(null);
    }
  };

  const loadSecret = (id: string, accept: (secret: ItemSecret) => void) =>
    readItem(id, () => session.openSecret(id, { cache: false }), accept);

  const loadDetail = (id: string) => loadSecret(id, (secret) => setDialogSecret({ id, secret }));

  const copy = useCallback(
    async (text: string, label: MessageKey = '内容') => {
      if (!hasAccess()) return;
      if (!text) {
        notify('没有可复制的内容', 'warn');
        return;
      }
      try {
        await writeClipboard(text);
        if (hasAccess()) notify(message('已复制{label}', { label: { text: label } }));
      } catch {
        if (hasAccess()) notify('复制失败', 'warn');
      }
    },
    [hasAccess, notify],
  );

  const handleReveal = ({ id }: ItemSummary) => {
    clearItem();
    if (revealed?.id === id) return;
    void loadSecret(id, (secret) => {
      if (secret.type === 'password') setRevealed({ id, password: secret.password });
    });
  };

  const handleCopyItem = ({ id }: ItemSummary) => {
    if (revealed && revealed.id !== id) clearItem();
    void loadSecret(id, (secret) => {
      if (secret.type === 'password') void copy(secret.password, '密码');
    });
  };

  const handleFavorite = async (summary: ItemSummary) => {
    if (modal.kind === 'none') clearItem();
    setBusy(`favorite:${summary.id}`);
    try {
      const next = await trackWrite(session.toggleFavorite(summary.id));
      if (!hasAccess()) return;
      replaceSummary(next);
      notify(next.favorite ? '已加入收藏' : '已取消收藏');
    } catch (error) {
      if (hasAccess()) notify(errorText(error), 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleRestore = async (summary: ItemSummary) => {
    clearItem();
    setBusy(`restore:${summary.id}`);
    try {
      const next = await trackWrite(session.setDeleted(summary.id, false));
      if (!hasAccess()) return;
      replaceSummary(next);
      notify('已从回收站恢复');
    } catch (error) {
      if (hasAccess()) notify(errorText(error), 'error');
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = (summary: ItemSummary) => {
    hideContent();
    setModal({ kind: 'confirm', id: summary.id, permanent: summary.deleted });
  };

  const handleTagEdit = (summary: ItemSummary) => {
    hideContent();
    setTagError(null);
    setModal({ kind: 'tag', id: summary.id });
  };

  const handleTagSave = async (tag: string) => {
    if (modal.kind !== 'tag') return;
    const previousTag = summaries.find((summary) => summary.id === modal.id)?.tag;
    setTagError(null);
    setBusy('tag');
    try {
      const next = await trackWrite(session.updateSummary(modal.id, { tag }));
      if (!hasAccess()) return;
      replaceSummary(next);
      setArticleDrafts((current) => {
        const draft = current.get(next.id);
        if (!draft || draft.tag !== previousTag) return current;
        return new Map(current).set(next.id, { ...draft, tag: next.tag });
      });
      setModal({ kind: 'none' });
      notify('标签已更新');
    } catch (error) {
      if (hasAccess()) setTagError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const handleRetryCleanup = async () => {
    if (!pendingCleanup) return;
    setBusy('cleanup');
    try {
      await session.retryCleanup(pendingCleanup);
      if (!hasAccess()) return;
      setPendingCleanup(null);
      notify('旧代际已清理');
    } catch (error) {
      if (hasAccess()) notify(message('清理仍未完成：{error}', { error: { text: errorText(error) } }), 'warn');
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
        const { cleanupPending } = await trackWrite(session.permanentDelete(modal.id));
        if (!hasAccess()) return;
        setSummaries((current) => current.filter((item) => item.id !== modal.id));
        if (cleanupPending) notify('条目已移除，历史密文等待清理', 'warn');
        else notify('条目已永久删除');
      } else {
        const next = await trackWrite(session.setDeleted(modal.id, true));
        if (!hasAccess()) return;
        replaceSummary(next);
        notify('条目已移入回收站');
      }
      articleRequest.current += 1;
      setArticleView((current) => current?.id === modal.id ? null : current);
      setArticleDrafts((current) => {
        const next = new Map(current);
        next.delete(modal.id);
        return next;
      });
      setModal({ kind: 'none' });
    } catch (error) {
      if (!hasAccess()) return;
      if (!modal.permanent && error instanceof VaultError && error.code === 'quota_exceeded') {
        setModal({ kind: 'confirm', id: modal.id, permanent: true, quota: true });
        return;
      }
      notify(message('删除失败：{error}', { error: { text: errorText(error) } }), 'error');
    } finally {
      setBusy(null);
      if (summary) setDetailError(null);
    }
  };

  const handleEdit = (summary: ItemSummary) => {
    setEditorError(null);
    void loadSecret(summary.id, (secret) => {
      setDialogSecret({ id: summary.id, secret });
      setModal({ kind: 'editor', mode: 'edit', id: summary.id, initialType: summary.type });
    });
  };

  const handleSave = async (input: ItemInput) => {
    if (modal.kind !== 'editor') return;
    setEditorError(null);
    setBusy('save');
    try {
      if (modal.mode === 'create') {
        const next = await trackWrite(session.createItem(input));
        if (!hasAccess()) return;
        setSummaries((current) => [next, ...current]);
        notify('已加密保存到保险箱');
      } else if (modal.id) {
        const id = modal.id;
        const next = await trackWrite(session.updateItem(id, input));
        if (!hasAccess()) return;
        replaceSummary(next);
        clearItem();
        notify('修改已保存并重新加密');
      }
      if (input.type === 'password' && (modal.mode === 'create' || nav !== 'deleted')) {
        setNav('password');
        setSegment('all');
        setQuery('');
      }
      setModal({ kind: 'none' });
    } catch (error) {
      if (hasAccess()) setEditorError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const closeMobileManagement = (restoreFocus: boolean) => {
    const details = mobileManagement.current;
    if (!details?.open) return;
    details.open = false;
    if (restoreFocus) details.querySelector('summary')?.focus();
  };

  const navigate = (next: NavKey) => {
    if (articleSavePending.current) return;
    closeMobileManagement(next !== 'password' && next !== 'article');
    if (next === nav) return;
    clearItem();
    articleRequest.current += 1;
    setArticleView(null);
    setNav(next);
    setSegment('all');
    setQuery('');
  };

  const openArticle = (id: string) => {
    if (articleSavePending.current) return;
    if (articleView?.kind === 'read' && articleView.id === id) return;
    navigate('article');
    clearItem();
    articleRequest.current += 1;
    setArticleView({ kind: 'read', id, secret: null });
  };

  const decryptArticle = async () => {
    if (articleView?.kind !== 'read' || articleView.secret || articleView.loading) return;
    const { id } = articleView;
    const request = ++articleRequest.current;
    const isCurrent = () => articleRequest.current === request && hasAccess();
    setArticleView({ kind: 'read', id, secret: null, loading: true });
    try {
      const secret = await session.openSecret(id, { cache: false });
      if (!isCurrent()) return;
      if (secret.type !== 'article') throw new VaultError('invalid_envelope', '条目类型错误');
      setArticleView({ kind: 'read', id, secret });
    } catch (error) {
      if (isCurrent()) setArticleView({ kind: 'read', id, secret: null, error: errorText(error) });
    }
  };

  const openArticleEditor = (summary?: ItemSummary, original?: ArticleSecret) => {
    if (articleSavePending.current || loading) return;
    const id = summary?.id ?? null;
    navigate('article');
    clearItem();
    articleRequest.current += 1;
    setArticleSaveError(null);
    setArticleDrafts((current) => {
      if (current.has(id)) return current;
      return new Map(current).set(id, {
        name: summary?.name ?? '',
        tag: summary?.tag ?? '',
        markdown: original ? articleMarkdown(original) : '',
      });
    });
    setArticleView({ kind: 'edit', id, original });
  };

  const changeArticleDraft = useCallback((id: string | null, changes: Partial<ArticleDraft>) => {
    setArticleDrafts((current) => {
      const draft = current.get(id);
      return draft ? new Map(current).set(id, { ...draft, ...changes }) : current;
    });
  }, []);

  const leaveArticleView = () => {
    if (articleSavePending.current) return;
    clearItem();
    articleRequest.current += 1;
    if (articleView?.kind === 'edit' && articleView.id) {
      setArticleView({ kind: 'read', id: articleView.id, secret: articleView.original ?? null });
    } else {
      setArticleView(null);
    }
  };

  const saveArticle = async (input: ArticleInput) => {
    if (articleView?.kind !== 'edit' || articleSavePending.current || busy !== null) return;
    const { id } = articleView;
    articleSavePending.current = true;
    setArticleSaving(true);
    setArticleSaveError(null);
    try {
      const next = await trackWrite(id ? session.updateItem(id, input) : session.createItem(input));
      if (!hasAccess()) return;
      if (id) replaceSummary(next);
      else setSummaries((current) => [next, ...current]);
      setArticleDrafts((current) => {
        const drafts = new Map(current);
        drafts.delete(id);
        return drafts;
      });
      setQuery('');
      setArticleView({
        kind: 'read',
        id: next.id,
        secret: { schema: 1, type: 'article', markdown: input.markdown, blocks: input.blocks },
      });
      notify(id ? '修改已保存并重新加密' : '已加密保存到保险箱');
    } catch (error) {
      if (hasAccess()) setArticleSaveError(errorText(error));
    } finally {
      articleSavePending.current = false;
      setArticleSaving(false);
    }
  };

  const handleHistory = async (summary: ItemSummary) => {
    hideContent();
    const request = ++historyRequest.current;
    const isCurrent = () => historyRequest.current === request && hasAccess();
    setModal({ kind: 'history', id: summary.id });
    setHistoryEntries([]);
    setHistorySelected(null);
    setHistoryError(null);
    setHistoryLoading(true);
    try {
      const entries = await session.listHistory(summary.id);
      if (!isCurrent()) return;
      setHistoryEntries(entries);
      if (entries.length > 0) {
        const view = await session.readHistoryVersion(summary.id, entries[0].version);
        if (isCurrent()) setHistorySelected(view);
      }
    } catch (error) {
      if (isCurrent()) setHistoryError(errorText(error));
    } finally {
      if (isCurrent()) setHistoryLoading(false);
    }
  };

  const handleHistorySelect = async (version: number) => {
    if (modal.kind !== 'history') return;
    const request = ++historyRequest.current;
    const isCurrent = () => historyRequest.current === request && hasAccess();
    const historyId = modal.id;
    setHistorySelected(null);
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const view = await session.readHistoryVersion(historyId, version);
      if (isCurrent()) setHistorySelected(view);
    } catch (error) {
      if (!isCurrent()) return;
      setHistoryError(errorText(error));
      if ((error as { code?: string }).code === 'not_found') {
        try {
          const entries = await session.listHistory(historyId);
          if (!isCurrent()) return;
          setHistoryEntries(entries);
          setHistorySelected(null);
          notify('该历史版本已不存在，已刷新历史记录', 'warn');
        } catch (refreshError) {
          if (isCurrent()) setHistoryError(errorText(refreshError));
        }
      }
    } finally {
      if (isCurrent()) setHistoryLoading(false);
    }
  };

  const handleExport = async (requestedFileName?: string) => {
    if (busy) return;
    const setExportError = modal.kind === 'password' ? setPasswordError : setBackupError;
    setExportError(null);
    setBusy('export');
    try {
      const fileName = requestedFileName ?? defaultBackupFilename();
      if (fileName.length <= 4 || !fileName.toLowerCase().endsWith('.zip') || /[\x00-\x1f<>:"/\\|?*]/.test(fileName)) {
        throw new LocalizedError('请输入有效的 .zip 文件名');
      }

      // The native picker needs the click's user activation.
      const directory = await pickBackupDirectory();
      if (!directory || !hasAccess()) return;

      setProgress('正在读取全部版本…');
      const archive = await session.exportBackup((done, total) => {
        if (hasAccess()) setProgress(message('正在读取版本 {done}/{total}', { done, total }));
      });
      if (!hasAccess()) return;
      setProgress('正在保存备份…');
      const savedFileName = await saveBackupArchive(directory, archive, fileName);
      if (!hasAccess()) return;
      notify(message('已导出加密备份 {fileName}', { fileName: savedFileName }));
    } catch (error) {
      if (!hasAccess()) return;
      const feedback = errorText(error);
      setExportError(feedback);
      notify(feedback, 'error');
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const handleImport = async (archive: File, password: string, targetPassword: string, confirmed: boolean) => {
    setBackupError(null);
    setPendingCleanup(null);
    setBusy('import');
    setProgress('正在校验备份并写入新代际…');
    try {
      const result = await trackWrite(session.importBackup(archive, password, targetPassword, confirmed));
      if (!hasAccess()) return;
      setProgress('正在重新加载保险箱…');
      const reloaded = await reload();
      if (!hasAccess()) return;
      setModal({ kind: 'none' });
      if (reloaded) {
        notify('备份已导入，当前保险箱已被完全覆盖');
      } else {
        notify('备份已导入，但重新加载失败；请刷新页面确认当前数据', 'error');
      }
      if (result.cleanupWarning) notify('导入/改密已生效，但旧数据清理未完成；旧密文可能仍可用旧主密码解密。', 'warn');
      if (result.cleanupGeneration) setPendingCleanup(result.cleanupGeneration);
    } catch (error) {
      if (hasAccess()) setBackupError(errorText(error));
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
      const result = await trackWrite(session.changePassword(current, next, acknowledged, (done, total) => {
        if (hasAccess()) setProgress(message('正在重新加密版本 {done}/{total}', { done, total }));
      }));
      if (!hasAccess()) return;
      setProgress('正在重新加载保险箱…');
      const reloaded = await reload();
      if (!hasAccess()) return;
      setModal({ kind: 'none' });
      if (reloaded) {
        notify('主密码已修改，旧主密码不再解锁当前数据；旧备份仍需旧密码，建议立即导出新备份');
      } else {
        notify('主密码已修改，但重新加载失败；请刷新页面确认当前数据', 'error');
      }
      if (result.cleanupWarning) notify('导入/改密已生效，但旧数据清理未完成；旧密文可能仍可用旧主密码解密。', 'warn');
      if (result.cleanupGeneration) setPendingCleanup(result.cleanupGeneration);
    } catch (error) {
      if (hasAccess()) setPasswordError(errorText(error));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const filtered = useMemo(() => {
    const articleQuery = nav === 'article' ? query.trim().toLowerCase() : '';
    const list = filterItems(summaries, nav, segment, nav === 'article' ? '' : query);
    const matches = articleQuery
      ? list.filter(({ name, tag }) => name.toLowerCase().includes(articleQuery) || tag.toLowerCase().includes(articleQuery))
      : list;
    return matches.sort((left, right) => {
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
  const meta = nav === 'password' || nav === 'article' ? null : PAGE_META[nav];
  const articleWorkspace = nav === 'article';
  const showLockedItems = lockedItems.length > 0 && !articleView && !query && nav !== 'fav' && segment === 'all';
  const primaryWorkspace = meta === null;
  const createLabel = articleWorkspace ? '新建文章' : '新建密码';
  const searchLabel = articleWorkspace ? '搜索文章标题、标签…' : '搜索名称、账号、标签…';
  const createDisabled = loading || articleSaving || articleView?.kind === 'edit';
  const openCreate = () => {
    if (articleSaving || loading) return;
    if (articleWorkspace) {
      if (articleView?.kind !== 'edit') openArticleEditor();
    } else {
      clearItem();
      setEditorError(null);
      setModal({ kind: 'editor', mode: 'create', initialType: 'password' });
    }
  };
  const openItem = (summary: ItemSummary) => {
    if (summary.type === 'article' && !summary.deleted) {
      openArticle(summary.id);
      return;
    }
    clearItem();
    setModal({ kind: 'detail', id: summary.id });
    if (summary.type === 'password') void loadDetail(summary.id);
  };
  const identifyItem = (id: string) => {
    clearItem();
    void readItem(id, () => session.identifyItem(id), (summary) => {
      setLockedItems((current) => current.filter((item) => item.id !== id));
      setSummaries((current) => [summary, ...current]);
      navigate(summary.deleted ? 'deleted' : summary.type);
      setQuery('');
      if (!summary.deleted) openItem(summary);
    });
  };
  const initials = Array.from(identity.show_name || identity.did).slice(0, 2).join('').toUpperCase();

  const detailSummary = modal.kind === 'detail' ? summaries.find((item) => item.id === modal.id) : undefined;
  const detailSecret = dialogSecret && dialogSecret.id === detailSummary?.id ? dialogSecret.secret : null;
  const editorSummary = modal.kind === 'editor' && modal.id ? summaries.find((item) => item.id === modal.id) : undefined;
  const editorSecret = dialogSecret && dialogSecret.id === editorSummary?.id ? dialogSecret.secret : null;
  const historySummary = modal.kind === 'history' ? summaries.find((item) => item.id === modal.id) : undefined;
  const tagSummary = modal.kind === 'tag' ? summaries.find((item) => item.id === modal.id) : undefined;
  const confirmSummary = modal.kind === 'confirm' ? summaries.find((item) => item.id === modal.id) : undefined;
  const articleSummary = articleView?.id ? active.find((item) => item.id === articleView.id) : undefined;

  const navItems = (items: typeof NAV_DEFS, mobile: boolean) => items.map((item) => (
    <button
      key={item.key}
      className={`nav-item ${nav === item.key ? 'active' : ''}`}
      type="button"
      aria-current={nav === item.key ? 'page' : undefined}
      onClick={() => navigate(item.key)}
      disabled={articleSaving}
    >
      <Icon name={item.icon} /><span>{t(mobile ? item.shortLabel : item.label)}</span>
      {mobile ? null : <span className="count">{number.format(counts[item.key])}</span>}
    </button>
  ));
  const managementActions = (
    <>
      <button className="nav-item" type="button" disabled={articleSaving} onClick={() => {
        hideContent();
        setBackupError(null);
        setModal({ kind: 'backup' });
        closeMobileManagement(true);
      }}>
        <Icon name="download" /> {t('备份与恢复')}
      </button>
      <button className="nav-item" type="button" disabled={articleSaving} onClick={() => {
        hideContent();
        setPasswordError(null);
        setModal({ kind: 'password' });
        closeMobileManagement(true);
      }}>
        <Icon name="key" /> {t('修改主密码')}
      </button>
    </>
  );

  const createButton = (position: string) => (
    <button className={`btn primary workspace-create ${position}`} type="button" onClick={openCreate} disabled={createDisabled} aria-label={t(createLabel)}>
      <Icon name="plus" /> <span>{t(createLabel)}</span>
    </button>
  );

  return (
    <>
      <div className="app">
        <aside className="sidebar">
          <div className="logo">
            <img className="logo-mark" src="./secret-box.svg" alt="" />
            <div className="logo-text"><strong>{t('密匣')}</strong><small>{t('加密保险箱')}</small></div>
          </div>
          <p className="nav-label">{t('保险箱')}</p>
          <nav className="nav-list" aria-label={t('保险箱')}>{navItems(NAV_DEFS.slice(0, 2), false)}</nav>
          <div className="nav-sep" />
          <p className="nav-label">{t('管理')}</p>
          <nav className="nav-list" aria-label={t('管理')}>
            {navItems(NAV_DEFS.slice(2), false)}
            {managementActions}
          </nav>
          <div className="side-bottom">
            <div className="secure-box">
              <div className="row"><Icon name="shield" /> {t('保险箱已加密')}</div>
              <p>{t('AES-256-GCM · 数据仅保存在 BuckyOS')}</p>
            </div>
            <button className="lock-btn" type="button" onClick={handleLock}>
              <Icon name="logout" /> {t('立即锁定')}
            </button>
          </div>
        </aside>

        <div className="main-wrap">
          <header className={`topbar${primaryWorkspace ? ' workspace-topbar' : ''}`}>
            <div className="mobile-brand"><img src="./secret-box.svg" alt={t('密匣')} /> <span aria-hidden="true">{t('密匣')}</span></div>
            {primaryWorkspace ? createButton('workspace-create-desktop') : null}
            <div className="search-box">
              <Icon name="search" />
              <input
                type="search"
                value={query}
                onChange={(event) => { clearItem(); setQuery(event.target.value); }}
                placeholder={t(searchLabel)}
                aria-label={t(searchLabel)}
              />
            </div>
            <div className="top-actions">
              {createButton(primaryWorkspace ? 'workspace-create-mobile' : 'management-create')}
              <ExtensionDownload />
              <RepoLink />
              <div className="avatar">{initials || 'S'}</div>
            </div>
          </header>

          <main className="content" aria-label={primaryWorkspace ? t(articleWorkspace ? '加密文章' : '密码库') : undefined}>
            {meta ? (
              <div className="page-head">
                <div><h1>{t(meta.title)}</h1><p>{t(meta.subtitle)}</p></div>
              </div>
            ) : null}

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

            {showLockedItems ? (
              <section className="locked-items" aria-labelledby="locked-items-title">
                <h2 id="locked-items-title">
                  <Icon name="lock" /> {t('待识别条目')} <span className="article-list-count">{number.format(lockedItems.length)}</span>
                </h2>
                <div className="locked-items-list">
                  {lockedItems.map(({ id, updated_at }) => (
                    <button key={id} type="button" onClick={() => identifyItem(id)} disabled={pendingRead === id}>
                      {pendingRead === id ? <i className="spinner" /> : <Icon name="unlock" />}
                      <span>
                        <strong>{t(pendingRead === id ? '正在本地解密…' : '解锁条目')} · <bdi>{id.slice(0, 8)}</bdi></strong>
                        <small>{t('更新于 {time}', { time: formatDateTime(updated_at, locale) })}</small>
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            ) : null}

            {articleWorkspace ? (
              <ArticleWorkspace
                items={filtered}
                count={counts.article}
                loading={loading}
                loadError={loadError}
                onReload={() => void reload()}
                view={articleView}
                summary={articleSummary}
                draft={articleView?.kind === 'edit' ? articleDrafts.get(articleView.id) : undefined}
                saving={articleSaving}
                saveBlocked={busy !== null}
                saveError={articleSaveError}
                onOpen={openArticle}
                onCreate={openCreate}
                onLeave={leaveArticleView}
                onDecrypt={() => void decryptArticle()}
                onHide={hideContent}
                onEdit={openArticleEditor}
                onDraftChange={changeArticleDraft}
                onSave={(input) => void saveArticle(input)}
                onCopy={() => {
                  if (articleSummary) void loadSecret(articleSummary.id, (secret) => {
                    if (secret.type === 'article') void copy(articleMarkdown(secret), '全文');
                  });
                }}
                onDelete={handleDelete}
                onHistory={(summary) => void handleHistory(summary)}
                onFavorite={(summary) => void handleFavorite(summary)}
                onEditTag={handleTagEdit}
              />
            ) : (
              <>
                <div className={nav === 'password' ? 'toolbar password-toolbar' : 'toolbar'}>
                  {nav === 'all' ? (
                  <div className="segment">
                    <button className={segment === 'all' ? 'active' : ''} type="button" aria-pressed={segment === 'all'} onClick={() => { clearItem(); setSegment('all'); }}><Icon name="grid" /> {t('全部')}</button>
                    <button className={segment === 'password' ? 'active t' : ''} type="button" aria-pressed={segment === 'password'} onClick={() => { clearItem(); setSegment('password'); }}><Icon name="key" /> {t('密码')}</button>
                    <button className={segment === 'article' ? 'active v' : ''} type="button" aria-pressed={segment === 'article'} onClick={() => { clearItem(); setSegment('article'); }}><Icon name="file" /> {t('文章')}</button>
                  </div>
                  ) : null}
                  <select className="sort-btn" aria-label={t('排序')} value={sortMode} onChange={(event) => { clearItem(); setSortMode(event.target.value as SortMode); }}>
                    {Object.entries(SORT_LABELS).map(([value, label]) => <option value={value} key={value}>{t(label)}</option>)}
                  </select>
                </div>

                <div className="grid">
              {filtered.length === 0 && !loadError && !showLockedItems ? (
                <div className="empty">
                  <Icon name="search" />
                  <h3>{loading ? t('正在加载…') : t('没有找到匹配的条目')}</h3>
                  <p>{nav === 'deleted' ? t('回收站为空') : t('换个关键词，或新建一个条目')}</p>
                </div>
              ) : (
                filtered.map((summary) => (
                  <ItemCard
                    key={summary.id}
                    summary={summary}
                    secret={revealed?.id === summary.id ? revealed.password : undefined}
                    busy={pendingRead === summary.id}
                    onOpen={() => openItem(summary)}
                    onReveal={() => handleReveal(summary)}
                    onCopy={() => handleCopyItem(summary)}
                    onFavorite={() => void handleFavorite(summary)}
                    onEditTag={() => handleTagEdit(summary)}
                    onRestore={() => void handleRestore(summary)}
                    onPermanentDelete={() => handleDelete(summary)}
                  />
                ))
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
              </>
            )}
          </main>

          <nav className="mobile-nav workspace-mobile-nav" aria-label={t('保险箱')}>
            {navItems(NAV_DEFS.slice(0, 2), true)}
            <details className="mobile-management" ref={mobileManagement} onKeyDown={(event) => {
              if (event.key !== 'Escape' || !event.currentTarget.open) return;
              event.preventDefault();
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary')?.focus();
            }}>
              <summary className={nav === 'password' || nav === 'article' ? '' : 'active'}><Icon name="grid" /><span>{t('管理')}</span></summary>
              <div className="mobile-management-panel">
                {navItems(NAV_DEFS.slice(2), false)}
                {managementActions}
                <button className="nav-item" type="button" onClick={handleLock}>
                  <Icon name="logout" /> {t('立即锁定')}
                </button>
              </div>
            </details>
          </nav>
          {articleView?.kind !== 'edit' ? (
            <button className="fab" type="button" onClick={openCreate} aria-label={t(createLabel)} disabled={createDisabled}>
              <Icon name="plus" />
            </button>
          ) : null}
        </div>
      </div>

      <ModalLock.Provider value={handleLock}>
      <ModalFeedback.Provider value={<ToastHost toasts={toasts} />}>
      {detailSummary ? (
        <ItemDetailDialog
          key={detailSummary.id}
          summary={detailSummary}
          secret={detailSecret}
          loading={pendingRead === detailSummary.id}
          error={detailError?.id === detailSummary.id ? t(detailError.message) : null}
          onClose={() => {
            clearItem();
            setModal({ kind: 'none' });
          }}
          onDecrypt={() => void loadDetail(detailSummary.id)}
          onHideSecret={clearItem}
          onEdit={() => void handleEdit(detailSummary)}
          onDelete={() => handleDelete(detailSummary)}
          onHistory={() => void handleHistory(detailSummary)}
          onFavorite={() => void handleFavorite(detailSummary)}
          onEditTag={() => handleTagEdit(detailSummary)}
          onCopyText={(text, label) => void loadSecret(detailSummary.id, () => void copy(text, label))}
          onCopyPassword={() => handleCopyItem(detailSummary)}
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
          onClose={() => { clearItem(); setModal({ kind: 'none' }); setEditorError(null); }}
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
          onClose={() => {
            historyRequest.current += 1;
            setModal({ kind: 'none' });
            setHistoryEntries([]);
            setHistorySelected(null);
          }}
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
          key={`${modal.id}:${modal.permanent ? 'permanent' : 'trash'}`}
          title={modal.permanent ? t('永久删除条目') : t('移入回收站')}
          message={
            modal.permanent
              ? <>
                {modal.quota && <p>{t('存储空间不足，无法移入回收站。')}</p>}
                {t('永久删除“{name}”及其历史版本？此操作无法撤销。', { name: confirmSummary.name })}
              </>
              : t('将“{name}”移入回收站？历史版本会保留，可随时恢复。', { name: confirmSummary.name })
          }
          confirmLabel={modal.permanent ? t('永久删除') : t('移入回收站')}
          danger
          busy={busy === 'delete'}
          onCancel={() => setModal({ kind: 'none' })}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}

      </ModalFeedback.Provider>
      </ModalLock.Provider>
      {modal.kind === 'none' ? <ToastHost toasts={toasts} /> : null}
    </>
  );
}

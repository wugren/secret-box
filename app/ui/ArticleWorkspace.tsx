import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { LocalizedText } from '../i18n/catalog';
import { useLocale } from '../i18n/LocaleProvider';
import { relativeTime } from '../vault/format';
import type { ArticleInput, ArticleSecret, ItemSummary } from '../../shared/vault/types';
import { ArticleBody } from './ArticleBody';
import { ArticleEditor } from './ArticleEditor';
import { articleMarkdown, hasArticleContent } from './article-markdown';
import { Icon } from './Icons';
import { Modal } from './Modal';

export type ArticleView =
  | { kind: 'read'; id: string; secret: ArticleSecret | null; loading?: boolean; error?: LocalizedText }
  | { kind: 'edit'; id: string | null; original?: ArticleSecret };

export interface ArticleDraft {
  name: string;
  tag: string;
  markdown: string;
}

interface WorkspaceProps {
  items: ItemSummary[];
  count: number;
  loading: boolean;
  loadError: LocalizedText | null;
  onReload: () => void;
  view: ArticleView | null;
  summary?: ItemSummary;
  draft?: ArticleDraft;
  saving: boolean;
  saveBlocked: boolean;
  saveError: LocalizedText | null;
  onOpen: (id: string) => void;
  onCreate: () => void;
  onLeave: () => void;
  onDecrypt: () => void;
  onHide: () => void;
  onEdit: (summary: ItemSummary, article: ArticleSecret) => void;
  onDraftChange: (id: string | null, changes: Partial<ArticleDraft>) => void;
  onSave: (input: ArticleInput) => void;
  onCopy: (text: string) => void;
  onDelete: (summary: ItemSummary) => void;
  onHistory: (summary: ItemSummary) => void;
  onFavorite: (summary: ItemSummary) => void;
  onEditTag: (summary: ItemSummary) => void;
}

export function ArticleWorkspace(props: WorkspaceProps) {
  const { locale, t } = useLocale();
  const { view, summary, saving, onLeave } = props;
  const [drawer, setDrawer] = useState(false);
  const [fontSize, setFontSize] = useState(15);
  const listTitle = t('文章列表');
  const listCount = props.count.toLocaleString(locale);
  const paneRef = useRef<HTMLElement>(null);
  const article = view?.kind === 'read' ? view.secret : null;
  const readable = article !== null;
  const paneKey = view ? `${view.kind}:${view.id ?? ''}` : 'empty';
  const previousPane = useRef('empty');
  const previousReadable = useRef(false);

  useLayoutEffect(() => {
    const pane = paneRef.current;
    const changedPane = previousPane.current !== paneKey;
    const changedDisclosure = previousReadable.current !== readable;
    previousPane.current = paneKey;
    previousReadable.current = readable;
    if (changedPane) {
      pane?.querySelector<HTMLElement>('[data-pane-focus]')?.focus();
    } else if (changedDisclosure && document.activeElement === document.body) {
      pane?.querySelector<HTMLElement>('[data-reader-focus]')?.focus();
    }
  }, [paneKey, readable]);

  useEffect(() => {
    const desktop = window.matchMedia('(width > 900px)');
    const closeOnDesktop = (event: MediaQueryListEvent) => {
      if (event.matches) setDrawer(false);
    };
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, []);

  const list = (
    <>
      {props.loading ? <p className="article-list-status" role="status">{t('正在加载…')}</p> : null}
      {!props.loading && !props.loadError && props.items.length === 0 ? (
        <p className="article-list-status">{t('没有找到匹配的条目')}</p>
      ) : null}
      {props.items.map((item) => (
        <button
          key={item.id}
          type="button"
          className="article-list-item"
          aria-current={view?.id === item.id ? 'true' : undefined}
          disabled={saving}
          onClick={() => {
            setDrawer(false);
            props.onOpen(item.id);
          }}
        >
          <span className="article-list-icon"><Icon name="file" /></span>
          <span className="article-list-label">
            <strong dir="auto">{item.name}</strong>
            <small><bdi>{item.tag}</bdi> · {relativeTime(item.updated_at, locale)}</small>
          </span>
          <Icon name="chev" className="article-list-chevron" />
        </button>
      ))}
    </>
  );

  return (
    <div className="article-workspace" onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || drawer || saving || !view) return;
      event.preventDefault();
      onLeave();
    }}>
      <button className="btn ghost article-list-toggle" type="button" aria-haspopup="dialog" aria-expanded={drawer} onClick={() => setDrawer(true)} disabled={saving}>
        <Icon name="file" /> {listTitle} <span className="article-list-count">{listCount}</span>
        <Icon name="chev" className="article-list-chevron" />
      </button>
      <aside className="article-list" aria-label={listTitle}>
        <h2>{listTitle} <span className="article-list-count">{listCount}</span></h2>
        <div className="article-list-items">{list}</div>
      </aside>
      {drawer ? (
        <Modal title={listTitle} titleCount={listCount} drawer onClose={() => setDrawer(false)}>
          <div className="article-list-items">
            {props.loadError ? (
              <div className="notice error" role="alert">
                <p>{t(props.loadError)}</p>
                <button className="btn ghost" type="button" onClick={props.onReload}>{t('重试')}</button>
              </div>
            ) : list}
          </div>
        </Modal>
      ) : null}
      <section className="article-pane" ref={paneRef} aria-label={t('加密文章')}>
        {view?.kind === 'edit' && props.draft ? (
          <ArticleComposer
            key={paneKey}
            id={view.id}
            original={view.original}
            draft={props.draft}
            saving={saving}
            saveBlocked={props.saveBlocked}
            saveError={props.saveError}
            onDraftChange={props.onDraftChange}
            onSave={props.onSave}
            onLeave={onLeave}
          />
        ) : view?.kind === 'read' && summary ? (
          <>
            <header className="article-pane-head">
              <div className="detail-head-icon article-head-icon"><Icon name="file" /></div>
              <div className="grow">
                <h2 data-pane-focus tabIndex={-1} dir="auto">{summary.name}</h2>
                <p><bdi>{summary.tag}</bdi> · {t('更新于 {time}', { time: relativeTime(summary.updated_at, locale) })}</p>
              </div>
              <button className="icon-btn" type="button" onClick={onLeave} aria-label={t('关闭')}><Icon name="x" /></button>
            </header>
            <div className="article-item-actions">
              <button className="btn ghost" type="button" onClick={() => props.onFavorite(summary)} aria-pressed={summary.favorite}><Icon name="star" /> {t(summary.favorite ? '已收藏' : '收藏')}</button>
              <button className="btn ghost" type="button" onClick={() => props.onHistory(summary)}><Icon name="history" /> {t('历史记录')}</button>
              <button className="btn ghost" type="button" onClick={() => props.onEditTag(summary)}><Icon name="tag" /> {t('编辑标签')}</button>
            </div>
            {article ? (
              <ArticleReader key={summary.id} article={article} fontSize={fontSize} setFontSize={setFontSize} onHide={props.onHide} />
            ) : (
              <div className="encrypted-hero article-encrypted">
                <div className="decrypt-ring"><Icon name="lock" /></div>
                <h3>{t('此文章仍处于加密状态')}</h3>
                {view.error ? <p className="notice error" role="alert">{t(view.error)}</p> : null}
                <button className="btn violet" data-reader-focus type="button" onClick={props.onDecrypt} disabled={view.loading}>
                  {view.loading ? <i className="spinner" /> : <Icon name="unlock" />}
                  {t(view.loading ? '正在本地解密…' : '解密并阅读')}
                </button>
              </div>
            )}
            <footer className="article-pane-actions">
              <button className="btn danger" type="button" onClick={() => props.onDelete(summary)}><Icon name="trash" /> {t('删除')}</button>
              {article ? (
                <>
                  <button className="btn ghost" type="button" onClick={() => props.onEdit(summary, article)}><Icon name="edit" /> {t('编辑文章')}</button>
                  <button className="btn primary" type="button" onClick={() => props.onCopy(articleMarkdown(article))}><Icon name="copy" /> {t('复制全文')}</button>
                </>
              ) : null}
            </footer>
          </>
        ) : (
          <div className="article-pane-empty">
            <div className="article-empty-icon"><Icon name="file" /></div>
            <h2 data-pane-focus tabIndex={-1}>{t('选择一篇文章阅读')}</h2>
            <button className="btn primary" type="button" onClick={props.onCreate}><Icon name="plus" /> {t('新建文章')}</button>
          </div>
        )}
      </section>
    </div>
  );
}

function ArticleReader({ article, fontSize, setFontSize, onHide }: {
  article: ArticleSecret;
  fontSize: number;
  setFontSize: (size: number) => void;
  onHide: () => void;
}) {
  const { t } = useLocale();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [progress, setProgress] = useState(0);

  const measure = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const max = element.scrollHeight - element.clientHeight;
    setProgress(max > 0 ? Math.max(0, Math.min(100, Math.round(element.scrollTop / max * 100))) : 100);
  }, []);

  useLayoutEffect(() => {
    const viewport = scroller.current;
    const body = content.current;
    if (!viewport || !body) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(body);
    return () => observer.disconnect();
  }, [measure]);

  return (
    <>
      <progress className="article-progress" max={100} value={progress} aria-label={t('阅读进度')} />
      <div className="article-reader-toolbar">
        <button className="btn ghost" data-reader-focus type="button" onClick={onHide}><Icon name="lock" /> {t('隐藏内容')}</button>
        <div className="article-font-controls">
          <button className="icon-btn" type="button" disabled={fontSize === 12} onClick={() => setFontSize(fontSize - 1)} aria-label={t('缩小字号')}>A−</button>
          <span dir="ltr">{fontSize}px</span>
          <button className="icon-btn" type="button" disabled={fontSize === 22} onClick={() => setFontSize(fontSize + 1)} aria-label={t('放大字号')}>A+</button>
        </div>
      </div>
      <div className="article-scroll" ref={scroller} onScroll={measure} tabIndex={0} aria-label={t('正文内容')} role="region" style={{ fontSize }}>
        <div ref={content}><ArticleBody article={article} /></div>
      </div>
    </>
  );
}

function ArticleComposer({ id, original, draft, saving, saveBlocked, saveError, onDraftChange, onSave, onLeave }: {
  id: string | null;
  original?: ArticleSecret;
  draft: ArticleDraft;
} & Pick<WorkspaceProps, 'saving' | 'saveBlocked' | 'saveError' | 'onDraftChange' | 'onSave' | 'onLeave'>) {
  const { t } = useLocale();
  const [error, setError] = useState<LocalizedText | null>(null);
  const changeBody = useCallback((markdown: string) => onDraftChange(id, { markdown }), [id, onDraftChange]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (saving || saveBlocked) return;
    const unchanged = original !== undefined && draft.markdown === articleMarkdown(original);
    if (!draft.name.trim()) {
      setError('请填写名称');
      return;
    }
    if (!unchanged && !hasArticleContent(draft.markdown)) {
      setError('请填写文章正文');
      return;
    }
    setError(null);
    onSave({
      type: 'article',
      name: draft.name,
      tag: draft.tag,
      markdown: unchanged ? original.markdown : draft.markdown,
      blocks: unchanged ? original.blocks : [{ type: 'paragraph', text: draft.markdown }],
    });
  };

  const displayError = error ?? saveError;
  return (
    <form className="article-composer" aria-label={t(id ? '编辑文章' : '新建文章')} onSubmit={submit} autoComplete="off">
      <header className="article-composer-head">
        <button className="btn ghost" type="button" onClick={onLeave} disabled={saving}>
          <Icon name="chev" className="article-back-chevron" /> {t('返回')}
        </button>
        <input
          className="form-input article-title-input"
          aria-label={t('文章标题')}
          placeholder={t('文章标题')}
          data-pane-focus
          dir="auto"
          value={draft.name}
          disabled={saving}
          onChange={(event) => onDraftChange(id, { name: event.target.value })}
        />
        <input
          className="form-input article-tag-input"
          aria-label={t('标签')}
          placeholder={t('标签')}
          dir="auto"
          value={draft.tag}
          disabled={saving}
          onChange={(event) => onDraftChange(id, { tag: event.target.value })}
        />
        <button className="btn primary" type="submit" disabled={saving || saveBlocked}>
          {saving ? <i className="spinner" /> : <Icon name="shield" />} {t('加密并保存')}
        </button>
      </header>
      <div className="article-composer-body">
        {displayError ? <p className="notice error" role="alert">{t(displayError)}</p> : null}
        <ArticleEditor value={draft.markdown} onChange={changeBody} disabled={saving} />
      </div>
      <footer className="article-composer-status">
        <span>{t('字数 {count}', { count: Array.from(draft.markdown.replace(/\s/g, '')).length })}</span>
        <span>{t('草稿保留至锁定')}</span>
      </footer>
    </form>
  );
}

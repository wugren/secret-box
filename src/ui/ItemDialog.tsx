import { useLocale } from '../i18n/LocaleProvider';
import { errorText } from '../i18n/catalog';
import type { LocalizedText, MessageKey } from '../i18n/catalog';
import { useState } from 'react';
import type { FormEvent } from 'react';
import type {
  ArticleSecret,
  ContentBlock,
  ItemInput,
  ItemSecret,
  ItemSummary,
  ItemType,
  PasswordSecret,
} from '../vault/types';
import {
  badgeFor,
  gradientFor,
  parseArticleText,
  passwordStrength,
  relativeTime,
  serializeArticleBlocks,
} from '../vault/format';
import { Modal } from './Modal';
import { Icon } from './Icons';

export function ArticleBody({ blocks }: { blocks: ContentBlock[] }) {
  return (
    <div className="article-body">
      {blocks.map((block, index) => {
        if (block.type === 'heading') return <h3 key={index} dir="auto">{block.text}</h3>;
        if (block.type === 'quote') return <blockquote key={index}><bdi>{block.text}</bdi></blockquote>;
        if (block.type === 'code') return <div className="code" key={index}>{block.text}</div>;
        if (block.type === 'list') {
          return (
            <ul key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}><bdi>{item}</bdi></li>
              ))}
            </ul>
          );
        }
        return <p key={index} dir="auto">{block.text}</p>;
      })}
    </div>
  );
}

interface DetailProps {
  summary: ItemSummary;
  secret: ItemSecret | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onDecrypt: () => void;
  onHideSecret: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onHistory: () => void;
  onFavorite: () => void;
  onEditTag: () => void;
  onCopyText: (text: string, label?: MessageKey) => void;
  onCopyPassword: (password: string) => void;
}

export function ItemDetailDialog({
  summary,
  secret,
  loading,
  error,
  onClose,
  onDecrypt,
  onHideSecret,
  onEdit,
  onDelete,
  onHistory,
  onFavorite,
  onEditTag,
  onCopyText,
  onCopyPassword,
}: DetailProps) {
  const { locale, t } = useLocale();
  const password = secret?.type === 'password' ? (secret as PasswordSecret) : null;
  const article = secret?.type === 'article' ? (secret as ArticleSecret) : null;
  const strength = passwordStrength(password?.password ?? '');

  return (
    <Modal
      title={summary.name}
      subtitle={`${t(summary.type === 'password' ? '密码条目' : '加密文章')} · ${t('更新于 {time}', { time: relativeTime(summary.updated_at, locale) })}`}
      icon={
        summary.type === 'password' ? (
          <div className="detail-head-icon" style={{ background: gradientFor(summary.name) }}>
            {badgeFor(summary.name)}
          </div>
        ) : (
          <div className="detail-head-icon" style={{ background: 'linear-gradient(145deg,#8b6bc7,#6f4fae)' }}>
            <Icon name="file" />
          </div>
        )
      }
      wide={summary.type === 'article'}
      onClose={onClose}
      footer={
        <>
          <button className="btn danger" type="button" onClick={onDelete}>
            <Icon name="trash" /> {t('删除')}
          </button>
          <button className="btn ghost" type="button" onClick={onEdit}>
            <Icon name="edit" /> {t('编辑')}
          </button>
          <button
            className="btn primary"
            type="button"
            disabled={!secret}
            onClick={copyHandler(summary, article, onCopyText, onCopyPassword, password)}
          >
            <Icon name="copy" /> {t(summary.type === 'article' ? '复制全文' : '复制密码')}
          </button>
        </>
      }
    >
      <div className="detail-actions">
        <button className={`btn ghost ${summary.favorite ? 'active' : ''}`} type="button" onClick={onFavorite}>
          <Icon name="star" /> {summary.favorite ? t('已收藏') : t('收藏')}
        </button>
        <button className="btn ghost" type="button" onClick={onHistory}>
          <Icon name="history" /> {t('历史记录')}
        </button>
        <button className="btn ghost" type="button" onClick={onEditTag}>
          <Icon name="tag" /> {t('编辑标签')}
        </button>
      </div>

      {error ? <div className="notice error" style={{ marginBottom: 16 }}>{error}</div> : null}

      {loading && !secret ? (
        <div className="note-box">{t('正在本地解密…')}</div>
      ) : summary.type === 'password' ? (
        password ? (
          <>
            <div className="field">
              <label>{t('账号 / 用户名')}</label>
              <div className="field-value">
                <span className="val" dir="auto">{summary.account || '—'}</span>
                <button className="icon-btn" type="button" onClick={() => onCopyText(summary.account)} aria-label={t('复制账号')}>
                  <Icon name="copy" />
                </button>
              </div>
            </div>
            <div className="field">
              <label>{t('密码')}</label>
              <div className="field-value">
                <span className="val mono" dir="auto">{password.password}</span>
                <button className="icon-btn" type="button" onClick={() => onCopyPassword(password.password)} aria-label={t('复制密码')}>
                  <Icon name="copy" />
                </button>
              </div>
            </div>
            <div className="strength">
              <div className="strength-top">
                <span>{t('密码强度')}</span>
                <b>{t(strength.label)}</b>
              </div>
              <div className="strength-bar">
                <i style={{ width: `${strength.score}%` }} />
              </div>
            </div>
            <div className="field">
              <label>{t('关联网站')}</label>
              <div className="field-value">
                <span className="val" dir="auto">{password.url || '—'}</span>
                {password.url ? (
                  <button className="icon-btn" type="button" onClick={() => onCopyText(password.url)} aria-label={t('复制网站')}>
                    <Icon name="copy" />
                  </button>
                ) : null}
              </div>
            </div>
            <div className="field">
              <label>{t('标签')}</label>
              <div className="field-value">
                <span className="tag teal"><Icon name="tag" /> <bdi>{summary.tag}</bdi></span>
              </div>
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>{t('备注')}</label>
              <div className="note-box" dir="auto">{password.note || t('暂无备注')}</div>
            </div>
          </>
        ) : (
          <div className="note-box">{t('条目已解密失败或暂不可读。')}</div>
        )
      ) : article ? (
        <>
          <div className="decrypted-bar">
            <Icon name="shield" /> {t('已在本地安全解密')}
            <button type="button" onClick={onHideSecret}>
              <Icon name="lock" /> {t('隐藏内容')}
            </button>
          </div>
          <ArticleBody blocks={article.blocks} />
        </>
      ) : (
        <div className="encrypted-hero">
          <div className="cipher-block">
            U2FsdGVkX1+ENCRYPTED-CONTENT-ONLY-ON-DEVICE-0x7f3a9c2e1b8d4a6f5e0c9d8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0
          </div>
          <div className={`decrypt-ring ${loading ? 'pulse' : ''}`}>
            <Icon name="lock" />
          </div>
          <h3>{t('此文章仍处于加密状态')}</h3>
          <p>{t('内容使用你的数据密钥加密，解密只在本地完成')}</p>
          <button className="btn violet" type="button" onClick={onDecrypt} disabled={loading}>
            {loading ? <i className="spinner" /> : <Icon name="unlock" />} {t('解密并阅读')}
          </button>
        </div>
      )}
    </Modal>
  );
}

function copyHandler(
  summary: ItemSummary,
  article: ArticleSecret | null,
  onCopyText: (text: string, label?: MessageKey) => void,
  onCopyPassword: (password: string) => void,
  password: PasswordSecret | null,
): () => void {
  if (summary.type === 'article') {
    return () => {
      if (!article) return;
      const text = article.blocks
        .map((block) => (block.type === 'list' ? block.items.join('\n') : block.text))
        .join('\n\n');
      onCopyText(text, '全文');
    };
  }
  return () => {
    if (password) onCopyPassword(password.password);
  };
}

interface EditorProps {
  mode: 'create' | 'edit';
  initialType: ItemType;
  summary?: ItemSummary;
  secret?: ItemSecret | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: ItemInput) => Promise<void>;
}

export function ItemEditorDialog({
  mode,
  initialType,
  summary,
  secret,
  busy,
  error,
  onClose,
  onSubmit,
}: EditorProps) {
  const { t } = useLocale();
  const [type, setType] = useState<ItemType>(summary?.type ?? initialType);
  const [name, setName] = useState(summary?.name ?? '');
  const [account, setAccount] = useState(summary?.account ?? '');
  const [password, setPassword] = useState(secret?.type === 'password' ? secret.password : '');
  const [url, setUrl] = useState(secret?.type === 'password' ? secret.url : '');
  const [editedTag, setEditedTag] = useState<string>();
  const tag = editedTag ?? summary?.tag ?? t('工作');
  const [note, setNote] = useState(secret?.type === 'password' ? secret.note : '');
  const [content, setContent] = useState(
    secret?.type === 'article' ? serializeArticleBlocks(secret.blocks) : '',
  );
  const [visible, setVisible] = useState(false);
  const [localError, setLocalError] = useState<LocalizedText | null>(null);
  const strength = passwordStrength(password);
  const secretMissing = mode === 'edit' && !secret;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setLocalError(null);
    if (!name.trim()) {
      setLocalError('请填写名称');
      return;
    }
    if (type === 'password' && !password) {
      setLocalError('请填写密码');
      return;
    }
    if (type === 'article' && !content.trim()) {
      setLocalError('请填写文章正文');
      return;
    }
    const input: ItemInput =
      type === 'password'
        ? { type, name, account, password, url, tag, note }
        : { type, name, tag, blocks: parseArticleText(content) };
    if (type === 'article' && input.type === 'article' && input.blocks.length === 0) {
      setLocalError('文章正文不能为空');
      return;
    }
    try {
      await onSubmit(input);
    } catch (err) {
      setLocalError(errorText(err));
    }
  };

  return (
    <Modal
      title={mode === 'create' ? t('新建条目') : t('编辑条目')}
      subtitle={mode === 'create' ? t('选择类型并填写信息') : summary?.name}
      icon={
        <div className="detail-head-icon" style={{ background: 'linear-gradient(145deg,#4a6fe3,#3a5fd0)' }}>
          <Icon name={mode === 'create' ? 'plus' : 'edit'} />
        </div>
      }
      wide
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onClose} disabled={busy}>
            {t('取消')}
          </button>
          <button className="btn primary" type="submit" form="item-editor" disabled={busy || secretMissing}>
            {busy ? <i className="spinner" /> : <Icon name="shield" />} {t('加密并保存')}
          </button>
        </>
      }
    >
      {error || localError ? <div className="notice error" style={{ marginBottom: 16 }}>{error ?? (localError && t(localError))}</div> : null}
      {secretMissing ? <div className="note-box" style={{ marginBottom: 16 }}>{t('正在读取条目内容…')}</div> : null}
      <form id="item-editor" onSubmit={submit}>
        {mode === 'create' ? (
          <div className="type-picker">
            <button
              className={`type-card ${type === 'password' ? 'on' : ''}`}
              type="button"
              onClick={() => setType('password')}
            >
              <div className="ic"><Icon name="key" /></div>
              <strong>{t('密码')}</strong>
              <span>{t('账号、口令与访问凭据')}</span>
            </button>
            <button
              className={`type-card v ${type === 'article' ? 'on' : ''}`}
              type="button"
              onClick={() => setType('article')}
            >
              <div className="ic"><Icon name="file" /></div>
              <strong>{t('加密文章')}</strong>
              <span>{t('私密笔记与文档内容')}</span>
            </button>
          </div>
        ) : null}

        <div className="form-row">
          <div className="field">
            <label>{type === 'password' ? t('服务 / 名称') : t('文章标题')}</label>
            <input className="form-input" dir="auto" value={name} onChange={(event) => setName(event.target.value)} placeholder={t('如 GitHub')} />
          </div>
          <div className="field">
            <label>{t('标签')}</label>
            <input className="form-input" dir="auto" value={tag} onChange={(event) => setEditedTag(event.target.value)} placeholder={t('工作 / 生活 / 技术')} />
          </div>
        </div>

        {type === 'password' ? (
          <>
            <div className="form-row">
              <div className="field">
                <label>{t('账号')}</label>
                <input className="form-input" dir="auto" value={account} onChange={(event) => setAccount(event.target.value)} placeholder="name@example.com" />
              </div>
              <div className="field">
                <label>{t('关联网站')}</label>
                <input className="form-input" dir="auto" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="example.com" />
              </div>
            </div>
            <div className="field">
              <label>{t('密码')}</label>
              <div className="input-wrap">
                <Icon name="key" />
                <input
                  className="form-input"
                  style={{ border: 0, background: 'transparent', paddingLeft: 0 }}
                  type={visible ? 'text' : 'password'}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder={t('输入密码')}
                />
                <button className="icon-btn" type="button" onClick={() => setVisible((value) => !value)} aria-label={t('显示密码')}>
                  <Icon name={visible ? 'eyeoff' : 'eye'} />
                </button>
              </div>
            </div>
            <div className="strength">
              <div className="strength-top"><span>{t('密码强度')}</span><b>{t(strength.label)}</b></div>
              <div className="strength-bar"><i style={{ width: `${strength.score}%` }} /></div>
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>{t('备注')}</label>
              <textarea className="form-input" dir="auto" value={note} onChange={(event) => setNote(event.target.value)} placeholder={t('补充说明（同样会被加密）')} />
            </div>
          </>
        ) : (
          <div className="field" style={{ marginBottom: 0 }}>
            <label>{t('正文内容')}</label>
            <textarea
              className="form-input"
              dir="auto"
              style={{ height: 220 }}
              value={content}
              onChange={(event) => setContent(event.target.value)}
              placeholder={t('支持简单格式：\n# 标题\n> 引用\n- 列表项\n```代码```\n\n段落之间用空行分隔')}
            />
            <div className="form-hint">{t('保存后将立即使用数据密钥加密，仅在本机解密')}</div>
          </div>
        )}
      </form>
    </Modal>
  );
}

export function TagEditDialog({
  summary,
  busy,
  error,
  onClose,
  onSave,
}: {
  summary: ItemSummary;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (tag: string) => Promise<void>;
}) {
  const { t } = useLocale();
  const [tag, setTag] = useState(summary.tag);
  const [localError, setLocalError] = useState<LocalizedText | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setLocalError(null);
    if (!tag.trim()) {
      setLocalError('标签不能为空');
      return;
    }
    try {
      await onSave(tag.trim());
    } catch (err) {
      setLocalError(errorText(err));
    }
  };

  return (
    <Modal
      title={t('编辑标签')}
      subtitle={summary.name}
      icon={
        <div className="detail-head-icon" style={{ background: 'linear-gradient(145deg,#8b6bc7,#6f4fae)' }}>
          <Icon name="tag" />
        </div>
      }
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onClose} disabled={busy}>{t('取消')}</button>
          <button className="btn primary" type="submit" form="tag-editor" disabled={busy}>
            {busy ? <i className="spinner" /> : <Icon name="check" />} {t('保存标签')}
          </button>
        </>
      }
    >
      {error || localError ? <div className="notice error" style={{ marginBottom: 16 }}>{error ?? (localError && t(localError))}</div> : null}
      <form id="tag-editor" onSubmit={submit}>
        <div className="field" style={{ marginBottom: 0 }}>
          <label>{t('标签')}</label>
          <input
            className="form-input"
            dir="auto"
            value={tag}
            onChange={(event) => setTag(event.target.value)}
            placeholder={t('工作 / 生活 / 技术')}
            autoFocus
          />
          <div className="form-hint">{t('只修改摘要标签，不会解密密码或正文。')}</div>
        </div>
      </form>
    </Modal>
  );
}

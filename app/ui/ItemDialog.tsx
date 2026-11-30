import { useLocale } from '../i18n/LocaleProvider';
import { errorText } from '../i18n/catalog';
import type { LocalizedText, MessageKey } from '../i18n/catalog';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  ArticleSecret,
  ItemInput,
  ItemSecret,
  ItemSummary,
  ItemType,
  PasswordSecret,
} from '../../shared/vault/types';
import {
  badgeFor,
  gradientFor,
  passwordStrength,
  relativeTime,
} from '../vault/format';
import { ArticleBody } from './ArticleBody';
import { ArticleEditor } from './ArticleEditor';
import { articleMarkdown, hasArticleContent } from './article-markdown';
import { Modal } from './Modal';
import { Icon } from './Icons';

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
  const [passwordVisible, setPasswordVisible] = useState(false);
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
      centered={summary.type === 'password'}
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
                <span className="val mono credential-value" dir="auto">{passwordVisible ? password.password : '••••••••••••'}</span>
                <button
                  className="icon-btn"
                  type="button"
                  onClick={() => setPasswordVisible((visible) => !visible)}
                  aria-label={t(passwordVisible ? '隐藏密码' : '显示密码')}
                >
                  <Icon name={passwordVisible ? 'eyeoff' : 'eye'} />
                </button>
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
          <div className="note-box">
            <p>{t('条目已解密失败或暂不可读。')}</p>
            <button className="btn ghost" type="button" onClick={onDecrypt}>{t('重试')}</button>
          </div>
        )
      ) : article ? (
        <>
          <div className="decrypted-bar">
            <Icon name="shield" /> {t('已在本地安全解密')}
            <button type="button" onClick={onHideSecret}>
              <Icon name="lock" /> {t('隐藏内容')}
            </button>
          </div>
          <ArticleBody article={article} />
        </>
      ) : (
        <div className="encrypted-hero">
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
      const text = article.markdown ?? article.blocks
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
  const type = summary?.type ?? initialType;
  const [name, setName] = useState(summary?.name ?? '');
  const [account, setAccount] = useState(summary?.account ?? '');
  const [password, setPassword] = useState(secret?.type === 'password' ? secret.password : '');
  const [url, setUrl] = useState(secret?.type === 'password' ? secret.url : '');
  const [editedTag, setEditedTag] = useState<string>();
  const tag = editedTag ?? summary?.tag ?? t('工作');
  const [note, setNote] = useState(secret?.type === 'password' ? secret.note : '');
  const [initialContent] = useState(() => secret?.type === 'article' ? articleMarkdown(secret) : '');
  const [content, setContent] = useState(initialContent);
  const [visible, setVisible] = useState(false);
  const fieldId = useId();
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
    let input: ItemInput;
    if (type === 'password') {
      input = { type, name, account, password, url, tag, note };
    } else if (secret?.type === 'article' && content === initialContent) {
      input = { type, name, tag, blocks: secret.blocks, markdown: secret.markdown };
    } else {
      if (!hasArticleContent(content)) {
        setLocalError('请填写文章正文');
        return;
      }
      input = { type, name, tag, markdown: content, blocks: [{ type: 'paragraph', text: content }] };
    }
    try {
      await onSubmit(input);
    } catch (err) {
      setLocalError(errorText(err));
    }
  };

  const tagField = (
    <div className="field">
      <label htmlFor={`${fieldId}-tag`}>{t('标签')}</label>
      <input id={`${fieldId}-tag`} className="form-input" dir="auto" value={tag} onChange={(event) => setEditedTag(event.target.value)} placeholder={t('工作 / 生活 / 技术')} />
    </div>
  );
  const editingPassword = mode === 'edit' && type === 'password';

  return (
    <Modal
      title={t(mode === 'create' ? '新建密码' : type === 'password' ? '编辑密码' : '编辑文章')}
      subtitle={summary?.name}
      icon={
        <div className="detail-head-icon" style={{ background: 'linear-gradient(145deg,#4a6fe3,#3a5fd0)' }}>
          <Icon name={mode === 'create' ? 'key' : 'edit'} />
        </div>
      }
      wide={type === 'article'}
      centered={type === 'password'}
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onClose} disabled={busy}>
            {t('取消')}
          </button>
          <button className="btn primary" type="submit" form="item-editor" disabled={busy || secretMissing}>
            {busy ? <i className="spinner" /> : <Icon name={editingPassword ? 'check' : 'shield'} />}
            {t(editingPassword ? '保存修改' : '加密并保存')}
          </button>
        </>
      }
    >
      {error || localError ? <div className="notice error" style={{ marginBottom: 16 }}>{error ?? (localError && t(localError))}</div> : null}
      {secretMissing ? <div className="note-box" style={{ marginBottom: 16 }}>{t('正在读取条目内容…')}</div> : null}
      <form id="item-editor" onSubmit={submit}>
        <div className="form-row">
          <div className="field">
            <label htmlFor={`${fieldId}-name`}>{type === 'password' ? t('服务 / 名称') : t('文章标题')}</label>
            <input id={`${fieldId}-name`} className="form-input" dir="auto" value={name} onChange={(event) => setName(event.target.value)} placeholder={type === 'password' ? t('如 GitHub') : undefined} />
          </div>
          {type === 'password' ? (
            <div className="field">
              <label htmlFor={`${fieldId}-account`}>{t('账号')}</label>
              <input id={`${fieldId}-account`} className="form-input" dir="auto" value={account} onChange={(event) => setAccount(event.target.value)} placeholder="name@example.com" />
            </div>
          ) : tagField}
        </div>

        {type === 'password' ? (
          <>
            <div className="form-row">
              <div className="field">
                <label htmlFor={`${fieldId}-password`}>{t('密码')}</label>
                <div className="input-wrap">
                  <Icon name="key" />
                  <input
                    id={`${fieldId}-password`}
                    className="form-input"
                    style={{ border: 0, background: 'transparent', paddingLeft: 0 }}
                    type={visible ? 'text' : 'password'}
                    autoComplete="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={t('输入密码')}
                  />
                  <button className="icon-btn" type="button" onClick={() => setVisible((value) => !value)} aria-label={t(visible ? '隐藏密码' : '显示密码')}>
                    <Icon name={visible ? 'eyeoff' : 'eye'} />
                  </button>
                </div>
              </div>
              <div className="field">
                <label htmlFor={`${fieldId}-url`}>{t('关联网站')}</label>
                <input id={`${fieldId}-url`} className="form-input" dir="auto" value={url} onChange={(event) => setUrl(event.target.value)} placeholder="example.com" />
              </div>
            </div>
            <div className="strength">
              <div className="strength-top"><span>{t('密码强度')}</span><b>{t(strength.label)}</b></div>
              <div className="strength-bar"><i style={{ width: `${strength.score}%` }} /></div>
            </div>
            {tagField}
            <div className="field" style={{ marginBottom: 0 }}>
              <label htmlFor={`${fieldId}-note`}>{t('备注')}</label>
              <textarea id={`${fieldId}-note`} className="form-input" dir="auto" value={note} onChange={(event) => setNote(event.target.value)} placeholder={t('补充说明（同样会被加密）')} />
            </div>
          </>
        ) : (
          <ArticleEditor value={content} onChange={setContent} disabled={busy || secretMissing} />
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

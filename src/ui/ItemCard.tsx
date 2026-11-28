import { useLocale } from '../i18n/LocaleProvider';
import type { MouseEvent } from 'react';
import type { ItemSummary } from '../vault/types';
import { badgeFor, gradientFor, relativeTime } from '../vault/format';
import { Icon } from './Icons';

interface ItemCardProps {
  summary: ItemSummary;
  secret?: string;
  busy?: boolean;
  onOpen: () => void;
  onReveal: () => void;
  onCopy: () => void;
  onFavorite: () => void;
  onEditTag: () => void;
  onRestore: () => void;
  onPermanentDelete: () => void;
}

export function ItemCard({
  summary,
  secret,
  busy,
  onOpen,
  onReveal,
  onCopy,
  onFavorite,
  onEditTag,
  onRestore,
  onPermanentDelete,
}: ItemCardProps) {
  const { locale, t } = useLocale();
  const isPassword = summary.type === 'password';
  const stop = (handler: () => void) => (event: MouseEvent) => {
    event.stopPropagation();
    handler();
  };

  return (
    <article
      className={`card ${isPassword ? '' : 'article'}`}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
      role="button"
      tabIndex={0}
      aria-label={summary.name}
    >
      <div className="card-top">
        <div className="service-icon" style={{ background: gradientFor(summary.name) }}>
          {isPassword ? badgeFor(summary.name) : <Icon name="file" />}
        </div>
        <div className="grow">
          <h3 className="card-title" dir="auto">{summary.name}</h3>
          <p className="card-sub" dir="auto">
            {summary.deleted ? t('已移入回收站') : isPassword ? summary.account || t('未填写账号') : t('已加密文章')}
          </p>
        </div>
        <button
          className={`icon-btn star-btn ${summary.favorite ? 'on' : ''}`}
          type="button"
          onClick={stop(onFavorite)}
          aria-label={summary.favorite ? t('取消收藏') : t('收藏')}
        >
          <Icon name="star" />
        </button>
      </div>

      {summary.deleted ? (
        <div className="secret-row">
          <span className="dots">{t('已删除 · 可在回收站恢复')}</span>
          <button className="icon-btn" type="button" onClick={stop(onRestore)} aria-label={t('恢复')}>
            <Icon name="restore" />
          </button>
          <button className="icon-btn" type="button" onClick={stop(onPermanentDelete)} aria-label={t('永久删除')}>
            <Icon name="trash" />
          </button>
        </div>
      ) : isPassword ? (
        <div className="secret-row">
          <span className={secret ? 'plain' : 'dots'} dir="auto">{secret || '••••••••••••'}</span>
          <button className="icon-btn" type="button" onClick={stop(onReveal)} aria-label={secret ? t('隐藏') : t('显示')}>
            {busy ? <i className="spinner" /> : <Icon name={secret ? 'eyeoff' : 'eye'} />}
          </button>
          <button className="icon-btn" type="button" onClick={stop(onCopy)} aria-label={t('复制密码')}>
            <Icon name="copy" />
          </button>
        </div>
      ) : (
        <div className="article-preview">
          <span className="censor" />
          <span className="censor" />
          <span className="censor" />
          <span className="decrypt-hint">
            <Icon name="unlock" /> {t('解密阅读')}
          </span>
        </div>
      )}

      <div className="card-foot">
        <div className="left">
          <button
            className={`tag ${isPassword ? 'teal' : 'violet'}`}
            type="button"
            onClick={stop(onEditTag)}
            title={t('编辑标签')}
          >
            <Icon name="tag" /> <bdi>{summary.tag}</bdi>
          </button>
        </div>
        <span className="time">{relativeTime(summary.updated_at, locale)}</span>
      </div>
    </article>
  );
}

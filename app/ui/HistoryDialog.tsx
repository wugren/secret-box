import { useLocale } from '../i18n/LocaleProvider';
import type { HistoryEntry, HistoryVersionView } from '../../shared/vault/types';
import { formatBytes, formatDateTime } from '../vault/format';
import { Modal } from './Modal';
import { Icon } from './Icons';
import { ArticleBody } from './ArticleBody';

interface HistoryDialogProps {
  title: string;
  entries: HistoryEntry[];
  selected: HistoryVersionView | null;
  loading: boolean;
  error: string | null;
  onSelect: (version: number) => void;
  onClose: () => void;
}

export function HistoryDialog({
  title,
  entries,
  selected,
  loading,
  error,
  onSelect,
  onClose,
}: HistoryDialogProps) {
  const { locale, t } = useLocale();
  return (
    <Modal
      title={t('历史记录')}
      subtitle={title}
      icon={
        <div className="detail-head-icon" style={{ background: 'linear-gradient(145deg,#8b6bc7,#6f4fae)' }}>
          <Icon name="history" />
        </div>
      }
      wide
      onClose={onClose}
      footer={<button className="btn ghost" type="button" onClick={onClose}>{t('关闭')}</button>}
    >
      {error ? <div className="notice error" style={{ marginBottom: 16 }}>{error}</div> : null}
      {loading && entries.length === 0 ? <div className="note-box">{t('正在读取历史版本…')}</div> : null}
      {entries.length === 0 && !loading ? <div className="note-box">{t('暂无历史版本。')}</div> : null}
      {entries.length > 0 ? (
        <div className="history-layout">
          <div className="history-list">
            {entries.map((entry) => (
              <button
                key={entry.version}
                className={`history-item ${selected?.version === entry.version ? 'on' : ''}`}
                type="button"
                onClick={() => onSelect(entry.version)}
              >
                <strong>{t('版本 {version}', { version: entry.version })}</strong>
                <span>{formatDateTime(entry.created_at, locale)}</span>
                <small>{formatBytes(entry.size, locale)}</small>
              </button>
            ))}
          </div>
          <div className="history-view">
            {loading ? <div className="note-box">{t('正在解密所选版本…')}</div> : null}
            {!loading && !selected ? <div className="note-box">{t('选择一个版本查看内容。')}</div> : null}
            {selected ? (
              <>
                <div className="decrypted-bar">
                  <Icon name="history" /> {t('版本 {version} · 只读', { version: selected.version })}
                </div>
                <div className="field">
                  <label>{t('名称')}</label>
                  <div className="field-value"><span className="val" dir="auto">{selected.summary.name}</span></div>
                </div>
                {selected.summary.type === 'password' ? (
                  <div className="field">
                    <label>{t('账号 / 密码')}</label>
                    <div className="field-value">
                      <span className="val mono"><bdi>{selected.summary.account || '—'}</bdi> · <bdi>{selected.secret.type === 'password' ? selected.secret.password : '—'}</bdi></span>
                    </div>
                  </div>
                ) : null}
                <div className="field">
                  <label>{t('标签')}</label>
                  <div className="field-value"><span className="tag violet"><Icon name="tag" /> <bdi>{selected.summary.tag}</bdi></span></div>
                </div>
                {selected.secret.type === 'password' ? (
                  <div className="field" style={{ marginBottom: 0 }}>
                    <label>{t('备注')}</label>
                    <div className="note-box" dir="auto">{selected.secret.note || t('暂无备注')}</div>
                  </div>
                ) : (
                  <ArticleBody article={selected.secret} />
                )}
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

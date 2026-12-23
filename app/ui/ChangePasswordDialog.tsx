import { useLocale } from '../i18n/LocaleProvider';
import { errorText } from '../i18n/catalog';
import type { LocalizedText } from '../i18n/catalog';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { passwordStrength } from '../vault/format';
import { missingMasterPasswordRules } from '../vault/master-password';
import { Modal } from './Modal';
import { Icon } from './Icons';

interface ChangePasswordDialogProps {
  busy: boolean;
  error: string | null;
  progress?: string | null;
  onClose: () => void;
  onExport: () => Promise<void>;
  onChange: (current: string, next: string, acknowledged: boolean) => Promise<void>;
}

export function ChangePasswordDialog({ busy, error, progress, onClose, onExport, onChange }: ChangePasswordDialogProps) {
  const { t } = useLocale();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [localError, setLocalError] = useState<LocalizedText | null>(null);
  const strength = passwordStrength(next);
  const missing = missingMasterPasswordRules(next);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setLocalError(null);
    if (!current) {
      setLocalError('请输入当前主密码');
      return;
    }
    if (!next) {
      setLocalError('请输入新主密码');
      return;
    }
    if (missing.length) {
      setLocalError('主密码未满足全部要求');
      return;
    }
    if (next !== confirm) {
      setLocalError('两次输入的新主密码不一致');
      return;
    }
    if (current === next) {
      setLocalError('新主密码不能与当前主密码相同');
      return;
    }
    if (!acknowledged) {
      setLocalError('请确认已了解改密风险');
      return;
    }
    try {
      await onChange(current, next, true);
    } catch (err) {
      setLocalError(errorText(err));
    }
  };

  return (
    <Modal
      title={t('修改主密码')}
      subtitle={t('将重新加密全部记录及历史版本')}
      icon={
        <div className="detail-head-icon" style={{ background: 'linear-gradient(145deg,#4a6fe3,#3a5fd0)' }}>
          <Icon name="key" />
        </div>
      }
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onClose} disabled={busy}>{t('取消')}</button>
          <button className="btn primary" type="submit" form="change-password" disabled={busy}>
            {busy ? <i className="spinner" /> : <Icon name="shield" />} {t('重新加密并修改')}
          </button>
        </>
      }
    >
      {error || localError ? <div className="notice error" style={{ marginBottom: 16 }}>{localError ? t(localError) : error}</div> : null}
      {busy && progress ? <div className="note-box" style={{ marginBottom: 16 }}>{progress}</div> : null}

      <div className="warning-box">
        <Icon name="warn" />
        <div>
          <strong>{t('修改主密码是高风险操作')}</strong>
          <p>
            {t('将生成新的盐和密钥，逐条重新加密全部记录及全部历史版本，耗时可能较长。中途失败可能导致数据不可用。 建议先导出当前备份；旧备份在改密后仍需要旧主密码才能恢复。')}
          </p>
        </div>
      </div>
      <button className="btn ghost block" type="button" onClick={() => void onExport()} disabled={busy} style={{ marginBottom: 18 }}>
        <Icon name="download" /> {t('先导出当前备份')}
      </button>

      <form id="change-password" onSubmit={submit}>
        <div className="field">
          <label>{t('当前主密码')}</label>
          <input
            className="form-input"
            type="password"
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
            placeholder={t('重新验证当前主密码')}
            autoComplete="current-password"
          />
        </div>
        <div className="field">
          <label>{t('新主密码')}</label>
          <input
            className="form-input"
            type="password"
            value={next}
            onChange={(event) => {
              setNext(event.target.value);
              setLocalError(null);
            }}
            placeholder={t('输入新主密码')}
            autoComplete="new-password"
            aria-describedby={missing.length ? 'new-master-rules' : undefined}
          />
          {missing.length > 0 && (
            <div id="new-master-rules" className="form-hint" aria-live="polite">
              {t('还需满足')} · {missing.map((rule) => t(rule)).join(' · ')}
            </div>
          )}
        </div>
        <div className="strength">
          <div className="strength-top"><span>{t('密码强度')}</span><b>{t(strength.label)}</b></div>
          <div className="strength-bar"><i style={{ width: `${strength.score}%` }} /></div>
        </div>
        <div className="field">
          <label>{t('确认新主密码')}</label>
          <input
            className="form-input"
            type="password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            placeholder={t('再次输入新主密码')}
            autoComplete="new-password"
          />
        </div>
        <label className="checkbox-row">
          <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
          <span>{t('我已了解改密风险，并已阅读备份提示')}</span>
        </label>
      </form>
    </Modal>
  );
}

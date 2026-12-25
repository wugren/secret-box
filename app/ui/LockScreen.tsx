import { useLocale } from '../i18n/LocaleProvider';
import { errorText } from '../i18n/catalog';
import type { LocalizedText } from '../i18n/catalog';
import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Identity } from '../buckyos-client';
import { passwordStrength } from '../vault/format';
import { missingMasterPasswordRules } from '../vault/master-password';
import { Icon } from './Icons';
import { ExtensionDownload } from './ExtensionDownload';
import { RepoLink } from './RepoLink';

interface LockScreenProps {
  mode: 'checking' | 'setup' | 'unlock';
  identity: Identity | null;
  busy: boolean;
  error: LocalizedText | null;
  onSignIn: () => void;
  onUnlock: (password: string) => Promise<void>;
  onCreate: (password: string) => Promise<void>;
  onRecover: () => void;
}

export function LockScreen({ mode, identity, busy, error, onSignIn, onUnlock, onCreate, onRecover }: LockScreenProps) {
  const { t } = useLocale();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [visible, setVisible] = useState(false);
  const [localError, setLocalError] = useState<LocalizedText | null>(null);
  const isAccount = identity?.kind === 'account';
  const isSetup = mode === 'setup';
  const strength = passwordStrength(password);
  const missing = isSetup ? missingMasterPasswordRules(password) : [];
  const displayError = localError ?? error;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setLocalError(null);
    if (!isAccount) {
      onSignIn();
      return;
    }
    if (!password) {
      setLocalError('请输入主密码');
      return;
    }
    if (missing.length) {
      setLocalError('主密码未满足全部要求');
      return;
    }
    if (isSetup && password !== confirm) {
      setLocalError('两次输入的主密码不一致');
      return;
    }
    try {
      if (isSetup) {
        await onCreate(password);
      } else {
        await onUnlock(password);
      }
    } catch (err) {
      setLocalError(errorText(err));
    }
  };

  return (
    <section className="lock-screen">
      <div className="lock-top-actions">
        <ExtensionDownload />
        <RepoLink />
      </div>
      <div className="lock-visual">
        <div className="lock-emblem">
          <div className="orbit orbit-1" />
          <div className="orbit orbit-2" />
          <div className="orbit orbit-3" />
          <img className="lock-core" src="./secret-box.svg" alt="" />
        </div>
        <div className="brand-lock">
          <h1>{t('密匣')}</h1>
          <p>{t('端到端加密 · 你的秘密只属于你')}</p>
        </div>
      </div>

      <div className="lock-panel">
        <div className="lock-card">
          <div className="lock-head">
            <div className="mini-logo">
              <img src="./secret-box.svg" alt="" /> {t('加密保险箱')}
            </div>
            <h2>{isSetup ? t('创建保险箱') : t('欢迎回来')}</h2>
            <p>
              {mode === 'checking'
                ? t('正在连接 BuckyOS…')
                : !isAccount
                  ? t('需要登录 BuckyOS Zone 账户')
                  : isSetup
                    ? t('设置主密码后开始保存你的秘密')
                    : t('输入主密码以解锁你的保险箱')}
            </p>
          </div>

          {displayError ? (
            <div className="notice error" style={{ margin: '0 0 16px' }}>
              {t(displayError)}
            </div>
          ) : null}

          {mode === 'checking' ? (
            <div className="note-box">{t('正在读取身份与保险箱状态…')}</div>
          ) : !isAccount ? (
            <div className="notice" style={{ marginTop: 0 }}>
              <p style={{ marginTop: 0 }}>
                {identity?.kind === 'external'
                  ? t('当前是外部身份，保险箱需要 Zone 账户。请使用 Zone 账户登录。')
                  : t('当前为匿名访客。登录 Zone 账户后才能创建或解锁保险箱。')}
              </p>
              <button className="btn primary block" type="button" onClick={onSignIn} disabled={busy}>
                {busy ? <i className="spinner" /> : <Icon name="finger" />} {t('登录 BuckyOS')}
              </button>
            </div>
          ) : (
            <form onSubmit={submit}>
              <label className="field-label" htmlFor="masterPwd">
                {t('主密码')}
              </label>
              <div className="input-wrap">
                <Icon name="key" />
                <input
                  id="masterPwd"
                  type={visible ? 'text' : 'password'}
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    setLocalError(null);
                  }}
                  placeholder={isSetup ? t('设置一个强主密码') : t('输入主密码')}
                  autoComplete={isSetup ? 'new-password' : 'current-password'}
                  aria-describedby={missing.length ? 'master-rules' : undefined}
                  autoFocus
                />
                <button
                  className="icon-btn"
                  type="button"
                  onClick={() => setVisible((value) => !value)}
                  aria-label={visible ? t('隐藏密码') : t('显示密码')}
                >
                  <Icon name={visible ? 'eyeoff' : 'eye'} />
                </button>
              </div>

              {isSetup ? (
                <>
                  {missing.length > 0 && (
                    <div id="master-rules" className="form-hint" aria-live="polite">
                      {t('还需满足')} · {missing.map((rule) => t(rule)).join(' · ')}
                    </div>
                  )}
                  <div className="field" style={{ marginTop: 14 }}>
                    <label className="field-label" htmlFor="masterPwd2">
                      {t('确认主密码')}
                    </label>
                    <div className="input-wrap">
                      <Icon name="shield" />
                      <input
                        id="masterPwd2"
                        type={visible ? 'text' : 'password'}
                        value={confirm}
                        onChange={(event) => setConfirm(event.target.value)}
                        placeholder={t('再次输入主密码')}
                        autoComplete="new-password"
                      />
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
                  <div className="lock-meta">
                    <span>
                      <Icon name="warn" /> {t('不提供恢复码，忘记主密码将无法恢复')}
                    </span>
                  </div>
                </>
              ) : (
                <div className="lock-meta">
                  <span>
                    <Icon name="lock" /> {t('本地解密 · 密文存于 BuckyOS')}
                  </span>
                  <span>{t('忘记主密码无法恢复')}</span>
                </div>
              )}

              <button className="btn primary block" type="submit" disabled={busy}>
                {busy ? <i className="spinner" /> : <Icon name={isSetup ? 'shield' : 'unlock'} />}
                {isSetup ? t('创建保险箱') : t('解锁保险箱')}
              </button>
            </form>
          )}

          <div className="lock-foot">
            <span>{isAccount ? identity.show_name || identity.did : 'BuckyOS Secret Box'}</span>
            {mode !== 'checking' && (!isAccount || isSetup) && (
              <button className="btn ghost" type="button" onClick={onRecover}>{t('恢复单条记录')}</button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

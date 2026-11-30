import { useLocale } from '../i18n/LocaleProvider';
import { errorText, type LocalizedText } from '../i18n/catalog';
import { useId, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Modal } from './Modal';
import { Icon } from './Icons';
import { defaultBackupFilename } from './backup-filename';
import { recoverItemRecord } from '../vault/backup';

interface BackupDialogProps {
  busy: boolean;
  error: string | null;
  progress?: string | null;
  onClose: () => void;
  onExport: (fileName?: string) => Promise<void>;
  onImport: (archive: File, password: string, targetPassword: string, confirmed: boolean) => Promise<void>;
}

export function BackupDialog({ busy, error, progress, onClose, onExport, onImport }: BackupDialogProps) {
  const { t } = useLocale();
  const [tab, setTab] = useState<'export' | 'import'>('export');
  const [fileName, setFileName] = useState(defaultBackupFilename);
  const fileNameId = useId();
  const [archive, setArchive] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [targetPassword, setTargetPassword] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [localError, setLocalError] = useState<LocalizedText | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const selectFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      event.target.value = '';
      setArchive(null);
      setLocalError('请选择密匣 ZIP 备份文件');
      return;
    }
    setArchive(file);
    setLocalError(null);
  };

  const submitImport = async () => {
    setLocalError(null);
    if (!archive) {
      setLocalError('请选择密匣 ZIP 备份文件');
      return;
    }
    if (!password) {
      setLocalError('请输入备份时的主密码');
      return;
    }
    if (!targetPassword) {
      setLocalError('请输入当前主密码');
      return;
    }
    if (!confirmed) {
      setLocalError('请确认导入会清除当前数据');
      return;
    }
    setPassword('');
    setTargetPassword('');
    await onImport(archive, password, targetPassword, true);
  };

  return (
    <Modal
      title={t('备份与恢复')}
      subtitle={t('导出加密备份，或用备份完全覆盖当前保险箱')}
      icon={
        <div className="detail-head-icon" style={{ background: 'linear-gradient(145deg,#4a6fe3,#3a5fd0)' }}>
          <Icon name="download" />
        </div>
      }
      wide
      dismissible={!busy}
      onClose={onClose}
      footer={
        tab === 'export' ? (
          <>
            <button className="btn ghost" type="button" onClick={onClose} disabled={busy}>{t('关闭')}</button>
            <button className="btn primary" type="button" onClick={() => void onExport(fileName)} disabled={busy}>
              {busy ? <i className="spinner" /> : <Icon name="download" />} {t('导出备份')}
            </button>
          </>
        ) : (
          <>
            <button className="btn ghost" type="button" onClick={() => void onExport()} disabled={busy}>
              <Icon name="download" /> {t('先导出当前备份')}
            </button>
            <button className="btn primary" type="button" onClick={() => void submitImport()} disabled={busy}>
              {busy ? <i className="spinner" /> : <Icon name="upload" />} {t('导入并覆盖')}
            </button>
          </>
        )
      }
    >
      <div className="segment" style={{ marginBottom: 18 }}>
        <button className={tab === 'export' ? 'active' : ''} type="button" onClick={() => setTab('export')}>
          <Icon name="download" /> {t('导出备份')}
        </button>
        <button className={tab === 'import' ? 'active' : ''} type="button" onClick={() => setTab('import')}>
          <Icon name="upload" /> {t('导入备份')}
        </button>
      </div>

      {error || localError ? <div className="notice error" style={{ marginBottom: 16 }}>{error ?? (localError && t(localError))}</div> : null}
      {busy && progress ? <div className="note-box" style={{ marginBottom: 16 }}>{progress}</div> : null}

      {tab === 'export' ? (
        <div>
          <div className="field">
            <label htmlFor={fileNameId}>{t('备份文件名')}</label>
            <input
              id={fileNameId}
              className="form-input"
              type="text"
              value={fileName}
              onChange={(event) => setFileName(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              dir="auto"
              disabled={busy}
            />
          </div>
          <div className="note-box">
            {t('选择目录后，密匣会保存一份 ZIP 备份。包内逐条保存加密条目、回收站条目及其全部历史版本。')}
          </div>
          <div className="form-hint" style={{ marginTop: 10 }}>
            {t('导出后，若将来修改主密码，旧备份仍需要导出时的主密码才能恢复。')}
          </div>
        </div>
      ) : (
        <div>
          <div className="warning-box">
            <Icon name="warn" />
            <div>
              <strong>{t('导入会完全覆盖当前保险箱')}</strong>
              <p>
                {t('现有全部条目、历史版本和回收站数据都会被清除且无法恢复。导入需要输入备份时的主密码； 导入完成后仍使用当前主密码解锁。建议先导出当前备份。')}
              </p>
            </div>
          </div>
          <div className="field">
            <label>{t('ZIP 备份文件')}</label>
            <input ref={fileInput} hidden type="file" accept=".zip,application/zip,application/x-zip-compressed" onChange={selectFile} />
            <button className="btn ghost" type="button" onClick={() => fileInput.current?.click()} disabled={busy}>
              {t('选择文件')}
            </button>
            <div className="form-hint" aria-live="polite">
              {archive ? t('已选择：{fileName}', { fileName: archive.name }) : t('未选择文件')}
            </div>
          </div>
          <div className="field">
            <label htmlFor={`${fileNameId}-backup-password`}>{t('备份时的主密码')}</label>
            <input
              id={`${fileNameId}-backup-password`}
              className="form-input"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={t('输入备份文件的主密码')}
              autoComplete="off"
              disabled={busy}
            />
          </div>
          <div className="field">
            <label htmlFor={`${fileNameId}-target-password`}>{t('当前主密码')}</label>
            <input
              id={`${fileNameId}-target-password`}
              className="form-input"
              type="password"
              value={targetPassword}
              onChange={(event) => setTargetPassword(event.target.value)}
              autoComplete="off"
              disabled={busy}
            />
          </div>
          <label className="checkbox-row">
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>{t('我确认导入会清除当前保险箱数据，并且无法恢复')}</span>
          </label>
        </div>
      )}
    </Modal>
  );
}

export function ItemRecoveryDialog({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const id = useId();
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof recoverItemRecord>> | null>(null);
  const [error, setError] = useState<LocalizedText | null>(null);
  const [busy, setBusy] = useState(false);

  const recover = async () => {
    if (!file || !password || busy) return;
    if (file.size > 32 * 1024 * 1024) {
      setError('条目文件超过 32 MiB');
      return;
    }
    setError(null);
    setResult(null);
    setPassword('');
    setBusy(true);
    try {
      setResult(await recoverItemRecord(await file.text(), password));
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('恢复单条记录')}
      subtitle={t('使用完整的条目 JSON 和当时的主密码在本机解密。')}
      onClose={onClose}
      dismissible={!busy}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onClose} disabled={busy}>{t('关闭')}</button>
          <button className="btn primary" type="submit" form={id} disabled={busy || !file || !password}>
            {busy ? <i className="spinner" /> : <Icon name="unlock" />} {t('恢复单条记录')}
          </button>
        </>
      }
    >
      <form id={id} onSubmit={(event) => { event.preventDefault(); void recover(); }}>
        <div className="field">
          <label htmlFor={`${id}-file`}>{t('条目 JSON 文件')}</label>
          <input id={`${id}-file`} className="form-input" type="file" accept=".json,application/json" disabled={busy}
            onChange={(event) => { setFile(event.target.files?.[0] ?? null); setResult(null); setError(null); }} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-password`}>{t('主密码')}</label>
          <input id={`${id}-password`} className="form-input" type="password" autoComplete="off" disabled={busy}
            value={password} onChange={(event) => setPassword(event.target.value)} />
        </div>
      </form>
      {error && <div className="notice error" role="alert">{t(error)}</div>}
      {result && <pre className="note-box" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {JSON.stringify(result, null, 2)}
      </pre>}
    </Modal>
  );
}

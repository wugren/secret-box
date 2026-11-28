import { useLocale } from '../i18n/LocaleProvider';
import { errorText } from '../i18n/catalog';
import type { LocalizedText } from '../i18n/catalog';
import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { Modal } from './Modal';
import { Icon } from './Icons';

interface BackupDialogProps {
  busy: boolean;
  error: string | null;
  progress?: string | null;
  onClose: () => void;
  onExport: () => Promise<void>;
  onImport: (text: string, password: string, confirmed: boolean) => Promise<void>;
}

export function BackupDialog({ busy, error, progress, onClose, onExport, onImport }: BackupDialogProps) {
  const { t } = useLocale();
  const [tab, setTab] = useState<'export' | 'import'>('export');
  const [fileName, setFileName] = useState('');
  const [text, setText] = useState('');
  const [password, setPassword] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [localError, setLocalError] = useState<LocalizedText | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const selectedFile = useRef<File>(null);

  const selectFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    selectedFile.current = file;
    setFileName(file.name);
    setText('');
    setLocalError(null);
    try {
      const contents = await file.text();
      if (selectedFile.current === file) setText(contents);
    } catch (err) {
      if (selectedFile.current === file) setLocalError(errorText(err));
    }
  };

  const submitImport = async () => {
    setLocalError(null);
    if (!text) {
      setLocalError('请选择备份文件');
      return;
    }
    if (!password) {
      setLocalError('请输入备份时的主密码');
      return;
    }
    if (!confirmed) {
      setLocalError('请确认导入会清除当前数据');
      return;
    }
    await onImport(text, password, true);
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
            <button className="btn primary" type="button" onClick={() => void onExport()} disabled={busy}>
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
          <div className="note-box">
            {t('备份包含当前保险箱的全部条目、回收站条目和全部历史版本。文件包含密文与必要元数据（条目 ID、时间、版本），不含明文密码或正文；文件使用当前主密码保护，请妥善保存。')}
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
            <label>{t('备份文件')}</label>
            <input ref={fileInput} hidden type="file" accept=".json,application/json" onChange={(event) => void selectFile(event)} />
            <button className="btn ghost" type="button" onClick={() => fileInput.current?.click()} disabled={busy}>
              {t('选择文件')}
            </button>
            <div className="form-hint" aria-live="polite">
              {fileName ? t('已选择：{fileName}', { fileName }) : t('未选择文件')}
            </div>
          </div>
          <div className="field">
            <label>{t('备份时的主密码')}</label>
            <input
              className="form-input"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={t('输入备份文件的主密码')}
              autoComplete="off"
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

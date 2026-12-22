import { useEffect, useId, useRef, useState } from 'react';
import { useLocale } from '../i18n/LocaleProvider';
import { Icon } from './Icons';

export function ExtensionDownload() {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const helpId = useId();
  const help = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const downloadLabel = t('下载浏览器扩展');
  const helpLabel = t('如何安装浏览器扩展');

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !help.current?.contains(event.target)) setOpen(false);
    };
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      toggle.current?.focus();
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('keydown', dismissEscape);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('keydown', dismissEscape);
    };
  }, [open]);

  return (
    <div className="extension-download">
      <a
        className="extension-download-link"
        href="/downloads/secret-box-extension.zip"
        download
        aria-label={downloadLabel}
        title={downloadLabel}
      >
        <Icon name="download" />
        <span>{downloadLabel}</span>
      </a>
      <div ref={help}>
        <button
          ref={toggle}
          className="extension-help-toggle"
          type="button"
          aria-label={helpLabel}
          title={helpLabel}
          aria-expanded={open}
          aria-controls={open ? helpId : undefined}
          onClick={() => setOpen(!open)}
        >
          <Icon name="help" />
        </button>
        {open ? (
          <section id={helpId} className="extension-help" aria-label={helpLabel} tabIndex={0}>
            <h2>{helpLabel}</h2>
            <ol>
              <li>{t('解压下载的 ZIP 文件。')}</li>
              <li>
                {t('在浏览器地址栏输入对应地址并按回车键。')}
                <code dir="ltr">chrome://extensions</code>
                <code dir="ltr">edge://extensions</code>
              </li>
              <li>{t('启用“开发者模式”。')}</li>
              <li>{t('点击“加载已解压的扩展程序”，选择包含 manifest.json 的文件夹。')}</li>
            </ol>
          </section>
        ) : null}
      </div>
    </div>
  );
}

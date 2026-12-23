import { useLocale } from '../i18n/LocaleProvider';
import { createContext, useContext, useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { Icon } from './Icons';

export const ModalFeedback = createContext<ReactNode>(null);
export const ModalLock = createContext<(() => void) | null>(null);

interface ModalProps {
  title: string;
  titleCount?: string;
  subtitle?: string;
  icon?: ReactNode;
  wide?: boolean;
  drawer?: boolean;
  centered?: boolean;
  dismissible?: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

export function Modal({
  title,
  titleCount,
  subtitle,
  icon,
  wide,
  drawer,
  centered,
  dismissible = true,
  onClose,
  children,
  footer,
}: ModalProps) {
  const { t } = useLocale();
  const feedback = useContext(ModalFeedback);
  const onLock = useContext(ModalLock);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const presentation = drawer ? ' drawer-overlay' : centered ? ' dialog-overlay' : '';

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className={`overlay${presentation}`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (dismissible) onClose();
      }}
      onMouseDown={(event) => {
        if (dismissible && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className={`modal ${wide ? 'wide' : ''}`}>
        <div className="modal-head">
          {icon}
          <div className="grow">
            <h2>
              <bdi>{title}</bdi>
              {titleCount !== undefined ? <> <span className="article-list-count">{titleCount}</span></> : null}
            </h2>
            {subtitle ? <p><bdi>{subtitle}</bdi></p> : null}
          </div>
          {onLock && (
            <button className="icon-btn" type="button" onClick={onLock} title={t('立即锁定')} aria-label={t('立即锁定')}>
              <Icon name="lock" />
            </button>
          )}
          <button className="icon-btn" type="button" onClick={onClose} aria-label={t('关闭')} disabled={!dismissible}>
            <Icon name="x" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
      {feedback}
    </dialog>
  );
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  danger,
  busy,
  onCancel,
  onConfirm,
}: {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useLocale();
  return (
    <Modal
      title={title}
      icon={
        <div className="detail-head-icon" style={{ background: 'rgba(217,83,79,.12)', color: '#c94a4a' }}>
          <Icon name="warn" />
        </div>
      }
      onClose={onCancel}
      dismissible={!busy}
      footer={
        <>
          <button className="btn ghost" type="button" onClick={onCancel} disabled={busy}>
            {t('取消')}
          </button>
          <button className={`btn ${danger ? 'danger' : 'primary'}`} type="button" onClick={onConfirm} disabled={busy}>
            {busy ? <i className="spinner" /> : iconFor(danger)}
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="note-box">{message}</div>
    </Modal>
  );
}

function iconFor(danger?: boolean) {
  return <Icon name={danger ? 'trash' : 'check'} />;
}

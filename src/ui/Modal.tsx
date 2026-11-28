import { useLocale } from '../i18n/LocaleProvider';
import type { ReactNode } from 'react';
import { Icon } from './Icons';

interface ModalProps {
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  wide?: boolean;
  dismissible?: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

export function Modal({
  title,
  subtitle,
  icon,
  wide,
  dismissible = true,
  onClose,
  children,
  footer,
}: ModalProps) {
  const { t } = useLocale();
  return (
    <div
      className="overlay"
      onMouseDown={(event) => {
        if (dismissible && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          {icon}
          <div className="grow">
            <h2><bdi>{title}</bdi></h2>
            {subtitle ? <p><bdi>{subtitle}</bdi></p> : null}
          </div>
          <button className="icon-btn" type="button" onClick={onClose} aria-label={t('关闭')} disabled={!dismissible}>
            <Icon name="x" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>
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

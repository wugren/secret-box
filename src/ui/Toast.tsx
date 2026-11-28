import { useCallback, useRef, useState } from 'react';
import type { LocalizedText } from '../i18n/catalog';
import { useLocale } from '../i18n/LocaleProvider';
import { Icon } from './Icons';

export type ToastKind = 'ok' | 'warn' | 'error';

export interface ToastItem {
  id: number;
  text: LocalizedText;
  kind: ToastKind;
}

export function useToasts() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const notify = useCallback((text: LocalizedText, kind: ToastKind = 'ok') => {
    const id = nextId.current++;
    setToasts((current) => [...current, { id, text, kind }]);
    window.setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
    }, 2800);
  }, []);

  return { toasts, notify };
}

export function ToastHost({ toasts }: { toasts: ToastItem[] }) {
  const { t } = useLocale();
  return (
    <div className="toast-root" aria-live="polite">
      {toasts.map((toast) => (
        <div className="toast" key={toast.id}>
          <Icon name={toast.kind === 'ok' ? 'check' : 'warn'} />
          <span>{t(toast.text)}</span>
        </div>
      ))}
    </div>
  );
}

import { useSyncExternalStore } from 'react';
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react';

type Kind = 'success' | 'error' | 'info';
interface Toast {
  id: number;
  kind: Kind;
  message: string;
  action?: { label: string; onClick: () => void; href?: string };
  sticky?: boolean;
}

let toasts: Toast[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function push(kind: Kind, message: string, opts: Partial<Pick<Toast, 'action' | 'sticky'>> = {}) {
  const t: Toast = { id: ++seq, kind, message, ...opts };
  toasts = [...toasts.slice(-3), t];
  emit();
  if (!t.sticky) setTimeout(() => dismiss(t.id), kind === 'error' ? 7000 : 4500);
  return t.id;
}

export function dismiss(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export const toast = {
  success: (m: string, o?: Partial<Pick<Toast, 'action' | 'sticky'>>) => push('success', m, o),
  error: (m: string, o?: Partial<Pick<Toast, 'action' | 'sticky'>>) => push('error', m, o),
  info: (m: string, o?: Partial<Pick<Toast, 'action' | 'sticky'>>) => push('info', m, o),
};

const icons = { success: CheckCircle2, error: AlertCircle, info: Info };

export function Toaster() {
  const list = useSyncExternalStore(
    (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    () => toasts,
  );
  return (
    <div className="toaster" role="status" aria-live="polite">
      {list.map((t) => {
        const Icon = icons[t.kind];
        return (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            <Icon size={16} className="toast-icon" />
            <span className="toast-msg">{t.message}</span>
            {t.action &&
              (t.action.href ? (
                <a className="toast-action" href={t.action.href} onClick={() => { t.action!.onClick(); dismiss(t.id); }}>
                  {t.action.label}
                </a>
              ) : (
                <button className="toast-action" onClick={() => { t.action!.onClick(); dismiss(t.id); }}>
                  {t.action.label}
                </button>
              ))}
            <button className="toast-close" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

export interface ToastOptions {
  message: string;
  undo?: () => void | Promise<void>;
}

interface ToastRecord extends ToastOptions {
  id: string;
}

type ShowToast = (options: ToastOptions) => void;

const ToastContext = createContext<ShowToast | null>(null);

const TOAST_DURATION_MS = 8000;

function createToastId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `toast-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function openDialogHost(): HTMLElement | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const dialogs = document.querySelectorAll('dialog[open]');
  const last = dialogs.item(dialogs.length - 1);
  return last instanceof HTMLElement ? last : null;
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<readonly ToastRecord[]>([]);
  const [overlayHost, setOverlayHost] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const sync = () => {
      setOverlayHost(openDialogHost());
    };
    sync();
    if (typeof document === 'undefined') {
      return;
    }
    const observer = new MutationObserver(sync);
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    });
    return () => observer.disconnect();
  }, [toasts]);

  const dismiss = useCallback((id: string) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const showToast = useCallback<ShowToast>(
    (options) => {
      const id = createToastId();
      setToasts((current) => [...current, { ...options, id }]);
      window.setTimeout(() => {
        dismiss(id);
      }, TOAST_DURATION_MS);
    },
    [dismiss],
  );

  const value = useMemo(() => showToast, [showToast]);

  const stack = (
    <div
      className={`pointer-events-none fixed inset-x-0 z-40 flex flex-col items-center gap-2 px-4 ${
        overlayHost ? 'top-4' : 'top-[calc(4.75rem+var(--safe-area-top))]'
      }`}
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="status"
          className="pointer-events-auto flex w-full max-w-xl items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-900 shadow-lg"
        >
          <p className="min-w-0 flex-1">{toast.message}</p>
          {toast.undo ? (
            <button
              type="button"
              className="min-h-11 shrink-0 rounded-xl bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-800"
              onClick={() => {
                const undo = toast.undo;
                dismiss(toast.id);
                if (undo) {
                  void undo();
                }
              }}
            >
              Undo
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );

  return (
    <ToastContext.Provider value={value}>
      {children}
      {overlayHost ? createPortal(stack, overlayHost) : stack}
    </ToastContext.Provider>
  );
}

export function useToast(): ShowToast {
  const showToast = useContext(ToastContext);
  if (!showToast) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return showToast;
}

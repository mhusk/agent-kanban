import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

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

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<readonly ToastRecord[]>([]);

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

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 top-[calc(4.75rem+var(--safe-area-top))] z-40 flex flex-col items-center gap-2 px-4">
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

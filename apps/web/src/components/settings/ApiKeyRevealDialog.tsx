import { useEffect, useRef, useState, type RefObject } from 'react';
import type { RevealedApiKeyInfo } from './settingsShared.js';

export function ApiKeyRevealDialog({
  revealedKeyInfo,
  onClose,
  headingRef,
}: {
  revealedKeyInfo: RevealedApiKeyInfo | null;
  onClose: () => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const revealDialogRef = useRef<HTMLDialogElement>(null);
  const revealInCancelRef = useRef(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [revealedKeyInfo]);

  useEffect(() => {
    const dialog = revealDialogRef.current;
    if (!dialog) {
      return;
    }
    if (revealedKeyInfo === null) {
      if (!dialog.open) {
        revealInCancelRef.current = false;
        return;
      }
      const closeRevealDialog = () => {
        revealInCancelRef.current = false;
        if (dialog.open) {
          dialog.close();
        }
        headingRef.current?.focus({ preventScroll: true });
      };
      if (revealInCancelRef.current) {
        // Defer close past Escape's cancel event so Chromium does not navigate to about:blank.
        const frame = window.requestAnimationFrame(closeRevealDialog);
        return () => window.cancelAnimationFrame(frame);
      }
      closeRevealDialog();
      return;
    }
    const stopEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      event.preventDefault();
    };
    dialog.addEventListener('keydown', stopEscape, true);
    if (!dialog.open) {
      dialog.showModal();
    }
    return () => {
      dialog.removeEventListener('keydown', stopEscape, true);
    };
  }, [headingRef, revealedKeyInfo]);

  const handleCopyKey = async () => {
    if (!revealedKeyInfo) {
      return;
    }
    try {
      await navigator.clipboard.writeText(revealedKeyInfo.apiKey);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  // Copy-once API key reveal dialog
  return (
    <dialog
      ref={revealDialogRef}
      aria-labelledby="api-key-reveal-title"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        revealInCancelRef.current = true;
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (revealDialogRef.current) {
          revealDialogRef.current.returnValue = '';
        }
        onClose();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-xl"
    >
      {revealedKeyInfo ? (
        <div className="space-y-4">
          <h1 id="api-key-reveal-title" className="text-lg font-semibold text-slate-900">
            API key for {revealedKeyInfo.platform}
          </h1>
          <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Copy this API key now. For security, it will never be shown again after you close this
            dialog.
          </p>
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
            <code
              data-testid="revealed-api-key"
              className="block font-mono text-xs break-all text-slate-900"
            >
              {revealedKeyInfo.apiKey}
            </code>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                void handleCopyKey();
              }}
              className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              {copied ? 'Copied' : 'Copy key'}
            </button>
            <button
              type="button"
              autoFocus
              onClick={() => onClose()}
              className="min-h-11 rounded-xl bg-slate-900 px-5 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Done
            </button>
          </div>
        </div>
      ) : null}
    </dialog>
  );
}

import type { ReactNode } from 'react';
import { useModalDialog } from '../hooks/useModalDialog.js';

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  'aria-labelledby'?: string;
  'aria-label'?: string;
  className?: string;
  children: ReactNode;
}

export function ModalDialog({
  open,
  onClose,
  'aria-labelledby': ariaLabelledBy,
  'aria-label': ariaLabel,
  className,
  children,
}: ModalDialogProps) {
  const { dialogProps } = useModalDialog({
    open,
    onClose,
    deferOpen: true,
    closeOnNextFrame: true,
    preventChromeEscape: true,
  });

  return (
    <dialog
      {...dialogProps}
      aria-labelledby={ariaLabelledBy}
      aria-label={ariaLabel}
      className={className}
    >
      {children}
    </dialog>
  );
}

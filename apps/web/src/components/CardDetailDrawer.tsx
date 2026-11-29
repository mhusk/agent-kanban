import { useEffect, useRef } from 'react';
import type { User } from '@agent-kanban/shared';
import { useNavigate } from 'react-router-dom';
import { CardDetailPage } from '../pages/CardDetailPage.js';

export function CardDetailDrawer({ user }: { user: User }) {
  const navigate = useNavigate();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const ignoreCloseRef = useRef(false);

  const close = () => {
    if (ignoreCloseRef.current) {
      return;
    }
    ignoreCloseRef.current = true;
    if (window.history.length > 1) {
      navigate(-1);
      return;
    }
    navigate('/');
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    ignoreCloseRef.current = false;
    if (!dialog.open) {
      dialog.showModal();
    }
    // Opening the dialog scrolls the column strip back to the start. Put back the
    // position recorded while the board was still scrolled.
    const scroller = document.querySelector('[data-kanban-scroll]');
    const stable =
      scroller instanceof HTMLElement ? Number(scroller.dataset.boardScroll ?? '0') : 0;
    const restoreBoardScroll = () => {
      if (scroller instanceof HTMLElement && stable > 0 && scroller.scrollLeft === 0) {
        scroller.scrollLeft = stable;
      }
    };
    restoreBoardScroll();
    const frame = window.requestAnimationFrame(restoreBoardScroll);
    return () => {
      window.cancelAnimationFrame(frame);
      ignoreCloseRef.current = true;
      if (dialog.open) {
        dialog.close();
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-label="Card details"
      className="card-detail-drawer"
      onClose={close}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          close();
        }
      }}
    >
      <div className="h-full overflow-y-auto p-4">
        <CardDetailPage user={user} />
      </div>
    </dialog>
  );
}

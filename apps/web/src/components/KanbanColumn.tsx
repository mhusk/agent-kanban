import { useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import type { Card, User } from '@agent-kanban/shared';
import type { KanbanColumnId } from '../lib/kanbanBoard.js';
import { useKanbanDropColumn } from './KanbanBoardDnd.js';
import { CardRow, type CardRowSelection } from './CardRow.js';

export function KanbanColumn({
  columnId,
  title,
  cards,
  usersById,
  selectionFor,
  linkState,
  headerExtra,
  composer,
  body,
  renderExtra,
}: {
  columnId: KanbanColumnId;
  title: string;
  cards: readonly Card[];
  usersById: ReadonlyMap<string, User>;
  selectionFor: (cardId: string) => CardRowSelection;
  linkState: unknown;
  headerExtra?: ReactNode;
  composer?: ReactNode;
  body?: ReactNode;
  renderExtra?: (card: Card) => ReactNode;
}) {
  const dropColumn = useKanbanDropColumn();
  const headingId = `kanban-column-${title.replace(/\s+/g, '-').toLowerCase()}`;
  return (
    <section
      aria-labelledby={headingId}
      data-kanban-column={columnId}
      data-drop-active={dropColumn === columnId ? 'true' : 'false'}
      className={[
        'flex h-full min-h-0 w-80 shrink-0 flex-col rounded-2xl border bg-slate-100',
        dropColumn === columnId ? 'border-sky-500 ring-2 ring-sky-500' : 'border-slate-200',
      ].join(' ')}
    >
      <div data-kanban-column-scroll className="min-h-0 flex-1 overflow-y-auto">
        <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-slate-100 px-3 py-3">
          <h2 id={headingId} className="text-sm font-semibold text-slate-900">
            {title}
          </h2>
          <span
            aria-hidden="true"
            className="rounded-full bg-white px-2 py-0.5 text-xs font-semibold text-slate-600 tabular-nums"
          >
            {cards.length}
          </span>
          {headerExtra}
        </div>
        <div className="space-y-2 px-2 pt-1 pb-2">
          {body ??
            (cards.length === 0 ? (
              <p className="px-1 py-4 text-center text-xs text-slate-500">No cards</p>
            ) : (
              <ul className="space-y-2">
                {cards.map((card) => (
                  <CardRow
                    key={card.id}
                    card={card}
                    usersById={usersById}
                    showArchivedBadge={card.archived}
                    selection={selectionFor(card.id)}
                    linkState={linkState}
                    extra={renderExtra?.(card)}
                  />
                ))}
              </ul>
            ))}
        </div>
      </div>
      {composer ? <div className="shrink-0 border-t border-slate-200 p-2">{composer}</div> : null}
    </section>
  );
}

export function ColumnCardComposer({
  columnLabel,
  pending,
  onCreate,
  onMoreOptions,
}: {
  columnLabel: string;
  pending: boolean;
  onCreate: (title: string) => Promise<void>;
  onMoreOptions: (draftTitle: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [error, setError] = useState<string | null>(null);

  const cancel = () => {
    setOpen(false);
    setTitle('');
    setError(null);
  };

  const submit = async () => {
    const trimmed = title.trim();
    if (!trimmed || pending) {
      return;
    }
    setError(null);
    try {
      await onCreate(trimmed);
      setTitle('');
      setOpen(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to add the card.');
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      void submit();
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="min-h-11 w-full rounded-xl px-2 text-left text-sm font-medium text-slate-700 hover:bg-white"
      >
        + Add a card
      </button>
    );
  }

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  return (
    <form onSubmit={onSubmit} className="space-y-2">
      <label className="block text-xs font-semibold text-slate-700" htmlFor={`add-${columnLabel}`}>
        Add a card to {columnLabel}
        <input
          id={`add-${columnLabel}`}
          autoFocus
          value={title}
          disabled={pending}
          onChange={(event) => setTitle(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Card title"
          className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
        />
      </label>
      {error ? (
        <p role="alert" className="text-xs text-rose-700">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={pending}
          className="min-h-11 rounded-xl bg-slate-900 px-3 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
        >
          Add card
        </button>
        <button
          type="button"
          onClick={() => onMoreOptions(title)}
          className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-sm font-medium text-slate-800 hover:bg-slate-50"
        >
          More options…
        </button>
      </div>
    </form>
  );
}

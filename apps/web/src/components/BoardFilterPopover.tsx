import { useEffect, useMemo, useRef, useState } from 'react';
import type { User } from '@agent-kanban/shared';
import {
  filterBoardOptions,
  type BoardFilterCounts,
  type BoardFilters,
} from '../lib/boardFilters.js';

export function BoardFilterPopover({
  open,
  onClose,
  filters,
  users,
  currentUserId,
  availableTags,
  counts,
  onPersonChange,
  onToggleTag,
  onClear,
}: {
  open: boolean;
  onClose: () => void;
  filters: BoardFilters;
  users: readonly User[];
  currentUserId: string;
  availableTags: readonly string[];
  counts: BoardFilterCounts;
  onPersonChange: (person: string) => void;
  onToggleTag: (tag: string) => void;
  onClear: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const [arrowed, setArrowed] = useState(false);

  const options = useMemo(
    () => filterBoardOptions(query, users, availableTags, filters.tags, currentUserId),
    [availableTags, currentUserId, filters.tags, query, users],
  );
  const choices = useMemo(
    () => [
      ...options.people.map((option) => ({
        kind: 'person' as const,
        token: option.token,
        label: option.label,
      })),
      ...options.tags.map((tag) => ({ kind: 'tag' as const, token: tag, label: `#${tag}` })),
    ],
    [options.people, options.tags],
  );
  const activeIndex = choices.length === 0 ? 0 : Math.min(highlight, choices.length - 1);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHighlight(0);
      setArrowed(false);
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (!open) {
      if (!dialog.open) {
        return;
      }
      const frame = window.requestAnimationFrame(() => {
        if (dialog.open) {
          dialog.close();
        }
      });
      return () => window.cancelAnimationFrame(frame);
    }
    const stopEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      event.preventDefault();
    };
    dialog.addEventListener('keydown', stopEscape, true);
    const timer = window.setTimeout(() => {
      if (!dialog.open) {
        dialog.showModal();
      }
      inputRef.current?.focus();
    }, 0);
    return () => {
      dialog.removeEventListener('keydown', stopEscape, true);
      window.clearTimeout(timer);
    };
  }, [open]);

  const toggleChoice = (index: number) => {
    const choice = choices[index];
    if (!choice) {
      return;
    }
    if (choice.kind === 'person') {
      onPersonChange(filters.person === choice.token ? 'all' : choice.token);
    } else {
      onToggleTag(choice.token);
    }
    setQuery('');
    setHighlight(0);
    setArrowed(false);
    inputRef.current?.focus();
  };

  return (
    <dialog
      ref={dialogRef}
      aria-label="Filter board"
      onCancel={(event) => {
        event.preventDefault();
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
      onClose={onClose}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl"
    >
      <form
        className="p-4"
        onSubmit={(event) => {
          event.preventDefault();
          const typed = query.trim().length > 0;
          if (!typed && !arrowed) {
            onClose();
            return;
          }
          toggleChoice(activeIndex);
        }}
      >
        <input
          ref={inputRef}
          aria-label="Filter people and tags"
          placeholder="Filter people and tags"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setHighlight(0);
            setArrowed(false);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              if (choices.length === 0) {
                return;
              }
              setArrowed(true);
              setHighlight((current) => {
                const index = Math.min(current, choices.length - 1);
                if (event.key === 'ArrowDown') {
                  return (index + 1) % choices.length;
                }
                return (index - 1 + choices.length) % choices.length;
              });
            }
          }}
          className="h-10 w-full rounded-xl border border-slate-300 px-3 text-sm"
        />
        <div className="mt-3 max-h-80 space-y-3 overflow-y-auto">
          <section aria-label="People">
            <h2 className="text-xs font-semibold tracking-wide text-slate-500 uppercase">People</h2>
            <ul className="mt-1">
              {options.people.map((option) => {
                const index = choices.findIndex(
                  (choice) => choice.kind === 'person' && choice.token === option.token,
                );
                const selected =
                  option.token === 'all'
                    ? filters.person === 'all'
                    : option.token === 'me'
                      ? filters.person === 'me'
                      : filters.person === option.token ||
                        users.some(
                          (user) =>
                            user.id === option.token &&
                            user.handle.toLowerCase() === filters.person,
                        );
                return (
                  <li key={option.token}>
                    <button
                      type="button"
                      aria-pressed={selected}
                      data-active={index === activeIndex ? 'true' : 'false'}
                      onClick={() => toggleChoice(index)}
                      className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-sm ${
                        index === activeIndex ? 'bg-sky-50' : 'hover:bg-slate-50'
                      }`}
                    >
                      <span>{option.label}</span>
                      <span className="text-xs text-slate-500 tabular-nums">
                        {counts.people[option.token] ?? 0}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
          <section aria-label="Tags">
            <h2 className="text-xs font-semibold tracking-wide text-slate-500 uppercase">Tags</h2>
            <p className="mt-1 text-xs text-slate-500">Matches cards with all selected tags</p>
            <ul className="mt-1">
              {options.tags.map((tag) => {
                const index = choices.findIndex(
                  (choice) => choice.kind === 'tag' && choice.token === tag,
                );
                const selected = filters.tags.includes(tag);
                return (
                  <li key={tag}>
                    <button
                      type="button"
                      aria-pressed={selected}
                      data-active={index === activeIndex ? 'true' : 'false'}
                      onClick={() => toggleChoice(index)}
                      className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-sm ${
                        index === activeIndex ? 'bg-sky-50' : 'hover:bg-slate-50'
                      }`}
                    >
                      <span>{`#${tag}`}</span>
                      <span className="text-xs text-slate-500 tabular-nums">
                        {counts.tags[tag] ?? 0}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        </div>
        <div className="mt-3 flex items-center justify-between gap-3 text-xs text-slate-500">
          <p>f open · x clear · bookmark this URL</p>
          <button
            type="button"
            onClick={onClear}
            className="rounded-lg px-2 py-1 font-semibold text-slate-700 hover:bg-slate-100"
          >
            Clear all
          </button>
        </div>
      </form>
    </dialog>
  );
}

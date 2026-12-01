import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Pencil } from 'lucide-react';
import {
  fieldSaveKeyStateFromEvent,
  fieldSavePlatform,
  formatFieldSaveHint,
  formatTitleSaveHint,
  isFieldSaveShortcut,
} from '../lib/fieldSaveShortcut.js';

function useInlineEdit(value: string) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [localError, setLocalError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const groupRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!editing) {
      setDraft(value);
    }
  }, [editing, value]);

  const discard = useCallback(() => {
    if (savingRef.current) {
      return;
    }
    setDraft(value);
    setLocalError(null);
    setEditing(false);
  }, [value]);

  useEffect(() => {
    if (!editing) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      if (savingRef.current) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Node) || groupRef.current?.contains(target)) {
        return;
      }
      discard();
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [discard, editing]);

  return {
    editing,
    setEditing,
    draft,
    setDraft,
    localError,
    setLocalError,
    savingRef,
    groupRef,
    discard,
  };
}

function focusField(field: HTMLInputElement | HTMLTextAreaElement | null) {
  if (!field) {
    return;
  }
  field.focus();
  const end = field.value.length;
  field.setSelectionRange(end, end);
}

export function ClickToEditTitle({
  value,
  onSave,
}: {
  value: string;
  onSave: (next: string) => Promise<void>;
}) {
  const edit = useInlineEdit(value);
  const inputRef = useRef<HTMLInputElement>(null);
  const platform = fieldSavePlatform();

  useEffect(() => {
    if (edit.editing) {
      focusField(inputRef.current);
    }
  }, [edit.editing]);

  const save = async () => {
    if (edit.savingRef.current) {
      return;
    }
    const trimmed = edit.draft.trim();
    if (!trimmed) {
      edit.setLocalError('Title cannot be empty.');
      return;
    }
    if (trimmed === value) {
      edit.setLocalError(null);
      edit.setEditing(false);
      return;
    }
    edit.savingRef.current = true;
    edit.setLocalError(null);
    try {
      await onSave(trimmed);
      edit.setEditing(false);
    } catch {
      // The panel surfaces the request error. Keep the draft open.
    } finally {
      edit.savingRef.current = false;
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      edit.discard();
      return;
    }
    const plainEnter =
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.altKey &&
      !event.repeat &&
      event.nativeEvent.isComposing !== true;
    if (plainEnter || isFieldSaveShortcut(fieldSaveKeyStateFromEvent(event))) {
      event.preventDefault();
      void save();
    }
  };

  return (
    <div
      id="main-content"
      ref={edit.groupRef}
      tabIndex={-1}
      data-inline-editor={edit.editing ? 'open' : undefined}
    >
      {edit.editing ? (
        <div>
          <input
            ref={inputRef}
            aria-label="Edit title"
            value={edit.draft}
            onChange={(event) => edit.setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2 text-lg font-semibold text-slate-900"
          />
          <div className="mt-1 flex items-center justify-between gap-2">
            <p className="text-xs text-slate-500">{formatTitleSaveHint(platform)}</p>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void save()}
              className="h-7 rounded-lg bg-slate-900 px-2.5 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Save
            </button>
          </div>
          {edit.localError ? (
            <p role="alert" className="mt-1 text-xs text-rose-700">
              {edit.localError}
            </p>
          ) : null}
        </div>
      ) : (
        <button
          type="button"
          aria-label={`${value}. Edit title`}
          onClick={() => edit.setEditing(true)}
          className="w-full rounded-lg px-1 py-0.5 text-left text-lg font-semibold wrap-break-word text-slate-900 hover:bg-slate-100"
        >
          {value}
        </button>
      )}
    </div>
  );
}

export function ClickToEditDescription({
  value,
  onSave,
}: {
  value: string;
  onSave: (next: string) => Promise<void>;
}) {
  const edit = useInlineEdit(value);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const platform = fieldSavePlatform();
  const empty = value.trim().length === 0;

  useEffect(() => {
    if (edit.editing) {
      focusField(inputRef.current);
    }
  }, [edit.editing]);

  const save = async () => {
    if (edit.savingRef.current) {
      return;
    }
    if (edit.draft === value) {
      edit.setEditing(false);
      return;
    }
    edit.savingRef.current = true;
    try {
      await onSave(edit.draft);
      edit.setEditing(false);
    } catch {
      // The panel surfaces the request error. Keep the draft open.
    } finally {
      edit.savingRef.current = false;
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      edit.discard();
      return;
    }
    if (isFieldSaveShortcut(fieldSaveKeyStateFromEvent(event))) {
      event.preventDefault();
      void save();
    }
  };

  return (
    <div ref={edit.groupRef} data-inline-editor={edit.editing ? 'open' : undefined}>
      <div className="mb-1 flex items-center gap-1.5">
        <h2 className="text-sm font-semibold text-slate-800">Description</h2>
        {edit.editing ? null : (
          <button
            type="button"
            aria-label="Edit description"
            onClick={() => edit.setEditing(true)}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      {edit.editing ? (
        <div>
          <textarea
            ref={inputRef}
            aria-label="Edit description"
            rows={4}
            value={edit.draft}
            onChange={(event) => edit.setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            className="w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900"
          />
          <div className="mt-1 flex items-center justify-between gap-2">
            <p className="text-xs text-slate-500">{formatFieldSaveHint('save', platform)}</p>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => void save()}
              className="h-7 rounded-lg bg-slate-900 px-2.5 text-xs font-semibold text-white hover:bg-slate-800"
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          aria-label={empty ? 'Add a description' : 'Edit description'}
          onClick={() => edit.setEditing(true)}
          className={[
            'w-full rounded-lg px-1 py-1 text-left text-sm whitespace-pre-wrap wrap-break-word',
            empty ? 'text-slate-400' : 'text-slate-800 hover:bg-slate-100',
          ].join(' ')}
        >
          {empty ? 'Add a description…' : value}
        </button>
      )}
    </div>
  );
}

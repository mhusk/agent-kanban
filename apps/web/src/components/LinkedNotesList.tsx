import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { MAX_NOTE_BODY_LENGTH } from '@agent-kanban/shared';
import { StickyNote } from 'lucide-react';
import { isApiError } from '../lib/api.js';

export interface EditableLinkedNote {
  id: string;
  title: string;
  body: string;
  updatedAt: string;
}

export interface SaveLinkedNoteInput {
  id: string;
  title: string;
  body: string;
  ifUpdatedAt: string;
}

const MAX_NOTE_TITLE_LENGTH = 300;

export function LinkedNotesList({
  notes,
  pending = false,
  loadError = false,
  onSaveNote,
}: {
  notes: readonly EditableLinkedNote[];
  pending?: boolean;
  loadError?: boolean;
  onSaveNote: (input: SaveLinkedNoteInput) => Promise<void>;
}) {
  return (
    <>
      {pending ? <p className="mt-3 text-xs text-slate-500">Loading notes…</p> : null}
      {loadError ? (
        <p role="alert" className="mt-3 text-xs text-rose-700">
          A linked note could not be loaded.
        </p>
      ) : null}
      <ul aria-label="Notes" className={notes.length > 0 ? 'mt-3 space-y-1' : undefined}>
        {notes.map((note) => (
          <LinkedNoteRow key={note.id} note={note} onSaveNote={onSaveNote} />
        ))}
      </ul>
    </>
  );
}

function LinkedNoteRow({
  note,
  onSaveNote,
}: {
  note: EditableLinkedNote;
  onSaveNote: (input: SaveLinkedNoteInput) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(note.title);
  const [body, setBody] = useState(note.body);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = () => {
    setTitle(note.title);
    setBody(note.body);
    setError(null);
    setEditing(true);
  };

  const cancel = () => {
    if (saving) {
      return;
    }
    setError(null);
    setEditing(false);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextTitle = title.trim();
    if (!nextTitle || saving) {
      return;
    }
    if (nextTitle === note.title && body === note.body) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setError(null);
    void onSaveNote({
      id: note.id,
      title: nextTitle,
      body,
      ifUpdatedAt: note.updatedAt,
    })
      .then(() => {
        setEditing(false);
      })
      .catch((err: unknown) => {
        setError(isApiError(err) ? err.message : 'Unable to save note.');
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    cancel();
  };

  if (!editing) {
    return (
      <li>
        <button
          type="button"
          onClick={open}
          className="flex min-w-0 items-center gap-1.5 text-left text-sm font-medium text-sky-700 underline"
        >
          <StickyNote className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{note.title}</span>
        </button>
      </li>
    );
  }

  return (
    <li>
      <form
        data-inline-editor="open"
        onSubmit={handleSubmit}
        onKeyDown={onKeyDown}
        className="space-y-1.5"
      >
        <label
          className="block text-xs font-semibold text-slate-700"
          htmlFor={`note-title-${note.id}`}
        >
          Title
        </label>
        <input
          id={`note-title-${note.id}`}
          aria-label="Note title"
          value={title}
          maxLength={MAX_NOTE_TITLE_LENGTH}
          autoFocus
          disabled={saving}
          onChange={(event) => setTitle(event.target.value)}
          className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-sm text-slate-900"
        />
        <label
          className="block text-xs font-semibold text-slate-700"
          htmlFor={`note-body-${note.id}`}
        >
          Body
        </label>
        <textarea
          id={`note-body-${note.id}`}
          aria-label="Note body"
          value={body}
          maxLength={MAX_NOTE_BODY_LENGTH}
          rows={4}
          disabled={saving}
          onChange={(event) => setBody(event.target.value)}
          className="w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900"
        />
        {error ? (
          <p role="alert" className="text-xs text-rose-700">
            {error}
          </p>
        ) : null}
        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            disabled={saving}
            onClick={cancel}
            className="h-8 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || title.trim().length === 0}
            className="h-8 rounded-lg bg-slate-900 px-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </li>
  );
}

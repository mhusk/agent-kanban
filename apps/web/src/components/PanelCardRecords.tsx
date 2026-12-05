import type { Attachment, Checklist, LinkAttachment } from '@agent-kanban/shared';
import { FileText } from 'lucide-react';
import { cardLinkKind } from '../lib/cardLink.js';
import { CardLinkMark, cardLinkKindLabel } from './CardLinkMark.js';
import { ChecklistItemDue } from './ChecklistItemDue.js';
import {
  LinkedNotesList,
  type EditableLinkedNote,
  type SaveLinkedNoteInput,
} from './LinkedNotesList.js';

export function PanelCardRecords({
  links,
  attachments,
  checklists,
  itemDrafts,
  pendingItemChecks,
  onToggleItem,
  onItemDueChange,
  onDeleteItem,
  onDraftChange,
  onAddItem,
  notes = [],
  notesPending = false,
  notesLoadError = false,
  onSaveNote = async () => undefined,
}: {
  links: readonly LinkAttachment[];
  attachments: readonly Attachment[];
  checklists: readonly Checklist[];
  itemDrafts: Readonly<Record<string, string>>;
  pendingItemChecks: Readonly<Record<string, boolean>>;
  onToggleItem: (input: { checklistId: string; itemId: string; checked: boolean }) => void;
  onItemDueChange: (input: { checklistId: string; itemId: string; due: string | null }) => void;
  onDeleteItem: (input: { checklistId: string; itemId: string }) => void;
  onDraftChange: (checklistId: string, value: string) => void;
  onAddItem: (checklistId: string, text: string) => void;
  notes?: readonly EditableLinkedNote[];
  notesPending?: boolean;
  notesLoadError?: boolean;
  onSaveNote?: (input: SaveLinkedNoteInput) => Promise<void>;
}) {
  return (
    <>
      {links.length > 0 || attachments.length > 0 ? (
        <ul className="mt-3 space-y-1">
          {links.map((link) => {
            const kindLabel = cardLinkKindLabel(cardLinkKind(link.url));
            const text = link.label ?? link.url;
            return (
              <li key={link.id}>
                <a
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={kindLabel ? `${kindLabel}: ${text}` : undefined}
                  className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-sky-700 underline"
                >
                  <CardLinkMark url={link.url} />
                  <span className="truncate">{text}</span>
                </a>
              </li>
            );
          })}
          {attachments.map((attachment) => (
            <li
              key={attachment.id}
              className="flex min-w-0 items-center gap-1.5 text-sm text-slate-700"
            >
              <FileText className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
              <span className="truncate">{attachment.fileName}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <LinkedNotesList
        notes={notes}
        pending={notesPending}
        loadError={notesLoadError}
        onSaveNote={onSaveNote}
      />
      {checklists.length > 0 ? (
        <section aria-labelledby="panel-checklists-heading" className="mt-4 space-y-3">
          <h2 id="panel-checklists-heading" className="text-xs font-semibold text-slate-500">
            Checklists
          </h2>
          {checklists.map((checklist) => {
            const draft = itemDrafts[checklist.id] ?? '';
            return (
              <div key={checklist.id}>
                <h3 className="text-sm font-semibold text-slate-900">{checklist.title}</h3>
                <ul className="mt-1">
                  {checklist.items.map((item) => {
                    const checked = pendingItemChecks[item.id] ?? item.checked;
                    return (
                      <li key={item.id} className="group/item flex items-center gap-2">
                        <label className="flex min-w-0 flex-1 items-center gap-2 py-1 text-sm">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(event) => {
                              onToggleItem({
                                checklistId: checklist.id,
                                itemId: item.id,
                                checked: event.target.checked,
                              });
                            }}
                            className="h-3.5 w-3.5 rounded border-slate-300"
                          />
                          <span
                            className={checked ? 'text-slate-400 line-through' : 'text-slate-800'}
                          >
                            {item.text}
                          </span>
                        </label>
                        <ChecklistItemDue
                          itemText={item.text}
                          due={item.due}
                          checked={checked}
                          size="compact"
                          onChange={(due) => {
                            onItemDueChange({
                              checklistId: checklist.id,
                              itemId: item.id,
                              due,
                            });
                          }}
                        />
                        <button
                          type="button"
                          aria-label={`Delete item ${item.text}`}
                          onClick={() =>
                            onDeleteItem({
                              checklistId: checklist.id,
                              itemId: item.id,
                            })
                          }
                          className="h-7 rounded-md px-1.5 text-xs text-slate-500 hover:bg-slate-100 hover:text-rose-700"
                        >
                          Remove
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <form
                  className="mt-1 flex gap-1.5"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const text = draft.trim();
                    if (text) {
                      onAddItem(checklist.id, text);
                    }
                  }}
                >
                  <input
                    type="text"
                    aria-label={`Add item to ${checklist.title}`}
                    placeholder="Add item"
                    value={draft}
                    onChange={(event) => onDraftChange(checklist.id, event.target.value)}
                    className="h-8 min-w-0 flex-1 rounded-lg border border-slate-300 px-2 text-sm"
                  />
                  <button
                    type="submit"
                    className="h-8 rounded-lg border border-slate-300 px-2 text-xs font-semibold text-slate-800"
                  >
                    Add
                  </button>
                </form>
              </div>
            );
          })}
        </section>
      ) : null}
    </>
  );
}

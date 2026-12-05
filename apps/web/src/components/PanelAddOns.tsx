import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Card, UpdateCardInput, User } from '@agent-kanban/shared';
import {
  ActionsMenu,
  AttachmentForm,
  ChecklistForm,
  FollowUpForm,
  RepeatForm,
  SnoozeForm,
} from './PanelAddOnForms.js';
import { TagPicker } from './TagPicker.js';

export type CardAddon =
  'members' | 'tags' | 'schedule' | 'checklist' | 'attachment' | 'follow-up' | 'actions';
type FieldPatch = Omit<UpdateCardInput, 'ifUpdatedAt' | 'note'>;

function sameTags(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((tag, index) => tag === right[index]);
}

function toggleUserId(ids: readonly string[], userId: string): string[] {
  return ids.includes(userId) ? ids.filter((id) => id !== userId) : [...ids, userId];
}

function toDateInput(due: string | null, dueHasTime: boolean): string {
  if (!due) {
    return '';
  }
  if (!dueHasTime) {
    return due.slice(0, 10);
  }
  const date = new Date(due);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromDateInput(raw: string, dueHasTime: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (!dueHasTime) {
    return trimmed.slice(0, 10);
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

export function PanelAddOns({
  card,
  users,
  onPatch,
  onCreateChecklist,
  files,
  onAddLink,
  onDeleteLink,
  onRenameLink,
  onUploadAttachment,
  onArchive,
  onRescore,
  activityOpen,
  onToggleActivity,
  timeZone,
  open,
  onOpenChange,
}: {
  card: Card;
  users: readonly User[];
  onPatch: (patch: FieldPatch) => Promise<void>;
  onCreateChecklist: (title: string) => Promise<void>;
  files: readonly { id: string; fileName: string }[];
  onAddLink: (url: string, label: string) => Promise<void>;
  onDeleteLink: (linkId: string) => Promise<void>;
  onRenameLink: (linkId: string, label: string | null) => Promise<void>;
  onUploadAttachment: (file: File) => Promise<void>;
  onArchive: () => Promise<void>;
  onRescore: () => Promise<void>;
  activityOpen: boolean;
  onToggleActivity: () => void;
  timeZone: string;
  open: CardAddon | null;
  onOpenChange: (panel: CardAddon | null) => void;
}) {
  const [pending, setPending] = useState(false);
  const pendingCount = useRef(0);
  const rootRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointer = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && rootRef.current?.contains(target)) {
        return;
      }
      if (target instanceof Element && target.closest('[data-card-chip]')) {
        return;
      }
      onOpenChange(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest('[data-link-title="editing"]')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(null);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, onOpenChange]);

  const run = async (patch: FieldPatch) => {
    pendingCount.current += 1;
    setPending(true);
    try {
      await onPatch(patch);
    } catch {
      // The panel surfaces the request error.
    } finally {
      pendingCount.current -= 1;
      setPending(pendingCount.current > 0);
    }
  };

  const toggle = (panel: CardAddon) => {
    onOpenChange(open === panel ? null : panel);
  };

  return (
    <nav
      ref={rootRef}
      aria-label="Add to card"
      className="relative z-10 min-h-0 overflow-visible border-l border-slate-200 px-2 pb-4"
    >
      <ul className="space-y-0.5">
        <li className="relative">
          <PanelButton
            label="Members"
            pressed={open === 'members'}
            onClick={() => toggle('members')}
          />
          {open === 'members' ? (
            <Popover label="Members">
              <MembersPanel card={card} users={users} pending={pending} onPatch={run} />
            </Popover>
          ) : null}
        </li>
        <li className="relative">
          <PanelButton label="Tags" pressed={open === 'tags'} onClick={() => toggle('tags')} />
          {open === 'tags' ? (
            <Popover label="Tags">
              <TagPicker
                id="panel-tags"
                value={card.tags}
                disabled={pending}
                onChange={(next) => {
                  if (sameTags(card.tags, next)) {
                    return;
                  }
                  void run({ tags: next });
                }}
              />
            </Popover>
          ) : null}
        </li>
        <li className="relative">
          <PanelButton
            label="Schedule"
            pressed={open === 'schedule'}
            onClick={() => toggle('schedule')}
          />
          {open === 'schedule' ? (
            <Popover label="Schedule" scroll>
              <div className="space-y-4">
                <ScheduleSection title="Due">
                  <DatesPanel card={card} pending={pending} onPatch={run} />
                </ScheduleSection>
                <ScheduleSection title="Repeat">
                  <RepeatForm card={card} disabled={pending} onPatch={run} />
                </ScheduleSection>
                <ScheduleSection title="Snooze">
                  <SnoozeForm card={card} disabled={pending} timeZone={timeZone} onPatch={run} />
                </ScheduleSection>
              </div>
            </Popover>
          ) : null}
        </li>
        <li className="relative">
          <PanelButton
            label="Checklist"
            pressed={open === 'checklist'}
            onClick={() => toggle('checklist')}
          />
          {open === 'checklist' ? (
            <Popover label="Checklist">
              <ChecklistForm disabled={pending} onCreate={onCreateChecklist} />
            </Popover>
          ) : null}
        </li>
        <li className="relative">
          <PanelButton
            label="Attachment"
            pressed={open === 'attachment'}
            onClick={() => toggle('attachment')}
          />
          {open === 'attachment' ? (
            <Popover label="Attachment">
              <AttachmentForm
                card={card}
                files={files}
                disabled={pending}
                onAddLink={onAddLink}
                onDeleteLink={onDeleteLink}
                onRenameLink={onRenameLink}
                onUpload={onUploadAttachment}
              />
            </Popover>
          ) : null}
        </li>
        {card.status === 'blocked' ? (
          <li className="relative">
            <PanelButton
              label="Follow-up"
              pressed={open === 'follow-up'}
              onClick={() => toggle('follow-up')}
            />
            {open === 'follow-up' ? (
              <Popover label="Follow-up">
                <FollowUpForm card={card} disabled={pending} onPatch={run} />
              </Popover>
            ) : null}
          </li>
        ) : null}
        <li className="relative">
          <PanelButton
            label="Actions"
            pressed={open === 'actions'}
            onClick={() => toggle('actions')}
          />
          {open === 'actions' ? (
            <Popover label="Actions">
              <ActionsMenu
                card={card}
                disabled={pending}
                activityOpen={activityOpen}
                onArchive={onArchive}
                onPin={() => run({ pinned: !card.pinned })}
                onRescore={onRescore}
                onToggleActivity={() => {
                  onToggleActivity();
                  onOpenChange(null);
                }}
              />
            </Popover>
          ) : null}
        </li>
      </ul>
    </nav>
  );
}

function PanelButton({
  label,
  pressed,
  onClick,
}: {
  label: string;
  pressed: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={pressed}
      onClick={onClick}
      className={[
        'h-8 w-full rounded-lg px-2 text-left text-xs font-medium',
        pressed ? 'bg-slate-200 text-slate-900' : 'text-slate-800 hover:bg-slate-100',
      ].join(' ')}
    >
      {label}
    </button>
  );
}

function Popover({
  label,
  scroll = false,
  children,
}: {
  label: string;
  scroll?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="region"
      aria-label={label}
      data-addon-popover="open"
      className={[
        'absolute top-0 right-full z-20 mr-2 w-72 rounded-xl border border-slate-200 bg-white p-3 shadow-lg outline-none',
        scroll ? 'max-h-[min(32rem,70vh)] overflow-y-auto' : null,
      ]
        .filter((value) => value !== null)
        .join(' ')}
    >
      <p className="mb-2 text-xs font-semibold text-slate-800">{label}</p>
      {children}
    </div>
  );
}

function ScheduleSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-xs font-semibold text-slate-800">{title}</h3>
      {children}
    </section>
  );
}

function MembersPanel({
  card,
  users,
  pending,
  onPatch,
}: {
  card: Card;
  users: readonly User[];
  pending: boolean;
  onPatch: (patch: FieldPatch) => Promise<void>;
}) {
  if (users.length === 0) {
    return <p className="text-xs text-slate-500">No household members.</p>;
  }

  return (
    <ul className="space-y-2">
      {users.map((member) => {
        const assigned = card.assignedUserIds.includes(member.id);
        const aware = card.awareUserIds.includes(member.id);
        return (
          <li key={member.id}>
            <p className="truncate text-xs font-medium text-slate-900">
              {member.displayName}{' '}
              <span className="font-normal text-slate-500">@{member.handle}</span>
            </p>
            <div className="mt-1 flex gap-1">
              <MembershipButton
                label="Assigned"
                pressed={assigned}
                disabled={pending}
                onClick={() => {
                  void onPatch({
                    assignedUserIds: toggleUserId(card.assignedUserIds, member.id),
                  });
                }}
              />
              <MembershipButton
                label="Aware"
                pressed={aware}
                disabled={pending}
                onClick={() => {
                  void onPatch({ awareUserIds: toggleUserId(card.awareUserIds, member.id) });
                }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function MembershipButton({
  label,
  pressed,
  disabled,
  onClick,
}: {
  label: string;
  pressed: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={[
        'h-7 rounded-lg px-2 text-xs font-semibold disabled:opacity-60',
        pressed
          ? 'bg-slate-900 text-white'
          : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
      ].join(' ')}
    >
      {label}
    </button>
  );
}

function DatesPanel({
  card,
  pending,
  onPatch,
}: {
  card: Card;
  pending: boolean;
  onPatch: (patch: FieldPatch) => Promise<void>;
}) {
  const [waitingDraft, setWaitingDraft] = useState(card.waitingOn ?? '');

  useEffect(() => {
    setWaitingDraft(card.waitingOn ?? '');
  }, [card.waitingOn]);

  const commitWaiting = () => {
    const next = waitingDraft.trim();
    if (next === (card.waitingOn ?? '')) {
      return;
    }
    void onPatch({ waitingOn: next.length > 0 ? next : null });
  };

  const setDue = (raw: string) => {
    const due = fromDateInput(raw, card.dueHasTime);
    if (raw.trim().length > 0 && due === null) {
      return;
    }
    if (due === null) {
      void onPatch({ due: null, dueHasTime: false, dueFirm: false });
      return;
    }
    void onPatch({ due, dueHasTime: card.dueHasTime });
  };

  const setHasTime = (nextHasTime: boolean) => {
    if (!card.due) {
      void onPatch({ dueHasTime: nextHasTime });
      return;
    }
    if (nextHasTime) {
      const day = toDateInput(card.due, false).slice(0, 10);
      const parsed = new Date(`${day}T09:00`);
      if (Number.isNaN(parsed.getTime())) {
        return;
      }
      void onPatch({ due: parsed.toISOString(), dueHasTime: true });
      return;
    }
    void onPatch({ due: toDateInput(card.due, true).slice(0, 10), dueHasTime: false });
  };

  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="panel-due" className="block text-xs font-semibold text-slate-700">
          Due date
        </label>
        <div className="mt-1 flex items-center gap-1">
          <input
            id="panel-due"
            type={card.dueHasTime ? 'datetime-local' : 'date'}
            value={toDateInput(card.due, card.dueHasTime)}
            disabled={pending}
            onChange={(event) => setDue(event.target.value)}
            className="h-8 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
          />
          {card.due ? (
            <button
              type="button"
              disabled={pending}
              onClick={() => setDue('')}
              className="h-8 rounded-lg border border-slate-300 px-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-60"
            >
              Clear
            </button>
          ) : null}
        </div>
        <div className="mt-2 flex flex-col gap-1">
          <label className="inline-flex h-7 items-center gap-2 text-xs font-medium text-slate-800">
            <input
              type="checkbox"
              checked={card.dueFirm}
              disabled={pending || card.due === null}
              onChange={(event) => {
                void onPatch({ dueFirm: event.target.checked });
              }}
              className="h-3.5 w-3.5 rounded border-slate-300 text-sky-600"
            />
            Firm deadline
          </label>
          <label className="inline-flex h-7 items-center gap-2 text-xs font-medium text-slate-800">
            <input
              type="checkbox"
              checked={card.dueHasTime}
              disabled={pending}
              onChange={(event) => setHasTime(event.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-300 text-sky-600"
            />
            Include time
          </label>
        </div>
      </div>
      <div>
        <label htmlFor="panel-waiting-on" className="block text-xs font-semibold text-slate-700">
          Waiting on
        </label>
        <input
          id="panel-waiting-on"
          type="text"
          maxLength={200}
          value={waitingDraft}
          disabled={pending}
          placeholder="Who or what"
          onChange={(event) => setWaitingDraft(event.target.value)}
          onBlur={commitWaiting}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') {
              return;
            }
            event.preventDefault();
            commitWaiting();
          }}
          className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
        />
      </div>
      <div>
        <label htmlFor="panel-check-back" className="block text-xs font-semibold text-slate-700">
          Check back
        </label>
        <div className="mt-1 flex items-center gap-1">
          <input
            id="panel-check-back"
            type="datetime-local"
            value={toDateInput(card.checkBackAt, true)}
            disabled={pending}
            onChange={(event) => {
              const next = fromDateInput(event.target.value, true);
              if (event.target.value.trim().length > 0 && next === null) {
                return;
              }
              void onPatch({ checkBackAt: next });
            }}
            className="h-8 min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
          />
          {card.checkBackAt ? (
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                void onPatch({ checkBackAt: null });
              }}
              className="h-8 rounded-lg border border-slate-300 px-2 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-60"
            >
              Clear
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

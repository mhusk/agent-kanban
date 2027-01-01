import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  computeCardAttention,
  formatWaitingOnSummary,
  isCardDeferred,
  type Card,
  type CardStatus,
  type UpdateCardInput,
  type User,
} from '@agent-kanban/shared';
import { X } from 'lucide-react';
import { useParams } from 'react-router-dom';
import { useRegisterDetailCard } from '../hooks/useListKeyboardNav.js';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import {
  addCardLink,
  addChecklistItem,
  archiveCard,
  changeCardStatus,
  completeCard,
  confirmAttachmentUpload,
  createCardComment,
  createChecklist,
  deleteCardLink,
  deleteChecklistItem,
  fetchAgentConnections,
  fetchCard,
  fetchCardActivity,
  fetchCardAttachments,
  fetchCardComments,
  fetchHouseholdUsers,
  fetchNote,
  isApiError,
  requestAttachmentUploadUrl,
  rescoreCard,
  updateCard,
  updateChecklistItem,
  updateNote,
  uploadFileToSignedUrl,
} from '../lib/api.js';
import { notesVisibleToViewer } from '../lib/linkedNotes.js';
import { useAppAuth } from '../lib/auth.js';
import { findCachedCard } from '../lib/cachedCard.js';
import { patchChecklistItem } from '../lib/checklistItemPatch.js';
import { fieldSavePlatform, formatFieldSaveHint } from '../lib/fieldSaveShortcut.js';
import { formatActivitySummary, formatActorLabel, formatDueMeta } from '../lib/format.js';
import { describeRecurrence } from '../lib/recurrenceUi.js';
import { cardLinkUrl, renamedCardLinks } from '../lib/cardLink.js';
import { compressAttachmentFile } from '../lib/imageCompression.js';
import { isEditableTarget } from '../lib/shortcuts.js';
import { formatNextActionLabel, formatSnoozeChips } from '../lib/scheduleUi.js';
import type { ChecklistItemMarkState } from './ChecklistItemMarks.js';
import { ClickToEditTitle } from './ClickToEditText.js';
import { DescriptionEditor } from './DescriptionEditor.js';
import { MentionTextarea } from './MentionTextarea.js';
import { type SaveLinkedNoteInput } from './LinkedNotesList.js';
import { PanelAddOns, type CardAddon } from './PanelAddOns.js';
import { PanelCardRecords } from './PanelCardRecords.js';

const STATUS_OPTIONS = [
  { status: 'todo', label: 'To-Do' },
  { status: 'doing', label: 'Doing' },
  { status: 'blocked', label: 'Blocked' },
] as const satisfies ReadonlyArray<{ status: CardStatus; label: string }>;

function errorMessage(err: unknown): string {
  if (isApiError(err)) {
    return err.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'Action failed. Please try again.';
}

function renderCommentText(text: string, knownHandles: ReadonlySet<string>) {
  const parts = text.split(/(?<![A-Za-z0-9._%+@-])(@[A-Za-z0-9][A-Za-z0-9_-]*)/g);
  return parts.map((part, index) => {
    if (part.startsWith('@') && knownHandles.has(part.slice(1).toLowerCase())) {
      return (
        <span key={index} className="font-medium text-sky-700">
          {part}
        </span>
      );
    }
    return part;
  });
}

function formatCommentTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(ms));
}

function Chip({
  label,
  tone = 'neutral',
  onClick,
  pressed = false,
  editorLabel,
}: {
  label: string;
  tone?: 'neutral' | 'danger' | 'sky' | 'amber';
  onClick?: () => void;
  pressed?: boolean;
  editorLabel?: string;
}) {
  const toneClass =
    tone === 'danger'
      ? 'bg-rose-50 text-rose-800'
      : tone === 'amber'
        ? 'bg-amber-100 text-amber-950'
        : tone === 'sky'
          ? 'bg-sky-50 text-sky-900'
          : 'bg-slate-100 text-slate-700';
  const hoverClass = onClick
    ? tone === 'danger'
      ? 'cursor-pointer hover:bg-rose-100'
      : tone === 'amber'
        ? 'cursor-pointer hover:bg-amber-200'
        : tone === 'sky'
          ? 'cursor-pointer hover:bg-sky-100'
          : 'cursor-pointer hover:bg-slate-200'
    : '';
  const className = `inline-flex h-6 max-w-full items-center truncate rounded-full px-2 text-xs font-medium ${toneClass} ${hoverClass}`;
  if (!onClick) {
    return <span className={className}>{label}</span>;
  }
  return (
    <button
      type="button"
      data-card-chip=""
      aria-expanded={pressed}
      aria-label={editorLabel ?? label}
      onClick={onClick}
      className={className}
    >
      {label}
    </button>
  );
}

export function DesktopCardPanel({ user, onClose }: { user: User; onClose: () => void }) {
  const { id: cardId = '' } = useParams<{ id: string }>();
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const [reasonOpen, setReasonOpen] = useState(false);
  const [addon, setAddon] = useState<CardAddon | null>(null);
  const [commentText, setCommentText] = useState('');
  const [commentFocused, setCommentFocused] = useState(false);
  const [itemDrafts, setItemDrafts] = useState<Record<string, string>>({});
  const [pendingItemMarks, setPendingItemMarks] = useState<Record<string, ChecklistItemMarkState>>(
    {},
  );
  const postLock = useRef(false);
  const saveChain = useRef(Promise.resolve());
  const platform = fieldSavePlatform();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const cardQuery = useQuery<Card>({
    queryKey: ['card', cardId],
    queryFn: ({ signal }) => fetchCard(getAccessToken, cardId, signal),
    enabled: cardId.length > 0,
    placeholderData: () => findCachedCard(queryClient, cardId),
  });

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  const connectionsQuery = useQuery({
    queryKey: ['agent-connections', user.id],
    queryFn: ({ signal }) => fetchAgentConnections(getAccessToken, signal),
    staleTime: 60_000,
  });

  const commentsQuery = useQuery({
    queryKey: ['card-comments', cardId],
    queryFn: ({ signal }) => fetchCardComments(getAccessToken, cardId, signal),
    enabled: cardId.length > 0,
  });

  const attachmentsQuery = useQuery({
    queryKey: ['card-attachments', cardId],
    queryFn: ({ signal }) => fetchCardAttachments(getAccessToken, cardId, signal),
    enabled: cardId.length > 0,
  });

  const linkedNoteIds = cardQuery.error ? [] : (cardQuery.data?.linkedNoteIds ?? []);
  const noteQueries = useQueries({
    queries: linkedNoteIds.map((noteId) => ({
      queryKey: ['note', noteId],
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchNote(getAccessToken, noteId, signal),
      enabled: noteId.length > 0,
      retry: (failureCount: number, error: unknown) =>
        !(isApiError(error) && error.status === 404) && failureCount < 2,
    })),
  });

  const users = useMemo(() => usersQuery.data ?? [], [usersQuery.data]);
  const mentionUsers = useMemo(() => (users.length > 0 ? users : [user]), [users, user]);
  const mentionConnections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const knownHandles = useMemo(() => {
    const handles = mentionUsers.map((member) => member.handle.toLowerCase());
    for (const connection of mentionConnections) {
      if (!connection.revoked && connection.handle) {
        handles.push(connection.handle.toLowerCase());
      }
    }
    return new Set(handles);
  }, [mentionUsers, mentionConnections]);
  const usersById = useMemo(() => new Map(users.map((member) => [member.id, member])), [users]);
  const card = cardQuery.data ?? null;

  useRegisterDetailCard(card);

  const invalidateCardData = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['card', cardId] }),
      queryClient.invalidateQueries({ queryKey: ['card-comments', cardId] }),
      queryClient.invalidateQueries({ queryKey: ['card-attachments', cardId] }),
      queryClient.invalidateQueries({ queryKey: ['card-activity', cardId] }),
      invalidateCardsAndTags(queryClient),
    ]);
  };

  const reportError = (err: unknown) => {
    setNotice(null);
    setActionError(errorMessage(err));
  };

  const activityQuery = useQuery({
    queryKey: ['card-activity', cardId],
    queryFn: ({ signal }) => fetchCardActivity(getAccessToken, cardId, signal),
    enabled: activityOpen && cardId.length > 0,
  });

  const savePatch = (patch: Omit<UpdateCardInput, 'ifUpdatedAt' | 'note'>) => {
    const run = saveChain.current.then(async () => {
      const current = queryClient.getQueryData<Card>(['card', cardId]) ?? card;
      if (!current) {
        throw new Error('Card not loaded');
      }
      const updated = await updateCard(getAccessToken, cardId, {
        ...patch,
        ifUpdatedAt: current.updatedAt,
      });
      queryClient.setQueryData(['card', cardId], updated);
      setActionError(null);
      void invalidateCardData();
    });
    saveChain.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run.catch((err: unknown) => {
      reportError(err);
      throw err;
    });
  };

  const saveField = (patch: { title: string } | { description: string }) => savePatch(patch);

  const runCardTask = (task: (current: Card) => Promise<Card | void>) => {
    const run = saveChain.current.then(async () => {
      const current = queryClient.getQueryData<Card>(['card', cardId]) ?? card;
      if (!current) {
        throw new Error('Card not loaded');
      }
      const updated = await task(current);
      if (updated) {
        queryClient.setQueryData(['card', cardId], updated);
      }
      setActionError(null);
      void invalidateCardData();
    });
    saveChain.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run.catch((err: unknown) => {
      reportError(err);
      throw err;
    });
  };

  const createChecklistTask = (title: string) =>
    runCardTask(async () => {
      const result = await createChecklist(getAccessToken, cardId, { title });
      return result.card;
    });

  const addLinkTask = (url: string, label: string) =>
    runCardTask(async () => {
      const result = await addCardLink(getAccessToken, cardId, {
        url,
        ...(label.length > 0 ? { label } : {}),
      });
      return result.card;
    });

  const deleteLinkTask = (linkId: string) =>
    runCardTask(async () => {
      const result = await deleteCardLink(getAccessToken, cardId, linkId);
      return result.card;
    });

  const renameLinkTask = (linkId: string, label: string | null) =>
    runCardTask(async (current) => {
      const links = renamedCardLinks(current.links, linkId, label);
      if (!links) {
        return;
      }
      return updateCard(getAccessToken, cardId, {
        links,
        ifUpdatedAt: current.updatedAt,
      });
    });

  const addLinkRef = useRef(addLinkTask);
  addLinkRef.current = addLinkTask;
  const pendingLinksRef = useRef(new Set<string>());

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) {
        return;
      }
      const url = cardLinkUrl(event.clipboardData?.getData('text/plain') ?? '');
      if (!url) {
        return;
      }
      const current = queryClient.getQueryData<Card>(['card', cardId]);
      event.preventDefault();
      if (current?.links.some((link) => link.url === url) || pendingLinksRef.current.has(url)) {
        return;
      }
      pendingLinksRef.current.add(url);
      void addLinkRef.current(url, '').finally(() => {
        pendingLinksRef.current.delete(url);
      });
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [cardId, queryClient]);

  const uploadAttachmentTask = (file: File) =>
    runCardTask(async () => {
      const prepared = await compressAttachmentFile(file);
      const { attachmentId, uploadUrl } = await requestAttachmentUploadUrl(getAccessToken, cardId, {
        fileName: prepared.fileName,
        contentType: prepared.contentType,
        size: prepared.size,
      });
      await uploadFileToSignedUrl(uploadUrl, prepared.file, prepared.contentType);
      await confirmAttachmentUpload(getAccessToken, cardId, attachmentId);
    });

  const archiveTask = () =>
    runCardTask(async (current) =>
      archiveCard(getAccessToken, cardId, !current.archived, { ifUpdatedAt: current.updatedAt }),
    );

  const rescoreTask = () =>
    runCardTask(async (current) => {
      const updated = await rescoreCard(getAccessToken, cardId, { ifUpdatedAt: current.updatedAt });
      setNotice('AI rescore requested. The priority score was cleared.');
      return updated;
    });

  const statusMutation = useMutation({
    mutationFn: (nextStatus: CardStatus) => {
      const current = queryClient.getQueryData<Card>(['card', cardId]) ?? card;
      return changeCardStatus(getAccessToken, cardId, nextStatus, {
        ifUpdatedAt: current?.updatedAt,
      });
    },
    onMutate: async (nextStatus) => {
      await queryClient.cancelQueries({ queryKey: ['card', cardId] });
      const previousCard = queryClient.getQueryData<Card>(['card', cardId]);
      if (previousCard) {
        queryClient.setQueryData<Card>(['card', cardId], { ...previousCard, status: nextStatus });
      }
      return { previousCard };
    },
    onSuccess: (updatedCard) => {
      queryClient.setQueryData(['card', cardId], updatedCard);
      setActionError(null);
    },
    onError: (err, _vars, context) => {
      if (context?.previousCard) {
        queryClient.setQueryData(['card', cardId], context.previousCard);
      }
      reportError(err);
    },
    onSettled: () => {
      void invalidateCardData();
    },
  });

  const completeMutation = useMutation({
    mutationFn: () => {
      const current = queryClient.getQueryData<Card>(['card', cardId]) ?? card;
      return completeCard(getAccessToken, cardId, { ifUpdatedAt: current?.updatedAt });
    },
    onSuccess: async (result) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setActionError(null);
      await invalidateCardData();
    },
    onError: reportError,
  });

  const toggleItemMutation = useMutation({
    mutationFn: ({
      checklistId,
      itemId,
      checked,
      declined,
    }: {
      checklistId: string;
      itemId: string;
      checked: boolean;
      declined: boolean;
    }) => updateChecklistItem(getAccessToken, cardId, checklistId, itemId, { checked, declined }),
    onMutate: async ({ checklistId, itemId, checked, declined }) => {
      await queryClient.cancelQueries({ queryKey: ['card', cardId] });
      const previousCard = queryClient.getQueryData<Card>(['card', cardId]);
      if (previousCard) {
        queryClient.setQueryData<Card>(
          ['card', cardId],
          patchChecklistItem(previousCard, checklistId, itemId, { checked, declined }),
        );
      }
      return { previousCard };
    },
    onError: (err, variables, context) => {
      if (context?.previousCard) {
        queryClient.setQueryData(['card', cardId], context.previousCard);
      }
      setPendingItemMarks((prev) => {
        const next = { ...prev };
        delete next[variables.itemId];
        return next;
      });
      reportError(err);
    },
    onSuccess: (result, variables) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setPendingItemMarks((prev) => {
        const next = { ...prev };
        delete next[variables.itemId];
        return next;
      });
      setActionError(null);
    },
    onSettled: () => {
      void invalidateCardData();
    },
  });

  const updateItemDueMutation = useMutation({
    mutationFn: ({
      checklistId,
      itemId,
      due,
    }: {
      checklistId: string;
      itemId: string;
      due: string | null;
    }) => updateChecklistItem(getAccessToken, cardId, checklistId, itemId, { due }),
    onMutate: async ({ checklistId, itemId, due }) => {
      await queryClient.cancelQueries({ queryKey: ['card', cardId] });
      const previousCard = queryClient.getQueryData<Card>(['card', cardId]);
      if (previousCard) {
        queryClient.setQueryData<Card>(
          ['card', cardId],
          patchChecklistItem(previousCard, checklistId, itemId, { due }),
        );
      }
      return { previousCard };
    },
    onError: (err, _variables, context) => {
      if (context?.previousCard) {
        queryClient.setQueryData(['card', cardId], context.previousCard);
      }
      reportError(err);
    },
    onSuccess: (result) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setActionError(null);
    },
    onSettled: () => {
      void invalidateCardData();
    },
  });

  const addChecklistItemMutation = useMutation({
    mutationFn: ({ checklistId, text }: { checklistId: string; text: string }) =>
      addChecklistItem(getAccessToken, cardId, checklistId, { text }),
    onSuccess: (result, variables) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setItemDrafts((prev) => ({ ...prev, [variables.checklistId]: '' }));
      setActionError(null);
      void invalidateCardData();
    },
    onError: reportError,
  });

  const deleteItemMutation = useMutation({
    mutationFn: ({ checklistId, itemId }: { checklistId: string; itemId: string }) =>
      deleteChecklistItem(getAccessToken, cardId, checklistId, itemId),
    onSuccess: async (result) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setActionError(null);
      await invalidateCardData();
    },
    onError: reportError,
  });

  const postCommentMutation = useMutation({
    mutationFn: (text: string) => createCardComment(getAccessToken, cardId, text),
    onSuccess: async () => {
      setCommentText('');
      setActionError(null);
      await invalidateCardData();
    },
    onError: reportError,
  });

  const postComment = () => {
    if (postLock.current || postCommentMutation.isPending) {
      return;
    }
    const trimmed = commentText.trim();
    if (!trimmed) {
      return;
    }
    postLock.current = true;
    postCommentMutation.mutate(trimmed, {
      onSettled: () => {
        postLock.current = false;
      },
    });
  };

  if (cardQuery.isPending) {
    return (
      <section className="h-full p-4" aria-busy="true" aria-label="Loading card details">
        <div className="h-8 w-40 animate-pulse rounded-lg bg-slate-200" />
        <div className="mt-4 h-24 animate-pulse rounded-xl bg-slate-200" />
      </section>
    );
  }

  if (cardQuery.error || !card) {
    const isNotFound = isApiError(cardQuery.error) && cardQuery.error.status === 404;
    return (
      <section className="flex h-full flex-col p-4">
        <div className="flex justify-end">
          <CloseButton onClose={onClose} />
        </div>
        <h1 id="main-content" tabIndex={-1} className="text-lg font-semibold text-slate-900">
          {isNotFound ? 'Card not found' : 'Unable to load card'}
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          {isNotFound
            ? 'This card does not exist or is not shared with your account.'
            : errorMessage(cardQuery.error)}
        </p>
      </section>
    );
  }

  const due = formatDueMeta(card);
  const assigned = card.assignedUserIds.flatMap((userId) => {
    const member = usersById.get(userId);
    return member ? [member.displayName] : [];
  });
  const cadence = card.recurrence ? describeRecurrence(card.recurrence) : null;
  const now = new Date();
  const attention = computeCardAttention(card, { now, timeZone });
  const waitingOnSummary = formatWaitingOnSummary(card.waitingOn);
  const nextActionChip: {
    label: string;
    tone: 'neutral' | 'sky' | 'amber';
    editorLabel: string;
  } | null = (() => {
    if (card.nextActionAt === null) {
      return null;
    }
    if (card.nextActionReason === 'deferred') {
      if (!isCardDeferred(card, now)) {
        return null;
      }
      return {
        label: formatSnoozeChips(card.nextActionAt, timeZone, now).snoozedLabel,
        tone: 'neutral',
        editorLabel: 'Edit snooze',
      };
    }
    if (card.nextActionReason === 'not_yet_actionable') {
      if (Date.parse(card.nextActionAt) <= now.getTime()) {
        return null;
      }
      return {
        label: formatNextActionLabel(card.nextActionAt, 'not_yet_actionable', timeZone, now),
        tone: 'neutral',
        editorLabel: 'Edit next action',
      };
    }
    if (card.nextActionReason === 'waiting_on_person' || card.nextActionReason === 'follow_up') {
      return {
        label: formatNextActionLabel(card.nextActionAt, card.nextActionReason, timeZone, now),
        tone:
          attention.state === 'resurfaced'
            ? 'amber'
            : card.nextActionReason === 'follow_up'
              ? 'sky'
              : 'neutral',
        editorLabel: 'Edit next action',
      };
    }
    return null;
  })();
  const comments = commentsQuery.data ?? [];
  const attachments = attachmentsQuery.data ?? [];
  const linkedNotes = notesVisibleToViewer(
    card.linkedNoteIds,
    noteQueries.map((query, index) => ({
      id: card.linkedNoteIds[index] ?? '',
      note: query.data ?? null,
    })),
  );
  const notesPending =
    card.linkedNoteIds.length > 0 &&
    linkedNotes.length === 0 &&
    noteQueries.some((query) => query.isPending);
  const notesLoadError = noteQueries.some(
    (query) => query.isError && !(isApiError(query.error) && query.error.status === 404),
  );
  const saveLinkedNote = (input: SaveLinkedNoteInput) =>
    updateNote(getAccessToken, input.id, {
      title: input.title,
      body: input.body,
      ifUpdatedAt: input.ifUpdatedAt,
    }).then((updated) => {
      queryClient.setQueryData(['note', input.id], updated);
      setActionError(null);
    });
  const completeLabel =
    card.recurrence === null && card.status === 'done'
      ? 'Reopen to To-Do'
      : card.recurrence !== null
        ? 'Complete & Reset'
        : 'Complete';
  const toggleAddon = (panel: CardAddon) => {
    setAddon((current) => (current === panel ? null : panel));
  };

  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(0,1fr)_11.5rem] grid-rows-[auto_minmax(0,1fr)]">
      <div className="col-span-2 flex justify-end px-2 pt-2">
        <CloseButton onClose={onClose} />
      </div>

      <div className="min-h-0 overflow-y-auto px-4 pt-2 pb-6">
        <ClickToEditTitle value={card.title} onSave={(title) => saveField({ title })} />

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <div role="group" aria-label="Card status" className="flex flex-wrap gap-1">
            {STATUS_OPTIONS.map((option) => {
              const active = card.status === option.status;
              return (
                <button
                  key={option.status}
                  type="button"
                  aria-pressed={active}
                  disabled={statusMutation.isPending}
                  onClick={() => statusMutation.mutate(option.status)}
                  className={[
                    'h-8 rounded-lg px-2.5 text-xs font-semibold',
                    active
                      ? 'bg-slate-900 text-white'
                      : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
                  ].join(' ')}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            disabled={
              completeLabel === 'Reopen to To-Do'
                ? statusMutation.isPending
                : completeMutation.isPending
            }
            onClick={() => {
              if (completeLabel === 'Reopen to To-Do') {
                statusMutation.mutate('todo');
                return;
              }
              completeMutation.mutate();
            }}
            className="h-8 rounded-lg bg-emerald-700 px-3 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-60"
          >
            {completeLabel}
          </button>
        </div>

        <div className="mt-3 flex flex-wrap gap-1.5">
          {card.archived ? (
            <Chip
              label="Archived"
              pressed={addon === 'actions'}
              editorLabel="Edit archive"
              onClick={() => toggleAddon('actions')}
            />
          ) : null}
          {due ? (
            <Chip
              tone={due.isOverdue ? 'danger' : 'neutral'}
              label={due.isFirm ? `${due.label} · Firm` : due.label}
              pressed={addon === 'schedule'}
              editorLabel="Edit due date"
              onClick={() => toggleAddon('schedule')}
            />
          ) : null}
          {assigned.map((name) => (
            <Chip
              key={name}
              label={name}
              pressed={addon === 'members'}
              editorLabel="Edit members"
              onClick={() => toggleAddon('members')}
            />
          ))}
          {card.tags.map((tag) => (
            <Chip
              key={tag}
              label={`#${tag}`}
              pressed={addon === 'tags'}
              editorLabel="Edit tags"
              onClick={() => toggleAddon('tags')}
            />
          ))}
          {card.priorityScore !== null ? (
            <button
              type="button"
              aria-expanded={reasonOpen}
              onClick={() => setReasonOpen((open) => !open)}
              className="inline-flex h-6 items-center rounded-full bg-sky-50 px-2 text-xs font-semibold text-sky-900 tabular-nums"
            >
              Priority {card.priorityScore}
            </button>
          ) : null}
          {waitingOnSummary ? (
            <Chip
              label={`Waiting on ${waitingOnSummary}`}
              pressed={addon === 'schedule'}
              editorLabel="Edit waiting on"
              onClick={() => toggleAddon('schedule')}
            />
          ) : null}
          {cadence ? (
            <Chip
              label={cadence}
              pressed={addon === 'schedule'}
              editorLabel="Edit repeat"
              onClick={() => toggleAddon('schedule')}
            />
          ) : null}
          {nextActionChip ? (
            <Chip
              tone={nextActionChip.tone}
              label={nextActionChip.label}
              pressed={addon === 'schedule'}
              editorLabel={nextActionChip.editorLabel}
              onClick={() => toggleAddon('schedule')}
            />
          ) : null}
          {card.links.length + attachments.length > 0 ? (
            <Chip
              label={
                card.links.length + attachments.length === 1
                  ? '1 attachment'
                  : `${card.links.length + attachments.length} attachments`
              }
              pressed={addon === 'attachment'}
              editorLabel="Edit attachments"
              onClick={() => toggleAddon('attachment')}
            />
          ) : null}
        </div>
        {reasonOpen && card.priorityReason ? (
          <p className="mt-1 px-1 text-xs text-slate-600">{card.priorityReason}</p>
        ) : null}

        {actionError ? (
          <p role="alert" className="mt-3 text-sm text-rose-700">
            {actionError}
          </p>
        ) : null}
        {notice ? <p className="mt-3 text-sm text-slate-600">{notice}</p> : null}

        <div className="mt-4">
          <DescriptionEditor
            value={card.description}
            onSave={(description) => saveField({ description })}
          />
        </div>

        <PanelCardRecords
          links={card.links}
          attachments={attachments}
          notes={linkedNotes}
          notesPending={notesPending}
          notesLoadError={notesLoadError}
          onSaveNote={saveLinkedNote}
          checklists={card.checklists}
          itemDrafts={itemDrafts}
          pendingItemMarks={pendingItemMarks}
          onToggleItem={(input) => {
            setPendingItemMarks((prev) => ({
              ...prev,
              [input.itemId]: { checked: input.checked, declined: input.declined },
            }));
            toggleItemMutation.mutate(input);
          }}
          onItemDueChange={(input) => updateItemDueMutation.mutate(input)}
          onDeleteItem={(input) => deleteItemMutation.mutate(input)}
          onDraftChange={(checklistId, value) =>
            setItemDrafts((prev) => ({ ...prev, [checklistId]: value }))
          }
          onAddItem={(checklistId, text) => addChecklistItemMutation.mutate({ checklistId, text })}
        />

        <section aria-label="Comments" className="mt-4 space-y-2">
          {comments.length > 0 ? (
            <ul className="space-y-2">
              {comments.map((comment) => (
                <li key={comment.id}>
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-900">
                      {formatActorLabel(comment, usersById)}
                    </span>
                    <span className="shrink-0 text-slate-500">
                      {formatCommentTime(comment.createdAt)}
                    </span>
                  </div>
                  <p className="text-sm whitespace-pre-wrap wrap-break-word text-slate-800">
                    {renderCommentText(comment.text, knownHandles)}
                  </p>
                </li>
              ))}
            </ul>
          ) : null}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              postComment();
            }}
            onFocus={() => setCommentFocused(true)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) {
                setCommentFocused(false);
              }
            }}
          >
            {commentFocused ? (
              <p className="mb-1 text-xs text-slate-500">{formatFieldSaveHint('post', platform)}</p>
            ) : null}
            <MentionTextarea
              ariaLabel="Add a comment"
              rows={2}
              value={commentText}
              onChange={setCommentText}
              users={mentionUsers}
              connections={mentionConnections}
              placeholder={`Comment as @${user.handle}`}
              onSaveKey={postComment}
              className="w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900"
            />
            <div className="mt-1 flex justify-end">
              <button
                type="submit"
                disabled={postCommentMutation.isPending}
                className="h-8 rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
              >
                {postCommentMutation.isPending ? 'Posting…' : 'Post'}
              </button>
            </div>
          </form>
        </section>

        {activityOpen ? (
          <section aria-label="Activity" className="mt-4 space-y-2">
            <h2 className="text-xs font-semibold text-slate-500">Activity</h2>
            {activityQuery.isPending ? <p className="text-xs text-slate-500">Loading…</p> : null}
            {activityQuery.isError ? (
              <p role="alert" className="text-sm text-rose-700">
                {errorMessage(activityQuery.error)}
              </p>
            ) : null}
            {activityQuery.data && activityQuery.data.activity.length === 0 ? (
              <p className="text-xs text-slate-500">No activity recorded yet.</p>
            ) : null}
            {activityQuery.data && activityQuery.data.activity.length > 0 ? (
              <ul className="space-y-2">
                {activityQuery.data.activity.map((entry) => {
                  const summary = formatActivitySummary(entry, usersById);
                  return (
                    <li key={entry.id} className="text-xs text-slate-700">
                      <div className="flex items-baseline justify-between gap-2">
                        <span>
                          <strong className="font-semibold text-slate-900">
                            {formatActorLabel(entry, usersById)}
                          </strong>{' '}
                          {summary.headline}
                        </span>
                        <span className="shrink-0 text-slate-500">
                          {formatCommentTime(entry.createdAt)}
                        </span>
                      </div>
                      {summary.details.length > 0 ? (
                        <ul className="mt-0.5 space-y-0.5 pl-3 text-slate-600">
                          {summary.details.map((detail, index) => (
                            <li key={`${entry.id}-${index}`}>{detail}</li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </section>
        ) : null}
      </div>

      <PanelAddOns
        card={card}
        users={users}
        onPatch={savePatch}
        onCreateChecklist={createChecklistTask}
        files={attachments}
        onAddLink={addLinkTask}
        onDeleteLink={deleteLinkTask}
        onRenameLink={renameLinkTask}
        onUploadAttachment={uploadAttachmentTask}
        onArchive={archiveTask}
        onRescore={rescoreTask}
        activityOpen={activityOpen}
        onToggleActivity={() => setActivityOpen((open) => !open)}
        timeZone={timeZone}
        open={addon}
        onOpenChange={setAddon}
      />
    </div>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button
      type="button"
      aria-label="Close"
      onClick={onClose}
      className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200 hover:text-slate-900"
    >
      <X className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}

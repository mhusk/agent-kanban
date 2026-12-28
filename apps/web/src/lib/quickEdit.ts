import type { BulkCardUpdateItem, Card, CardStatus } from '@agent-kanban/shared';
import type { GlobalShortcutAction, QuickEditKind } from './shortcuts.js';

export function quickEditKindFromAction(action: GlobalShortcutAction): QuickEditKind | null {
  switch (action) {
    case 'edit-status':
      return 'status';
    case 'edit-members':
      return 'members';
    case 'edit-tags':
      return 'tags';
    case 'edit-due':
      return 'due';
    case 'edit-snooze':
      return 'snooze';
    case 'new-card':
    case 'focus-search':
    case 'toggle-cheatsheet':
    case 'command-palette':
    case 'archive':
    case 'assign-me':
    case 'pin':
    case 'rescore':
    case 'complete':
    case 'toggle-filters':
    case 'clear-filters':
      return null;
    default: {
      const neverAction: never = action;
      return neverAction;
    }
  }
}

export function localDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function dueIsoFromLocalDate(dateKey: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return null;
  }
  return `${dateKey}T00:00:00.000Z`;
}

export function dueIsoDaysFromToday(now: Date, offsetDays: number): string {
  const next = new Date(now.getTime());
  next.setDate(next.getDate() + offsetDays);
  return `${localDateKey(next)}T00:00:00.000Z`;
}

export function snoozeIsoFromLocalInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

export function sharedTags(cards: readonly Card[]): string[] {
  const first = cards[0];
  if (!first) {
    return [];
  }
  return first.tags.filter((tag) => cards.every((card) => card.tags.includes(tag)));
}

export function tagDeltaUpdates(
  cards: readonly Card[],
  previous: readonly string[],
  next: readonly string[],
): BulkCardUpdateItem[] {
  const added = next.filter((tag) => !previous.includes(tag));
  const removed = previous.filter((tag) => !next.includes(tag));
  if (added.length === 0 && removed.length === 0) {
    return [];
  }
  return cards.map((card) => ({
    cardId: card.id,
    ...(added.length > 0 ? { addTags: added } : {}),
    ...(removed.length > 0 ? { removeTags: removed } : {}),
  }));
}

export function memberToggleUpdates(
  cards: readonly Card[],
  userId: string,
  field: 'assignedUserIds' | 'awareUserIds',
): BulkCardUpdateItem[] {
  const allHave = cards.every((card) => card[field].includes(userId));
  return cards.map((card) => {
    const current = card[field];
    const next = allHave
      ? current.filter((id) => id !== userId)
      : current.includes(userId)
        ? current
        : [...current, userId];
    if (field === 'assignedUserIds') {
      return { cardId: card.id, assignedUserIds: next };
    }
    return { cardId: card.id, awareUserIds: next };
  });
}

export function dueUpdates(cards: readonly Card[], due: string | null): BulkCardUpdateItem[] {
  return cards.map((card) => ({
    cardId: card.id,
    due,
    dueHasTime: false,
    ...(due === null ? { dueFirm: false } : {}),
  }));
}

export function firmToggleUpdates(cards: readonly Card[]): BulkCardUpdateItem[] {
  const nextFirm = !cards.every((card) => card.dueFirm);
  return cards.map((card) => ({ cardId: card.id, dueFirm: nextFirm }));
}

export function snoozeUpdates(
  cards: readonly Card[],
  deferUntil: string | null,
): BulkCardUpdateItem[] {
  return cards.map((card) => ({
    cardId: card.id,
    nextActionAt: deferUntil,
    nextActionReason: deferUntil === null ? null : 'deferred',
  }));
}

export function statusUpdates(
  cards: readonly Card[],
  status: Exclude<CardStatus, 'done'>,
): BulkCardUpdateItem[] {
  return cards.map((card) => ({ cardId: card.id, status }));
}

export function perCardStatusUndo(cards: readonly Card[]): BulkCardUpdateItem[] {
  return cards.map((card) => ({
    cardId: card.id,
    status: card.status,
    pinned: card.pinned,
  }));
}

export function commandMatches(label: string, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) {
    return true;
  }
  const haystack = label.toLowerCase();
  if (haystack.includes(needle)) {
    return true;
  }
  let index = 0;
  for (const char of needle) {
    const found = haystack.indexOf(char, index);
    if (found < 0) {
      return false;
    }
    index = found + 1;
  }
  return true;
}

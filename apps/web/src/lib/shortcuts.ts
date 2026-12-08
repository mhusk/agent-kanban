import type { BulkCardUpdateItem, Card, CardStatus } from '@agent-kanban/shared';

export const CHORD_WINDOW_MS = 800;

export const EDITABLE_TARGET_SELECTOR = 'input, textarea, select, [contenteditable="true"]';
export const DIALOG_SELECTOR = 'dialog';
export const ROLE_DIALOG_SELECTOR = '[role="dialog"]';
export const SEARCH_INPUT_SELECTOR = 'input[aria-label="Search cards"]';

export const NAV_CHORD_ROUTES = {
  t: '/',
  a: '/active',
  r: '/schedule',
  y: '/analytics',
  d: '/done',
  s: '/settings',
} as const;

export type NavChordKey = keyof typeof NAV_CHORD_ROUTES;

export interface KeyIntent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
}

export interface ChordState {
  leader: 'g';
  startedAt: number;
}

export type ListShortcutAction =
  | 'cursor-down'
  | 'cursor-up'
  | 'cursor-left'
  | 'cursor-right'
  | 'move-left'
  | 'move-right'
  | 'move-up'
  | 'move-down'
  | 'toggle-selection'
  | 'open-card'
  | 'escape';

export type QuickEditKind = 'status' | 'members' | 'tags' | 'due' | 'snooze';

export type GlobalShortcutAction =
  | 'new-card'
  | 'focus-search'
  | 'toggle-cheatsheet'
  | 'command-palette'
  | 'edit-status'
  | 'edit-members'
  | 'edit-tags'
  | 'edit-due'
  | 'edit-snooze'
  | 'archive'
  | 'assign-me'
  | 'pin'
  | 'rescore'
  | 'complete'
  | 'toggle-filters'
  | 'clear-filters';

export type ShortcutDecision =
  | { type: 'ignore' }
  | { type: 'start-chord' }
  | { type: 'navigate'; path: string }
  | { type: 'list'; action: ListShortcutAction }
  | { type: 'global'; action: GlobalShortcutAction };

export type ShortcutGroup = 'Navigation' | 'Selection' | 'Card actions';

export interface ShortcutDefinition {
  id: string;
  keys: string;
  label: string;
  group: ShortcutGroup;
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  'Navigation',
  'Selection',
  'Card actions',
];

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  { id: 'cursor-down', keys: 'j or ↓', label: 'Next card', group: 'Navigation' },
  { id: 'cursor-up', keys: 'k or ↑', label: 'Previous card', group: 'Navigation' },
  { id: 'open-card', keys: 'Enter or o', label: 'Open card', group: 'Navigation' },
  { id: 'go-todo', keys: 'g then t', label: 'Go to To-Do', group: 'Navigation' },
  { id: 'go-active', keys: 'g then a', label: 'Go to Active', group: 'Navigation' },
  { id: 'go-schedule', keys: 'g then r', label: 'Go to Schedule', group: 'Navigation' },
  { id: 'go-analytics', keys: 'g then y', label: 'Go to Analytics', group: 'Navigation' },
  { id: 'go-done', keys: 'g then d', label: 'Go to Done', group: 'Navigation' },
  { id: 'go-settings', keys: 'g then s', label: 'Go to Settings', group: 'Navigation' },
  { id: 'search', keys: '/', label: 'Search cards', group: 'Navigation' },
  { id: 'new-card', keys: 'n', label: 'New card', group: 'Navigation' },
  { id: 'submit-new-card', keys: 'Cmd/Ctrl+Enter', label: 'Submit new card', group: 'Navigation' },
  { id: 'command-palette', keys: 'Cmd/Ctrl+K', label: 'Command palette', group: 'Navigation' },
  {
    id: 'escape',
    keys: 'Esc',
    label: 'Close, then clear selection, then clear focus',
    group: 'Navigation',
  },
  { id: 'cheatsheet', keys: '?', label: 'Shortcuts help', group: 'Navigation' },
  { id: 'board-list', keys: 'b', label: 'Board or Mobile', group: 'Navigation' },
  { id: 'column-left', keys: '←', label: 'Previous column', group: 'Navigation' },
  { id: 'column-right', keys: '→', label: 'Next column', group: 'Navigation' },
  { id: 'select', keys: 'Shift+X', label: 'Toggle selection', group: 'Selection' },
  { id: 'filter-board', keys: 'f', label: 'Filter board', group: 'Selection' },
  { id: 'clear-filters', keys: 'x', label: 'Clear filters', group: 'Selection' },
  { id: 'archive', keys: 'c', label: 'Archive or unarchive', group: 'Card actions' },
  { id: 'assign', keys: 'Space', label: 'Assign to me', group: 'Card actions' },
  { id: 'pin', keys: 'p', label: 'Pin or unpin', group: 'Card actions' },
  { id: 'rescore', keys: 'r', label: 'Request rescore', group: 'Card actions' },
  { id: 'complete', keys: 'v or Shift+Enter', label: 'Complete', group: 'Card actions' },
  { id: 'status', keys: 's', label: 'Status', group: 'Card actions' },
  { id: 'members', keys: 'm', label: 'Members', group: 'Card actions' },
  { id: 'tags', keys: 'l', label: 'Tags', group: 'Card actions' },
  { id: 'due', keys: 'd', label: 'Due date', group: 'Card actions' },
  { id: 'snooze', keys: 'h', label: 'Snooze', group: 'Card actions' },
  { id: 'move-column-left', keys: '[ or Shift+←', label: 'Move card left', group: 'Card actions' },
  {
    id: 'move-column-right',
    keys: '] or Shift+→',
    label: 'Move card right',
    group: 'Card actions',
  },
  {
    id: 'move-up',
    keys: 'Shift+↑',
    label: 'Move card up in Doing or Blocked',
    group: 'Card actions',
  },
  {
    id: 'move-down',
    keys: 'Shift+↓',
    label: 'Move card down in Doing or Blocked',
    group: 'Card actions',
  },
];

interface ClosestTarget {
  closest(selector: string): ClosestTarget | null;
  open?: boolean;
}

export function keyIntentFromEvent(event: KeyIntent): KeyIntent {
  return {
    key: event.key,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    repeat: event.repeat,
  };
}

function asClosestTarget(target: EventTarget | null): ClosestTarget | null {
  if (target === null || typeof target !== 'object' || !('closest' in target)) {
    return null;
  }
  if (typeof target.closest !== 'function') {
    return null;
  }
  return target as ClosestTarget;
}

export const ACTIVATION_TARGET_SELECTOR =
  'a, button, summary, [role="button"], [role="link"], [role="checkbox"]';

export function isActivationTarget(target: EventTarget | null): boolean {
  const element = asClosestTarget(target);
  if (!element) {
    return false;
  }
  return element.closest(ACTIVATION_TARGET_SELECTOR) !== null;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  const element = asClosestTarget(target);
  if (!element) {
    return false;
  }
  return element.closest(EDITABLE_TARGET_SELECTOR) !== null;
}

export function isInsideOpenDialog(target: EventTarget | null): boolean {
  const element = asClosestTarget(target);
  if (!element) {
    return false;
  }
  const dialog = element.closest(DIALOG_SELECTOR);
  if (dialog?.open === true) {
    return true;
  }
  return element.closest(ROLE_DIALOG_SELECTOR) !== null;
}

export function isDialogShortcutExempt(intent: KeyIntent): boolean {
  if (intent.key === 'Escape' && !intent.metaKey && !intent.ctrlKey && !intent.altKey) {
    return true;
  }
  return (
    intent.key.toLowerCase() === 'k' &&
    (intent.metaKey || intent.ctrlKey) &&
    !intent.altKey &&
    !intent.shiftKey
  );
}

function isQuestionMark(intent: KeyIntent): boolean {
  if (intent.key === '?') {
    return true;
  }
  return intent.shiftKey && intent.key === '/';
}

export function isCheatsheetToggle(intent: KeyIntent): boolean {
  return (
    isQuestionMark(intent) && !intent.metaKey && !intent.ctrlKey && !intent.altKey && !intent.repeat
  );
}

export function isCommandPaletteToggle(intent: KeyIntent): boolean {
  return (
    intent.key.toLowerCase() === 'k' &&
    (intent.metaKey || intent.ctrlKey) &&
    !intent.altKey &&
    !intent.shiftKey &&
    !intent.repeat
  );
}

const CARD_DETAIL_DRAWER_SELECTOR = 'dialog.card-detail-drawer';

function isOpenCardDetailDrawer(target: EventTarget | null): boolean {
  const element = asClosestTarget(target);
  return element?.closest(CARD_DETAIL_DRAWER_SELECTOR)?.open === true;
}

function isCardDetailActionKey(intent: KeyIntent): boolean {
  if (intent.metaKey || intent.ctrlKey || intent.altKey || intent.shiftKey || intent.repeat) {
    return false;
  }
  const key = intent.key.toLowerCase();
  return key === 'c' || key === 'p' || key === 'r';
}

export function shouldDispatchShortcut(intent: KeyIntent, target: EventTarget | null): boolean {
  if (
    isCardDetailActionKey(intent) &&
    !isEditableTarget(target) &&
    isOpenCardDetailDrawer(target)
  ) {
    return true;
  }
  if (isEditableTarget(target)) {
    return isCommandPaletteToggle(intent);
  }
  if (
    isActivationTarget(target) &&
    !isCommandPaletteToggle(intent) &&
    !(intent.key === 'Escape' && !intent.metaKey && !intent.ctrlKey && !intent.altKey)
  ) {
    return false;
  }
  if (isInsideOpenDialog(target) && !isDialogShortcutExempt(intent)) {
    return false;
  }
  return true;
}

function hasCommandModifier(intent: KeyIntent): boolean {
  return intent.metaKey || intent.ctrlKey || intent.altKey;
}

function isCursorIntent(intent: KeyIntent): boolean {
  return (
    !intent.shiftKey &&
    (intent.key === 'j' ||
      intent.key === 'k' ||
      intent.key === 'ArrowDown' ||
      intent.key === 'ArrowUp' ||
      intent.key === 'ArrowLeft' ||
      intent.key === 'ArrowRight')
  );
}

export function isBoardColumnAction(action: ListShortcutAction): boolean {
  switch (action) {
    case 'cursor-left':
    case 'cursor-right':
    case 'move-left':
    case 'move-right':
    case 'move-up':
    case 'move-down':
      return true;
    case 'cursor-down':
    case 'cursor-up':
    case 'toggle-selection':
    case 'open-card':
    case 'escape':
      return false;
    default: {
      const neverAction: never = action;
      return neverAction;
    }
  }
}

function activeChord(chord: ChordState | null, now: number): ChordState | null {
  if (!chord) {
    return null;
  }
  if (now - chord.startedAt > CHORD_WINDOW_MS) {
    return null;
  }
  return chord;
}

function plainListOrGlobal(intent: KeyIntent): ShortcutDecision {
  if (isQuestionMark(intent)) {
    return { type: 'global', action: 'toggle-cheatsheet' };
  }
  if (intent.shiftKey && intent.key === 'Enter') {
    return { type: 'global', action: 'complete' };
  }
  if (intent.shiftKey && intent.key === 'ArrowLeft') {
    return { type: 'list', action: 'move-left' };
  }
  if (intent.shiftKey && intent.key === 'ArrowRight') {
    return { type: 'list', action: 'move-right' };
  }
  if (intent.shiftKey && intent.key === 'ArrowUp') {
    return { type: 'list', action: 'move-up' };
  }
  if (intent.shiftKey && intent.key === 'ArrowDown') {
    return { type: 'list', action: 'move-down' };
  }
  if (intent.shiftKey && intent.key.toLowerCase() === 'x') {
    return { type: 'list', action: 'toggle-selection' };
  }
  if (intent.shiftKey) {
    return { type: 'ignore' };
  }
  switch (intent.key) {
    case 'j':
    case 'ArrowDown':
      return { type: 'list', action: 'cursor-down' };
    case 'k':
    case 'ArrowUp':
      return { type: 'list', action: 'cursor-up' };
    case 'ArrowLeft':
      return { type: 'list', action: 'cursor-left' };
    case 'ArrowRight':
      return { type: 'list', action: 'cursor-right' };
    case '[':
      return { type: 'list', action: 'move-left' };
    case ']':
      return { type: 'list', action: 'move-right' };
    case 'x':
      return { type: 'global', action: 'clear-filters' };
    case 'f':
      return { type: 'global', action: 'toggle-filters' };
    case 'Enter':
    case 'o':
      return { type: 'list', action: 'open-card' };
    case 'Escape':
      return { type: 'list', action: 'escape' };
    case 'n':
      return { type: 'global', action: 'new-card' };
    case '/':
      return { type: 'global', action: 'focus-search' };
    case 'c':
      return { type: 'global', action: 'archive' };
    case ' ':
      return { type: 'global', action: 'assign-me' };
    case 'p':
      return { type: 'global', action: 'pin' };
    case 'r':
      return { type: 'global', action: 'rescore' };
    case 'v':
      return { type: 'global', action: 'complete' };
    case 's':
      return { type: 'global', action: 'edit-status' };
    case 'm':
      return { type: 'global', action: 'edit-members' };
    case 'l':
      return { type: 'global', action: 'edit-tags' };
    case 'd':
      return { type: 'global', action: 'edit-due' };
    case 'h':
      return { type: 'global', action: 'edit-snooze' };
    default:
      return { type: 'ignore' };
  }
}

export function decideShortcut(
  intent: KeyIntent,
  pending: ChordState | null,
  now: number,
): { decision: ShortcutDecision; chord: ChordState | null } {
  const chord = activeChord(pending, now);
  if (isCommandPaletteToggle(intent)) {
    return { decision: { type: 'global', action: 'command-palette' }, chord: null };
  }
  if (intent.repeat && !isCursorIntent(intent)) {
    return { decision: { type: 'ignore' }, chord };
  }
  if (hasCommandModifier(intent)) {
    return { decision: { type: 'ignore' }, chord: null };
  }
  if (chord && !intent.shiftKey && intent.key in NAV_CHORD_ROUTES) {
    const path = NAV_CHORD_ROUTES[intent.key as NavChordKey];
    return { decision: { type: 'navigate', path }, chord: null };
  }
  if (!intent.shiftKey && intent.key === 'g') {
    return { decision: { type: 'start-chord' }, chord: { leader: 'g', startedAt: now } };
  }
  return { decision: plainListOrGlobal(intent), chord: null };
}

export function moveListCursor(
  orderedIds: readonly string[],
  focusedCardId: string | null,
  direction: 'next' | 'previous',
): string | null {
  if (orderedIds.length === 0) {
    return null;
  }
  const index = focusedCardId === null ? -1 : orderedIds.indexOf(focusedCardId);
  if (direction === 'next') {
    if (index < 0) {
      return orderedIds[0] ?? null;
    }
    return orderedIds[Math.min(orderedIds.length - 1, index + 1)] ?? null;
  }
  if (index < 0) {
    return orderedIds[orderedIds.length - 1] ?? null;
  }
  return orderedIds[Math.max(0, index - 1)] ?? null;
}

export type EscapeStep = 'close-popover' | 'clear-selection' | 'clear-focus' | 'none';

export function nextEscapeStep(input: {
  popoverOpen: boolean;
  selectedCount: number;
  focusedCardId: string | null;
}): EscapeStep {
  if (input.popoverOpen) {
    return 'close-popover';
  }
  if (input.selectedCount > 0) {
    return 'clear-selection';
  }
  if (input.focusedCardId) {
    return 'clear-focus';
  }
  return 'none';
}

export function resolveActionCards(input: {
  listCards: readonly Card[] | null;
  selectedIds: readonly string[];
  focusedCardId: string | null;
  detailCard: Card | null;
}): Card[] {
  if (input.listCards && input.selectedIds.length > 0) {
    const selected = new Set(input.selectedIds);
    const matches = input.listCards.filter((card) => selected.has(card.id));
    if (matches.length > 0) {
      return matches;
    }
  }
  if (input.listCards && input.focusedCardId) {
    const focused = input.listCards.find((card) => card.id === input.focusedCardId);
    if (focused) {
      return [focused];
    }
  }
  if (input.detailCard) {
    return [input.detailCard];
  }
  return [];
}

function countLabel(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural.replace('%n', String(count));
}

export function archivePlan(cards: readonly Card[]): {
  updates: BulkCardUpdateItem[];
  undo: BulkCardUpdateItem[];
  message: string;
} {
  const updates = cards.map((card) => ({ cardId: card.id, archived: !card.archived }));
  const undo = cards.map((card) => ({ cardId: card.id, archived: card.archived }));
  const archiving = updates.filter((update) => update.archived).length;
  const restoring = updates.length - archiving;
  let message = `Updated archive for ${updates.length} cards.`;
  if (archiving > 0 && restoring === 0) {
    message =
      cards.length === 1
        ? `Archived "${cards[0]?.title ?? 'card'}".`
        : `Archived ${cards.length} cards.`;
  } else if (restoring > 0 && archiving === 0) {
    message =
      cards.length === 1
        ? `Unarchived "${cards[0]?.title ?? 'card'}".`
        : `Unarchived ${cards.length} cards.`;
  }
  return { updates, undo, message };
}

export function pinPlan(cards: readonly Card[]): {
  updates: BulkCardUpdateItem[];
  undo: BulkCardUpdateItem[];
  message: string;
} {
  const updates = cards.map((card) => ({ cardId: card.id, pinned: !card.pinned }));
  const undo = cards.map((card) => ({ cardId: card.id, pinned: card.pinned }));
  const pinning = updates.filter((update) => update.pinned).length;
  const unpinning = updates.length - pinning;
  let message = `Updated pin for ${updates.length} cards.`;
  if (pinning > 0 && unpinning === 0) {
    message =
      cards.length === 1
        ? `Pinned "${cards[0]?.title ?? 'card'}".`
        : `Pinned ${cards.length} cards.`;
  } else if (unpinning > 0 && pinning === 0) {
    message =
      cards.length === 1
        ? `Unpinned "${cards[0]?.title ?? 'card'}".`
        : `Unpinned ${cards.length} cards.`;
  }
  return { updates, undo, message };
}

export function assignMePlan(
  cards: readonly Card[],
  userId: string,
): { updates: BulkCardUpdateItem[]; message: string } {
  const updates = cards.map((card) => ({
    cardId: card.id,
    assignedUserIds: card.assignedUserIds.includes(userId)
      ? card.assignedUserIds.filter((id) => id !== userId)
      : [...card.assignedUserIds, userId],
  }));
  const assigned = updates.filter((update) => update.assignedUserIds?.includes(userId)).length;
  const removed = updates.length - assigned;
  let message = `Updated assignment for ${updates.length} cards.`;
  if (assigned > 0 && removed === 0) {
    message = countLabel(
      cards.length,
      `Assigned you to "${cards[0]?.title ?? 'card'}".`,
      'Assigned you to %n cards.',
    );
  } else if (removed > 0 && assigned === 0) {
    message = countLabel(
      cards.length,
      `Removed you from "${cards[0]?.title ?? 'card'}".`,
      'Removed you from %n cards.',
    );
  }
  return { updates, message };
}

export function rescorePlan(cards: readonly Card[]): {
  updates: BulkCardUpdateItem[];
  message: string;
} {
  return {
    updates: cards.map((card) => ({ cardId: card.id, rescoreRequested: true })),
    message:
      cards.length === 1
        ? `Rescore requested for "${cards[0]?.title ?? 'card'}".`
        : `Rescore requested for ${cards.length} cards.`,
  };
}

export function completeUndoUpdates(
  cards: readonly Card[],
  recurringResetCardIds: readonly string[],
): BulkCardUpdateItem[] {
  const resetIds = new Set(recurringResetCardIds);
  return cards
    .filter((card) => card.recurrence === null && !resetIds.has(card.id) && card.status !== 'done')
    .map((card) => ({
      cardId: card.id,
      status: card.status,
      pinned: card.pinned,
    }));
}

export function completeMessage(
  cards: readonly Card[],
  recurringResetCardIds: readonly string[],
): string {
  const resetIds = new Set(recurringResetCardIds);
  const recurring = cards.filter((card) => card.recurrence !== null || resetIds.has(card.id));
  const finished = cards.filter((card) => card.recurrence === null && card.status !== 'done');
  if (recurring.length > 0 && finished.length === 0) {
    return recurring.length === 1
      ? `Reset "${recurring[0]?.title ?? 'card'}" for the next occurrence.`
      : `Reset ${recurring.length} recurring cards.`;
  }
  if (finished.length > 0 && recurring.length === 0) {
    return finished.length === 1
      ? `Completed "${finished[0]?.title ?? 'card'}".`
      : `Completed ${finished.length} cards.`;
  }
  if (finished.length === 0 && recurring.length === 0) {
    return cards.length === 1
      ? `"${cards[0]?.title ?? 'card'}" is already complete.`
      : 'Those cards are already complete.';
  }
  return `Completed ${finished.length} cards. Reset ${recurring.length} recurring cards.`;
}

export function statusUndoUpdates(
  cards: readonly Card[],
  previousStatus: CardStatus,
): BulkCardUpdateItem[] {
  return cards.map((card) => ({
    cardId: card.id,
    status: previousStatus,
    pinned: card.pinned,
  }));
}

export interface FocusableSearch {
  focus(): void;
  select?: () => void;
}

export function focusSearchInput(doc: {
  querySelector(selector: string): FocusableSearch | null;
}): boolean {
  const input = doc.querySelector(SEARCH_INPUT_SELECTOR);
  if (!input) {
    return false;
  }
  input.focus();
  input.select?.();
  return true;
}

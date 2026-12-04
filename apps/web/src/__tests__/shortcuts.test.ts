import { describe, expect, it } from 'vitest';
import type { Card, CardStatus } from '@agent-kanban/shared';
import {
  CHORD_WINDOW_MS,
  DIALOG_SELECTOR,
  EDITABLE_TARGET_SELECTOR,
  ROLE_DIALOG_SELECTOR,
  archivePlan,
  assignMePlan,
  completeMessage,
  completeUndoUpdates,
  decideShortcut,
  focusSearchInput,
  ACTIVATION_TARGET_SELECTOR,
  isActivationTarget,
  isCheatsheetToggle,
  isEditableTarget,
  moveListCursor,
  nextEscapeStep,
  pinPlan,
  resolveActionCards,
  shouldDispatchShortcut,
  statusUndoUpdates,
  type KeyIntent,
} from '../lib/shortcuts.js';

function key(partial: Partial<KeyIntent> & Pick<KeyIntent, 'key'>): KeyIntent {
  return {
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    ...partial,
  };
}

function target(matches: readonly string[], open = false): EventTarget {
  const node = {
    open,
    closest(selector: string) {
      return matches.includes(selector) ? node : null;
    },
  };
  return node as unknown as EventTarget;
}

function card(partial: Partial<Card> & Pick<Card, 'id' | 'title'>): Card {
  return {
    status: 'todo',
    archived: false,
    pinned: false,
    assignedUserIds: [],
    recurrence: null,
    ...partial,
  } as Card;
}

describe('shortcut guards', () => {
  it('ignores editable fields and open dialogs except Escape and Cmd/Ctrl+K', () => {
    const input = target([EDITABLE_TARGET_SELECTOR]);
    const textarea = target([EDITABLE_TARGET_SELECTOR]);
    const select = target([EDITABLE_TARGET_SELECTOR]);
    const editable = target([EDITABLE_TARGET_SELECTOR]);
    const openDialog = target([DIALOG_SELECTOR], true);
    const closedDialog = target([DIALOG_SELECTOR], false);
    const roleDialog = target([ROLE_DIALOG_SELECTOR]);
    const plain = target([]);

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(select)).toBe(true);
    expect(isEditableTarget(editable)).toBe(true);
    expect(isEditableTarget(plain)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);

    expect(shouldDispatchShortcut(key({ key: 'c' }), input)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'Escape' }), input)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'c' }), openDialog)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'Escape' }), openDialog)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'k', metaKey: true }), openDialog)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'k', ctrlKey: true }), roleDialog)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'c' }), closedDialog)).toBe(true);

    const drawer = target(
      [DIALOG_SELECTOR, 'dialog.card-detail-drawer', ACTIVATION_TARGET_SELECTOR],
      true,
    );
    const drawerField = target(
      [
        DIALOG_SELECTOR,
        'dialog.card-detail-drawer',
        EDITABLE_TARGET_SELECTOR,
        ACTIVATION_TARGET_SELECTOR,
      ],
      true,
    );
    expect(shouldDispatchShortcut(key({ key: 'c' }), drawer)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'p' }), drawer)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'r' }), drawer)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'j' }), drawer)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'c', metaKey: true }), drawer)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'c' }), drawerField)).toBe(false);
    const button = target([ACTIVATION_TARGET_SELECTOR]);
    expect(isActivationTarget(button)).toBe(true);
    expect(isActivationTarget(plain)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'Enter' }), button)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'c' }), button)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'Escape' }), button)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'k', metaKey: true }), button)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'j' }), plain)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 's' }), input)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: 'k', metaKey: true }), input)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: 'k', ctrlKey: true }), input)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: '?' }), input)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: '/', shiftKey: true }), input)).toBe(false);
    expect(shouldDispatchShortcut(key({ key: '?' }), plain)).toBe(true);
    expect(shouldDispatchShortcut(key({ key: '/', shiftKey: true }), plain)).toBe(true);
  });
});

describe('decideShortcut', () => {
  const now = 10_000;

  it('maps list cursor, selection, open, and escape keys', () => {
    expect(decideShortcut(key({ key: 'j' }), null, now).decision).toEqual({
      type: 'list',
      action: 'cursor-down',
    });
    expect(decideShortcut(key({ key: 'ArrowUp' }), null, now).decision).toEqual({
      type: 'list',
      action: 'cursor-up',
    });
    expect(decideShortcut(key({ key: 'x' }), null, now).decision).toEqual({
      type: 'global',
      action: 'clear-filters',
    });
    expect(decideShortcut(key({ key: 'f' }), null, now).decision).toEqual({
      type: 'global',
      action: 'toggle-filters',
    });
    expect(decideShortcut(key({ key: 'X', shiftKey: true }), null, now).decision).toEqual({
      type: 'list',
      action: 'toggle-selection',
    });
    expect(decideShortcut(key({ key: 'o' }), null, now).decision).toEqual({
      type: 'list',
      action: 'open-card',
    });
    expect(decideShortcut(key({ key: 'Enter' }), null, now).decision).toEqual({
      type: 'list',
      action: 'open-card',
    });
    expect(decideShortcut(key({ key: 'Escape' }), null, now).decision).toEqual({
      type: 'list',
      action: 'escape',
    });
  });

  it('maps instant actions and keeps Shift+Enter for complete', () => {
    expect(decideShortcut(key({ key: 'c' }), null, now).decision).toEqual({
      type: 'global',
      action: 'archive',
    });
    expect(decideShortcut(key({ key: ' ' }), null, now).decision).toEqual({
      type: 'global',
      action: 'assign-me',
    });
    expect(decideShortcut(key({ key: 'p' }), null, now).decision).toEqual({
      type: 'global',
      action: 'pin',
    });
    expect(decideShortcut(key({ key: 'r' }), null, now).decision).toEqual({
      type: 'global',
      action: 'rescore',
    });
    expect(decideShortcut(key({ key: 'v' }), null, now).decision).toEqual({
      type: 'global',
      action: 'complete',
    });
    expect(decideShortcut(key({ key: 'Enter', shiftKey: true }), null, now).decision).toEqual({
      type: 'global',
      action: 'complete',
    });
    expect(decideShortcut(key({ key: '?', shiftKey: true }), null, now).decision).toEqual({
      type: 'global',
      action: 'toggle-cheatsheet',
    });
    expect(decideShortcut(key({ key: '/', shiftKey: true }), null, now).decision).toEqual({
      type: 'global',
      action: 'toggle-cheatsheet',
    });
    expect(isCheatsheetToggle(key({ key: '?' }))).toBe(true);
    expect(isCheatsheetToggle(key({ key: '/', shiftKey: true }))).toBe(true);
    expect(isCheatsheetToggle(key({ key: '/', shiftKey: true, metaKey: true }))).toBe(false);
    expect(isCheatsheetToggle(key({ key: '?', repeat: true }))).toBe(false);
    expect(decideShortcut(key({ key: '/' }), null, now).decision).toEqual({
      type: 'global',
      action: 'focus-search',
    });
    expect(decideShortcut(key({ key: 'n' }), null, now).decision).toEqual({
      type: 'global',
      action: 'new-card',
    });
  });

  it('resolves g chords within 800ms and lets r rescore afterward', () => {
    const started = decideShortcut(key({ key: 'g' }), null, now);
    expect(started.decision).toEqual({ type: 'start-chord' });
    expect(started.chord?.startedAt).toBe(now);

    expect(decideShortcut(key({ key: 'y' }), started.chord, now + 100).decision).toEqual({
      type: 'navigate',
      path: '/analytics',
    });
    expect(decideShortcut(key({ key: 'r' }), started.chord, now + 100).decision).toEqual({
      type: 'navigate',
      path: '/schedule',
    });
    expect(
      decideShortcut(key({ key: 't' }), started.chord, now + CHORD_WINDOW_MS).decision,
    ).toEqual({
      type: 'navigate',
      path: '/',
    });
    expect(
      decideShortcut(key({ key: 'a' }), started.chord, now + CHORD_WINDOW_MS + 1).decision,
    ).toEqual({ type: 'ignore' });
    expect(
      decideShortcut(key({ key: 'r' }), started.chord, now + CHORD_WINDOW_MS + 1).decision,
    ).toEqual({ type: 'global', action: 'rescore' });
    expect(decideShortcut(key({ key: 'c' }), started.chord, now + 50).decision).toEqual({
      type: 'global',
      action: 'archive',
    });
  });

  it('maps quick-edit keys and the command palette', () => {
    expect(decideShortcut(key({ key: 's' }), null, now).decision).toEqual({
      type: 'global',
      action: 'edit-status',
    });
    expect(decideShortcut(key({ key: 'm' }), null, now).decision).toEqual({
      type: 'global',
      action: 'edit-members',
    });
    expect(decideShortcut(key({ key: 'l' }), null, now).decision).toEqual({
      type: 'global',
      action: 'edit-tags',
    });
    expect(decideShortcut(key({ key: 'd' }), null, now).decision).toEqual({
      type: 'global',
      action: 'edit-due',
    });
    expect(decideShortcut(key({ key: 'h' }), null, now).decision).toEqual({
      type: 'global',
      action: 'edit-snooze',
    });
    expect(decideShortcut(key({ key: 'k', metaKey: true }), null, now).decision).toEqual({
      type: 'global',
      action: 'command-palette',
    });
    expect(decideShortcut(key({ key: 'k', ctrlKey: true }), null, now).decision).toEqual({
      type: 'global',
      action: 'command-palette',
    });
    expect(
      decideShortcut(key({ key: 'k', metaKey: true, shiftKey: true }), null, now).decision,
    ).toEqual({
      type: 'ignore',
    });
  });

  it('ignores modified and repeated non-cursor keys', () => {
    expect(decideShortcut(key({ key: 'c', metaKey: true }), null, now).decision).toEqual({
      type: 'ignore',
    });
    expect(decideShortcut(key({ key: 'c', repeat: true }), null, now).decision).toEqual({
      type: 'ignore',
    });
    expect(decideShortcut(key({ key: 'j', repeat: true }), null, now).decision).toEqual({
      type: 'list',
      action: 'cursor-down',
    });
  });

  it('moves board focus and cards without taking h or l', () => {
    expect(decideShortcut(key({ key: 'ArrowLeft' }), null, now).decision).toEqual({
      type: 'list',
      action: 'cursor-left',
    });
    expect(decideShortcut(key({ key: 'ArrowRight' }), null, now).decision).toEqual({
      type: 'list',
      action: 'cursor-right',
    });
    expect(decideShortcut(key({ key: 'ArrowRight', repeat: true }), null, now).decision).toEqual({
      type: 'list',
      action: 'cursor-right',
    });
    expect(decideShortcut(key({ key: '[' }), null, now).decision).toEqual({
      type: 'list',
      action: 'move-left',
    });
    expect(decideShortcut(key({ key: ']' }), null, now).decision).toEqual({
      type: 'list',
      action: 'move-right',
    });
    expect(decideShortcut(key({ key: 'ArrowLeft', shiftKey: true }), null, now).decision).toEqual({
      type: 'list',
      action: 'move-left',
    });
    expect(decideShortcut(key({ key: 'ArrowRight', shiftKey: true }), null, now).decision).toEqual({
      type: 'list',
      action: 'move-right',
    });
    expect(decideShortcut(key({ key: 'ArrowUp', shiftKey: true }), null, now).decision).toEqual({
      type: 'list',
      action: 'move-up',
    });
    expect(decideShortcut(key({ key: 'ArrowDown', shiftKey: true }), null, now).decision).toEqual({
      type: 'list',
      action: 'move-down',
    });
    expect(decideShortcut(key({ key: 'h' }), null, now).decision).toEqual({
      type: 'global',
      action: 'edit-snooze',
    });
    expect(decideShortcut(key({ key: 'l' }), null, now).decision).toEqual({
      type: 'global',
      action: 'edit-tags',
    });
  });
});

describe('list cursor helpers', () => {
  const ids = ['a', 'b', 'c'];

  it('moves the cursor and clamps at the ends', () => {
    expect(moveListCursor(ids, null, 'next')).toBe('a');
    expect(moveListCursor(ids, null, 'previous')).toBe('c');
    expect(moveListCursor(ids, 'a', 'next')).toBe('b');
    expect(moveListCursor(ids, 'c', 'next')).toBe('c');
    expect(moveListCursor(ids, 'a', 'previous')).toBe('a');
    expect(moveListCursor(ids, 'missing', 'next')).toBe('a');
    expect(moveListCursor([], 'a', 'next')).toBeNull();
  });

  it('escapes in order: popover, selection, focus', () => {
    expect(nextEscapeStep({ popoverOpen: true, selectedCount: 2, focusedCardId: 'a' })).toBe(
      'close-popover',
    );
    expect(nextEscapeStep({ popoverOpen: false, selectedCount: 2, focusedCardId: 'a' })).toBe(
      'clear-selection',
    );
    expect(nextEscapeStep({ popoverOpen: false, selectedCount: 0, focusedCardId: 'a' })).toBe(
      'clear-focus',
    );
    expect(nextEscapeStep({ popoverOpen: false, selectedCount: 0, focusedCardId: null })).toBe(
      'none',
    );
  });

  it('prefers the multi-selection, then the focused card, then the open detail card', () => {
    const alpha = card({ id: 'a', title: 'Alpha' });
    const bravo = card({ id: 'b', title: 'Bravo' });
    const detail = card({ id: 'd', title: 'Detail' });
    expect(
      resolveActionCards({
        listCards: [alpha, bravo],
        selectedIds: ['b'],
        focusedCardId: 'a',
        detailCard: detail,
      }).map((item) => item.id),
    ).toEqual(['b']);
    expect(
      resolveActionCards({
        listCards: [alpha, bravo],
        selectedIds: [],
        focusedCardId: 'a',
        detailCard: detail,
      }).map((item) => item.id),
    ).toEqual(['a']);
    expect(
      resolveActionCards({
        listCards: null,
        selectedIds: [],
        focusedCardId: null,
        detailCard: detail,
      }).map((item) => item.id),
    ).toEqual(['d']);
  });
});

describe('shortcut mutations', () => {
  it('toggles archive and pin with undo snapshots', () => {
    const cards = [
      card({ id: 'a', title: 'Alpha', archived: false, pinned: false }),
      card({ id: 'b', title: 'Bravo', archived: true, pinned: true }),
    ];
    expect(archivePlan([cards[0]!]).message).toBe('Archived "Alpha".');
    expect(archivePlan([cards[1]!]).updates).toEqual([{ cardId: 'b', archived: false }]);
    expect(archivePlan([cards[1]!]).undo).toEqual([{ cardId: 'b', archived: true }]);
    expect(pinPlan([cards[0]!])).toMatchObject({
      message: 'Pinned "Alpha".',
      updates: [{ cardId: 'a', pinned: true }],
      undo: [{ cardId: 'a', pinned: false }],
    });
  });

  it('toggles assign-to-me per card', () => {
    const plan = assignMePlan(
      [
        card({ id: 'a', title: 'Alpha', assignedUserIds: [] }),
        card({ id: 'b', title: 'Bravo', assignedUserIds: ['user-alex'] }),
      ],
      'user-alex',
    );
    expect(plan.updates).toEqual([
      { cardId: 'a', assignedUserIds: ['user-alex'] },
      { cardId: 'b', assignedUserIds: [] },
    ]);
  });

  it('undoes non-recurring completion by restoring status and pin', () => {
    const cards = [
      card({ id: 'a', title: 'Alpha', status: 'doing', pinned: true }),
      card({
        id: 'b',
        title: 'Bravo',
        status: 'todo',
        recurrence: { type: 'cron', expression: '0 9 * * 1' },
      }),
      card({ id: 'c', title: 'Charlie', status: 'done' }),
    ];
    expect(completeUndoUpdates(cards, ['b'])).toEqual([
      { cardId: 'a', status: 'doing', pinned: true },
    ]);
    expect(completeMessage([cards[0]!], [])).toBe('Completed "Alpha".');
    expect(completeMessage([cards[1]!], ['b'])).toContain('Reset');
    const previous: CardStatus = 'blocked';
    expect(statusUndoUpdates([cards[0]!], previous)).toEqual([
      { cardId: 'a', status: 'blocked', pinned: true },
    ]);
  });

  it('focuses the search input when one is present', () => {
    let focused = false;
    let selected = false;
    const found = focusSearchInput({
      querySelector: () => ({
        focus: () => {
          focused = true;
        },
        select: () => {
          selected = true;
        },
      }),
    });
    expect(found).toBe(true);
    expect(focused).toBe(true);
    expect(selected).toBe(true);
    expect(focusSearchInput({ querySelector: () => null })).toBe(false);
  });
});

import { useEffect, useRef, type MutableRefObject } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Card } from '@agent-kanban/shared';
import { useNavigate } from 'react-router-dom';
import { useToast } from '../components/ToastProvider.js';
import {
  bulkCompleteCards,
  bulkUpdateCards,
  createIdempotencyKey,
  isApiError,
} from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import {
  archivePlan,
  assignMePlan,
  completeMessage,
  completeUndoUpdates,
  focusSearchInput,
  pinPlan,
  rescorePlan,
  resolveActionCards,
  type GlobalShortcutAction,
  type QuickEditKind,
  type ShortcutDecision,
} from '../lib/shortcuts.js';
import { quickEditKindFromAction } from '../lib/quickEdit.js';
import { invalidateCardsAndTags } from './useFilteredCards.js';
import { useListKeyboardNav, type PopoverControls } from './useListKeyboardNav.js';

export type InstantCardAction = 'archive' | 'pin' | 'rescore' | 'complete';

type CardShortcutAction = Exclude<
  GlobalShortcutAction,
  | 'new-card'
  | 'focus-search'
  | 'toggle-cheatsheet'
  | 'command-palette'
  | 'edit-status'
  | 'edit-members'
  | 'edit-tags'
  | 'edit-due'
  | 'edit-snooze'
  | 'toggle-filters'
  | 'clear-filters'
>;

function errorMessage(error: unknown): string {
  if (isApiError(error) || error instanceof Error) {
    return error.message;
  }
  return 'Unable to update the card.';
}

export function useSyncShortcutPopovers(controls: PopoverControls): void {
  const { popoverRef } = useListKeyboardNav();
  popoverRef.current = controls;
}

export function useGlobalShortcuts(options: {
  userId: string;
  openQuickAdd: () => void;
  toggleCheatsheet: () => void;
  togglePalette: () => void;
  openQuickEdit: (kind: QuickEditKind, cards: readonly Card[]) => void;
  instantActionRef: MutableRefObject<(action: InstantCardAction) => void>;
  navigateTo?: (path: string) => void;
}): void {
  const navigate = useNavigate();
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const showToast = useToast();
  const cursor = useListKeyboardNav();
  const busyRef = useRef(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    const refresh = async () => {
      await invalidateCardsAndTags(queryClient);
      await queryClient.invalidateQueries({ queryKey: ['card'] });
    };

    const currentCards = (): Card[] => {
      const list = cursor.listSourceRef.current?.current ?? null;
      return resolveActionCards({
        listCards: list?.cards ?? null,
        selectedIds: list?.selectedIds ?? [],
        focusedCardId: cursor.focusedIdRef.current,
        detailCard: cursor.detailSourceRef.current?.current ?? null,
      });
    };

    const runCardAction = async (action: CardShortcutAction) => {
      if (busyRef.current) {
        return;
      }
      const cards = currentCards();
      if (cards.length === 0) {
        return;
      }
      busyRef.current = true;
      try {
        switch (action) {
          case 'archive': {
            const plan = archivePlan(cards);
            await bulkUpdateCards(
              getAccessToken,
              { updates: plan.updates },
              createIdempotencyKey('shortcut-archive'),
            );
            busyRef.current = false;
            await refresh();
            showToast({
              message: plan.message,
              undo: async () => {
                await bulkUpdateCards(
                  getAccessToken,
                  { updates: plan.undo },
                  createIdempotencyKey('shortcut-archive-undo'),
                );
                await refresh();
              },
            });
            return;
          }
          case 'pin': {
            const plan = pinPlan(cards);
            await bulkUpdateCards(
              getAccessToken,
              { updates: plan.updates },
              createIdempotencyKey('shortcut-pin'),
            );
            busyRef.current = false;
            await refresh();
            showToast({
              message: plan.message,
              undo: async () => {
                await bulkUpdateCards(
                  getAccessToken,
                  { updates: plan.undo },
                  createIdempotencyKey('shortcut-pin-undo'),
                );
                await refresh();
              },
            });
            return;
          }
          case 'assign-me': {
            const plan = assignMePlan(cards, optionsRef.current.userId);
            await bulkUpdateCards(
              getAccessToken,
              { updates: plan.updates },
              createIdempotencyKey('shortcut-assign'),
            );
            busyRef.current = false;
            await refresh();
            showToast({ message: plan.message });
            return;
          }
          case 'rescore': {
            const plan = rescorePlan(cards);
            await bulkUpdateCards(
              getAccessToken,
              { updates: plan.updates },
              createIdempotencyKey('shortcut-rescore'),
            );
            busyRef.current = false;
            await refresh();
            showToast({ message: plan.message });
            return;
          }
          case 'complete': {
            const result = await bulkCompleteCards(
              getAccessToken,
              { cardIds: cards.map((card) => card.id) },
              createIdempotencyKey('shortcut-complete'),
            );
            const undoUpdates = completeUndoUpdates(cards, result.recurringResetCardIds);
            busyRef.current = false;
            await refresh();
            showToast({
              message: completeMessage(cards, result.recurringResetCardIds),
              ...(undoUpdates.length > 0
                ? {
                    undo: async () => {
                      await bulkUpdateCards(
                        getAccessToken,
                        { updates: undoUpdates },
                        createIdempotencyKey('shortcut-complete-undo'),
                      );
                      await refresh();
                    },
                  }
                : {}),
            });
            return;
          }
          default: {
            const neverAction: never = action;
            return neverAction;
          }
        }
      } catch (error) {
        showToast({ message: errorMessage(error) });
      } finally {
        busyRef.current = false;
      }
    };

    optionsRef.current.instantActionRef.current = (action) => {
      void runCardAction(action);
    };

    const handleDecision = (decision: ShortcutDecision) => {
      switch (decision.type) {
        case 'ignore':
        case 'start-chord':
        case 'list':
          return;
        case 'navigate':
          (optionsRef.current.navigateTo ?? navigate)(decision.path);
          return;
        case 'global': {
          if (decision.action === 'new-card') {
            optionsRef.current.openQuickAdd();
            return;
          }
          if (decision.action === 'focus-search') {
            focusSearchInput(document);
            return;
          }
          if (decision.action === 'toggle-cheatsheet') {
            optionsRef.current.toggleCheatsheet();
            return;
          }
          if (decision.action === 'command-palette') {
            optionsRef.current.togglePalette();
            return;
          }
          if (decision.action === 'toggle-filters') {
            cursor.boardFilterRef.current?.current.toggle();
            return;
          }
          if (decision.action === 'clear-filters') {
            cursor.boardFilterRef.current?.current.clear();
            return;
          }
          const quickEdit = quickEditKindFromAction(decision.action);
          if (quickEdit) {
            const cards = currentCards();
            if (cards.length > 0) {
              optionsRef.current.openQuickEdit(quickEdit, cards);
            }
            return;
          }
          if (
            decision.action === 'archive' ||
            decision.action === 'assign-me' ||
            decision.action === 'pin' ||
            decision.action === 'rescore' ||
            decision.action === 'complete'
          ) {
            void runCardAction(decision.action);
          }
          return;
        }
        default: {
          const neverDecision: never = decision;
          return neverDecision;
        }
      }
    };

    cursor.globalHandlerRef.current = handleDecision;
  }, [cursor, getAccessToken, navigate, queryClient, showToast]);
}

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import type { Card } from '@agent-kanban/shared';
import { useNavigate, type Location } from 'react-router-dom';
import type { KanbanNavigation } from '../lib/kanbanBoard.js';
import { moveKanbanFocus } from '../lib/kanbanBoard.js';
import {
  decideShortcut,
  isBoardColumnAction,
  isCheatsheetToggle,
  keyIntentFromEvent,
  moveListCursor,
  nextEscapeStep,
  shouldDispatchShortcut,
  type ChordState,
  type GlobalShortcutAction,
  type ListShortcutAction,
  type ShortcutDecision,
} from '../lib/shortcuts.js';

export interface ListRegistration {
  orderedIds: readonly string[];
  cards: readonly Card[];
  selectedIds: readonly string[];
  toggleCard: (cardId: string, shiftKey: boolean) => void;
  clearSelection: () => void;
}

export interface BoardFilterControls {
  open: boolean;
  toggle: () => void;
  close: () => void;
  clear: () => void;
}

export interface PopoverControls {
  quickAddOpen: boolean;
  cheatsheetOpen: boolean;
  scheduleOpen: boolean;
  analyticsOpen: boolean;
  settingsOpen: boolean;
  paletteOpen: boolean;
  quickEditOpen: boolean;
  closeQuickAdd: () => void;
  closeCheatsheet: () => void;
  closeSchedule: () => void;
  closeAnalytics: () => void;
  closeSettings: () => void;
  closePalette: () => void;
  closeQuickEdit: () => void;
  drawerOpen: boolean;
  closeDrawer: () => void;
}

interface FocusedCardStore {
  focusedIdRef: MutableRefObject<string | null>;
  getSnapshot: () => string | null;
  setFocusedCardId: (nextId: string | null) => void;
  subscribeCard: (cardId: string, listener: () => void) => () => void;
  subscribe: (listener: () => void) => () => void;
}

function createFocusedCardStore(): FocusedCardStore {
  const focusedIdRef: MutableRefObject<string | null> = { current: null };
  const cardListeners = new Map<string, Set<() => void>>();
  const globalListeners = new Set<() => void>();

  return {
    focusedIdRef,
    getSnapshot: () => focusedIdRef.current,
    setFocusedCardId: (nextId: string | null) => {
      const prevId = focusedIdRef.current;
      if (prevId === nextId) {
        return;
      }
      focusedIdRef.current = nextId;
      if (prevId !== null) {
        cardListeners.get(prevId)?.forEach((listener) => listener());
      }
      if (nextId !== null) {
        cardListeners.get(nextId)?.forEach((listener) => listener());
      }
      globalListeners.forEach((listener) => listener());
    },
    subscribeCard: (cardId: string, listener: () => void) => {
      let listeners = cardListeners.get(cardId);
      if (!listeners) {
        listeners = new Set();
        cardListeners.set(cardId, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          cardListeners.delete(cardId);
        }
      };
    },
    subscribe: (listener: () => void) => {
      globalListeners.add(listener);
      return () => {
        globalListeners.delete(listener);
      };
    },
  };
}

interface ListCursorContextValue {
  store: FocusedCardStore;
  hoverCard: (cardId: string) => void;
  focusCard: (cardId: string) => void;
  attachList: (source: MutableRefObject<ListRegistration>) => void;
  detachList: (source: MutableRefObject<ListRegistration>) => void;
  attachDetail: (source: MutableRefObject<Card | null>) => void;
  detachDetail: (source: MutableRefObject<Card | null>) => void;
  popoverRef: MutableRefObject<PopoverControls>;
  globalHandlerRef: MutableRefObject<(decision: ShortcutDecision) => void>;
  listSourceRef: MutableRefObject<MutableRefObject<ListRegistration> | null>;
  detailSourceRef: MutableRefObject<MutableRefObject<Card | null> | null>;
  focusedIdRef: MutableRefObject<string | null>;
  openCardStateRef: MutableRefObject<{ backgroundLocation: Location } | null>;
  kanbanRef: MutableRefObject<MutableRefObject<KanbanNavigation> | null>;
  boardFilterRef: MutableRefObject<MutableRefObject<BoardFilterControls> | null>;
  lastPointerRef: MutableRefObject<{ x: number; y: number } | null>;
}

const ListCursorContext = createContext<ListCursorContextValue | null>(null);

function scrollCardIntoView(cardId: string): void {
  if (typeof document === 'undefined' || typeof CSS === 'undefined') {
    return;
  }
  document
    .querySelector(`[data-card-row="${CSS.escape(cardId)}"]`)
    ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

export function ListCursorProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const [store] = useState<FocusedCardStore>(createFocusedCardStore);
  const focusedIdRef = store.focusedIdRef;
  const listStackRef = useRef<Array<MutableRefObject<ListRegistration>>>([]);
  const listSourceRef = useRef<MutableRefObject<ListRegistration> | null>(null);
  const detailSourceRef = useRef<MutableRefObject<Card | null> | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const chordRef = useRef<ChordState | null>(null);
  const popoverRef = useRef<PopoverControls>({
    quickAddOpen: false,
    cheatsheetOpen: false,
    scheduleOpen: false,
    analyticsOpen: false,
    settingsOpen: false,
    paletteOpen: false,
    quickEditOpen: false,
    closeQuickAdd: () => undefined,
    closeCheatsheet: () => undefined,
    closeSchedule: () => undefined,
    closeAnalytics: () => undefined,
    closeSettings: () => undefined,
    closePalette: () => undefined,
    closeQuickEdit: () => undefined,
    drawerOpen: false,
    closeDrawer: () => undefined,
  });
  const openCardStateRef = useRef<{ backgroundLocation: Location } | null>(null);
  const kanbanRef = useRef<MutableRefObject<KanbanNavigation> | null>(null);
  const boardFilterRef = useRef<MutableRefObject<BoardFilterControls> | null>(null);
  const globalHandlerRef = useRef<(decision: ShortcutDecision) => void>(() => undefined);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.key === 'Process' || event.defaultPrevented) {
        return;
      }
      const intent = keyIntentFromEvent(event);
      const popover = popoverRef.current;
      if (isCheatsheetToggle(intent) && popover.cheatsheetOpen) {
        event.preventDefault();
        chordRef.current = null;
        popover.closeCheatsheet();
        return;
      }
      if (!shouldDispatchShortcut(intent, event.target)) {
        return;
      }
      const result = decideShortcut(intent, chordRef.current, Date.now());
      chordRef.current = result.chord;
      if (result.decision.type === 'ignore') {
        return;
      }
      if (
        result.decision.type === 'list' &&
        isBoardColumnAction(result.decision.action) &&
        kanbanRef.current === null
      ) {
        return;
      }
      event.preventDefault();
      if (result.decision.type === 'start-chord') {
        return;
      }
      if (result.decision.type === 'list') {
        runListAction(result.decision.action);
        return;
      }
      globalHandlerRef.current(result.decision);
    };

    const focusKanban = (direction: 'left' | 'right' | 'up' | 'down') => {
      const columns = kanbanRef.current?.current.columns;
      if (!columns) {
        return;
      }
      const nextId = moveKanbanFocus({
        columns,
        focusedCardId: focusedIdRef.current,
        direction,
      });
      if (nextId && nextId !== focusedIdRef.current) {
        store.setFocusedCardId(nextId);
        scrollCardIntoView(nextId);
      }
    };

    const runListAction = (action: ListShortcutAction) => {
      const list = listSourceRef.current?.current ?? null;
      switch (action) {
        case 'cursor-down':
        case 'cursor-up': {
          if (kanbanRef.current) {
            focusKanban(action === 'cursor-down' ? 'down' : 'up');
            return;
          }
          const direction = action === 'cursor-down' ? 'next' : 'previous';
          const nextId = moveListCursor(list?.orderedIds ?? [], focusedIdRef.current, direction);
          if (nextId !== focusedIdRef.current) {
            store.setFocusedCardId(nextId);
            if (nextId) {
              scrollCardIntoView(nextId);
            }
          }
          return;
        }
        case 'cursor-left':
        case 'cursor-right':
          focusKanban(action === 'cursor-left' ? 'left' : 'right');
          return;
        case 'move-left':
        case 'move-right':
          kanbanRef.current?.current.moveCards(action === 'move-left' ? 'left' : 'right');
          return;
        case 'move-up':
        case 'move-down':
          kanbanRef.current?.current.reorderCard(action === 'move-up' ? 'up' : 'down');
          return;
        case 'toggle-selection': {
          const cardId = focusedIdRef.current;
          if (cardId) {
            list?.toggleCard(cardId, false);
          }
          return;
        }
        case 'open-card': {
          const cardId = focusedIdRef.current;
          if (cardId) {
            const state = openCardStateRef.current;
            navigate(
              {
                pathname: `/cards/${cardId}`,
                search: state?.backgroundLocation.search ?? '',
              },
              state ? { state } : undefined,
            );
          }
          return;
        }
        case 'escape': {
          const controls = popoverRef.current;
          const step = nextEscapeStep({
            popoverOpen:
              controls.quickAddOpen ||
              controls.cheatsheetOpen ||
              controls.scheduleOpen ||
              controls.analyticsOpen ||
              controls.settingsOpen ||
              controls.paletteOpen ||
              controls.quickEditOpen ||
              controls.drawerOpen ||
              boardFilterRef.current?.current.open === true,
            selectedCount: list?.selectedIds.length ?? 0,
            focusedCardId: focusedIdRef.current,
          });
          switch (step) {
            case 'close-popover':
              if (boardFilterRef.current?.current.open) {
                boardFilterRef.current.current.close();
              }
              if (controls.quickAddOpen) controls.closeQuickAdd();
              if (controls.cheatsheetOpen) controls.closeCheatsheet();
              if (controls.scheduleOpen) controls.closeSchedule();
              if (controls.analyticsOpen) controls.closeAnalytics();
              if (controls.settingsOpen) controls.closeSettings();
              if (controls.paletteOpen) controls.closePalette();
              if (controls.quickEditOpen) controls.closeQuickEdit();
              if (controls.drawerOpen) controls.closeDrawer();
              return;
            case 'clear-selection':
              list?.clearSelection();
              return;
            case 'clear-focus':
              store.setFocusedCardId(null);
              return;
            case 'none':
              return;
            default: {
              const neverStep: never = step;
              return neverStep;
            }
          }
        }
        default: {
          const neverAction: never = action;
          return neverAction;
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [focusedIdRef, navigate, store]);

  const hoverCard = useCallback(
    (cardId: string) => {
      store.setFocusedCardId(cardId);
    },
    [store],
  );
  const focusCard = useCallback(
    (cardId: string) => {
      const changed = store.getSnapshot() !== cardId;
      store.setFocusedCardId(cardId);
      if (changed) {
        scrollCardIntoView(cardId);
      }
    },
    [store],
  );
  const attachList = useCallback((source: MutableRefObject<ListRegistration>) => {
    const nextStack = listStackRef.current.filter((entry) => entry !== source);
    nextStack.push(source);
    listStackRef.current = nextStack;
    listSourceRef.current = source;
  }, []);
  const detachList = useCallback(
    (source: MutableRefObject<ListRegistration>) => {
      const stack = listStackRef.current;
      const wasTop = stack.length > 0 && stack[stack.length - 1] === source;
      const nextStack = stack.filter((entry) => entry !== source);
      listStackRef.current = nextStack;
      if (wasTop) {
        listSourceRef.current = nextStack[nextStack.length - 1] ?? null;
        store.setFocusedCardId(null);
      }
    },
    [store],
  );
  const attachDetail = useCallback((source: MutableRefObject<Card | null>) => {
    detailSourceRef.current = source;
  }, []);
  const detachDetail = useCallback((source: MutableRefObject<Card | null>) => {
    if (detailSourceRef.current === source) {
      detailSourceRef.current = null;
    }
  }, []);

  const value = useMemo<ListCursorContextValue>(
    () => ({
      store,
      hoverCard,
      focusCard,
      attachList,
      detachList,
      attachDetail,
      detachDetail,
      popoverRef,
      globalHandlerRef,
      listSourceRef,
      detailSourceRef,
      focusedIdRef,
      openCardStateRef,
      kanbanRef,
      boardFilterRef,
      lastPointerRef,
    }),
    [attachDetail, attachList, detachDetail, detachList, focusCard, focusedIdRef, hoverCard, store],
  );

  return <ListCursorContext.Provider value={value}>{children}</ListCursorContext.Provider>;
}

export function useListKeyboardNav(): ListCursorContextValue {
  const value = useContext(ListCursorContext);
  if (!value) {
    throw new Error('useListKeyboardNav must be used within ListCursorProvider');
  }
  return value;
}

export function useFocusedCardId(): string | null {
  const { store } = useListKeyboardNav();
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useRegisterListCursor(registration: ListRegistration): {
  focusedIdRef: MutableRefObject<string | null>;
} {
  const { attachList, detachList, focusedIdRef } = useListKeyboardNav();
  const sourceRef = useRef(registration);
  sourceRef.current = registration;

  useEffect(() => {
    attachList(sourceRef);
    return () => {
      detachList(sourceRef);
    };
  }, [attachList, detachList]);

  return { focusedIdRef };
}

export function useRegisterBoardFilters(controls: BoardFilterControls): void {
  const api = useListKeyboardNav();
  const sourceRef = useRef(controls);
  sourceRef.current = controls;

  useEffect(() => {
    api.boardFilterRef.current = sourceRef;
    return () => {
      if (api.boardFilterRef.current === sourceRef) {
        api.boardFilterRef.current = null;
      }
    };
  }, [api.boardFilterRef]);
}

export function useRegisterDetailCard(card: Card | null): void {
  const { attachDetail, detachDetail } = useListKeyboardNav();
  const sourceRef = useRef<Card | null>(card);
  sourceRef.current = card;

  useEffect(() => {
    attachDetail(sourceRef);
    return () => {
      detachDetail(sourceRef);
    };
  }, [attachDetail, detachDetail]);
}

export function useCardCursor(cardId: string): {
  focused: boolean;
  rowProps: {
    'data-card-row': string;
    'data-list-cursor'?: 'true';
    onMouseMove: (event: ReactMouseEvent<HTMLElement>) => void;
  };
} {
  const { store, hoverCard, lastPointerRef } = useListKeyboardNav();
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeCard(cardId, listener),
    [cardId, store],
  );
  const getSnapshot = useCallback(() => store.getSnapshot() === cardId, [cardId, store]);
  const focused = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const onMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      const last = lastPointerRef.current;
      if (last && last.x === event.clientX && last.y === event.clientY) {
        return;
      }
      lastPointerRef.current = { x: event.clientX, y: event.clientY };
      hoverCard(cardId);
    },
    [cardId, hoverCard, lastPointerRef],
  );
  return {
    focused,
    rowProps: {
      'data-card-row': cardId,
      ...(focused ? { 'data-list-cursor': 'true' as const } : {}),
      onMouseMove,
    },
  };
}

export type { GlobalShortcutAction };

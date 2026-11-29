import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { Card } from '@agent-kanban/shared';
import {
  dragCardIds,
  isKanbanDragBlockedTarget,
  parseKanbanColumnId,
  type KanbanColumnId,
} from '../lib/kanbanBoard.js';

const DRAG_THRESHOLD_PX = 6;

const KanbanDropContext = createContext<KanbanColumnId | null>(null);

export function useKanbanDropColumn(): KanbanColumnId | null {
  return useContext(KanbanDropContext);
}

export function KanbanBoardDnd({
  cards,
  selectedIds,
  onDrop,
  children,
}: {
  cards: readonly Card[];
  selectedIds: readonly string[];
  onDrop: (cards: readonly Card[], target: KanbanColumnId, origin: KanbanColumnId) => void;
  children: ReactNode;
}) {
  const [overColumn, setOverColumn] = useState<KanbanColumnId | null>(null);
  const [dragBadge, setDragBadge] = useState<{ x: number; y: number; label: string } | null>(null);
  const cardsRef = useRef(cards);
  const selectedIdsRef = useRef(selectedIds);
  const onDropRef = useRef(onDrop);
  const stopRef = useRef<(() => void) | null>(null);
  cardsRef.current = cards;
  selectedIdsRef.current = selectedIds;
  onDropRef.current = onDrop;

  useEffect(() => {
    return () => {
      stopRef.current?.();
    };
  }, []);

  const beginPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target;
    if (isKanbanDragBlockedTarget(target)) {
      return;
    }
    if (!(target instanceof Element)) {
      return;
    }
    const row = target.closest('[data-card-row]');
    const cardId = row?.getAttribute('data-card-row');
    if (!row || !cardId) {
      return;
    }
    const origin = parseKanbanColumnId(
      row.closest('[data-kanban-column]')?.getAttribute('data-kanban-column') ?? null,
    );
    if (!origin) {
      return;
    }
    const cardIds = dragCardIds({ cardId, selectedIds: selectedIdsRef.current });
    const session = {
      pointerId: event.pointerId,
      cardIds,
      origin,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
      over: null as KanbanColumnId | null,
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== session.pointerId) {
        return;
      }
      const dx = moveEvent.clientX - session.startX;
      const dy = moveEvent.clientY - session.startY;
      if (!session.dragging) {
        if (dx * dx + dy * dy < DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX) {
          return;
        }
        session.dragging = true;
        markDragging(session.cardIds, true);
        if (event.currentTarget instanceof HTMLElement) {
          try {
            event.currentTarget.setPointerCapture(session.pointerId);
          } catch {
            // The pointer can already be gone if the browser started a native drag.
          }
        }
      }
      const over = columnAtPoint(moveEvent.clientX, moveEvent.clientY);
      session.over = over;
      setOverColumn((current) => (current === over ? current : over));
      if (session.cardIds.length > 1) {
        setDragBadge({
          x: moveEvent.clientX + 12,
          y: moveEvent.clientY + 16,
          label: `Moving ${session.cardIds.length} cards`,
        });
      }
    };

    const finish = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== session.pointerId) {
        return;
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      stopRef.current = null;
      markDragging(session.cardIds, false);
      setDragBadge(null);
      setOverColumn(null);
      if (
        event.currentTarget instanceof HTMLElement &&
        event.currentTarget.hasPointerCapture(session.pointerId)
      ) {
        event.currentTarget.releasePointerCapture(session.pointerId);
      }
      if (!session.dragging) {
        return;
      }
      const suppressNextClick = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        document.removeEventListener('click', suppressNextClick, true);
      };
      document.addEventListener('click', suppressNextClick, true);
      window.setTimeout(() => {
        document.removeEventListener('click', suppressNextClick, true);
      }, 250);
      const over = columnAtPoint(endEvent.clientX, endEvent.clientY) ?? session.over;
      if (!over) {
        return;
      }
      const moved = session.cardIds.flatMap((id) => {
        const card = cardsRef.current.find((candidate) => candidate.id === id);
        return card ? [card] : [];
      });
      onDropRef.current(moved, over, session.origin);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    stopRef.current = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      markDragging(session.cardIds, false);
      setDragBadge(null);
    };
  };

  return (
    <KanbanDropContext.Provider value={overColumn}>
      <div
        className="flex min-h-0 flex-1 flex-col"
        onPointerDown={beginPointer}
        onDragStartCapture={(event) => {
          event.preventDefault();
        }}
      >
        {children}
        {dragBadge ? (
          <div
            className="pointer-events-none fixed z-50 rounded-full bg-slate-900 px-3 py-1 text-xs font-semibold text-white shadow-lg"
            style={{ left: dragBadge.x, top: dragBadge.y }}
          >
            {dragBadge.label}
          </div>
        ) : null}
      </div>
    </KanbanDropContext.Provider>
  );
}

function columnAtPoint(x: number, y: number): KanbanColumnId | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const element = document.elementFromPoint(x, y);
  if (!(element instanceof Element)) {
    return null;
  }
  return parseKanbanColumnId(
    element.closest('[data-kanban-column]')?.getAttribute('data-kanban-column') ?? null,
  );
}

function markDragging(cardIds: readonly string[], dragging: boolean): void {
  if (typeof document === 'undefined' || typeof CSS === 'undefined') {
    return;
  }
  for (const id of cardIds) {
    const row = document.querySelector(`[data-card-row="${CSS.escape(id)}"]`);
    if (!(row instanceof HTMLElement)) {
      continue;
    }
    if (dragging) {
      row.setAttribute('data-dragging', 'true');
    } else {
      row.removeAttribute('data-dragging');
    }
  }
}

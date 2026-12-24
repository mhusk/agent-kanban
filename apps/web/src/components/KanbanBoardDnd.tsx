import {
  DndContext,
  DragOverlay,
  PointerSensor,
  type PointerSensorOptions,
  closestCorners,
  pointerWithin,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DropAnimation,
} from '@dnd-kit/core';
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { Card, User } from '@agent-kanban/shared';
import { CardRow } from './CardRow.js';
import {
  KANBAN_GROUP_IDS,
  columnForGroup,
  findKanbanGroup,
  isKanbanDragBlockedTarget,
  isKanbanGroupId,
  projectKanbanDrag,
  resolveDragMovingIds,
  type KanbanColumnId,
  type KanbanDragProjection,
  type KanbanGroupId,
  type KanbanGroups,
} from '../lib/kanbanBoard.js';

const DROP_ANIMATION: DropAnimation = { duration: 180, easing: 'ease' };

class KanbanPointerSensor extends PointerSensor {
  static override activators = [
    {
      eventName: 'onPointerDown' as const,
      handler: (
        { nativeEvent: event }: ReactPointerEvent,
        { onActivation }: PointerSensorOptions,
      ) => {
        if (!event.isPrimary || event.button !== 0) {
          return false;
        }
        if (isKanbanDragBlockedTarget(event.target)) {
          return false;
        }
        onActivation?.({ event });
        return true;
      },
    },
  ];
}

function rectsOverlapHorizontally(
  left: { left: number; right: number },
  right: { left: number; right: number },
): boolean {
  return left.left < right.right && left.right > right.left;
}

function detectKanbanCollision(
  args: Parameters<CollisionDetection>[0],
  movingIds: readonly string[],
): ReturnType<CollisionDetection> {
  const moving = new Set(movingIds);
  const droppableContainers =
    moving.size === 0
      ? args.droppableContainers
      : args.droppableContainers.filter((container) => !moving.has(String(container.id)));
  const nextArgs = { ...args, droppableContainers };
  const pointerHits = pointerWithin(nextArgs);
  const pointerCard = pointerHits.find((hit) => !isKanbanGroupId(String(hit.id)));
  if (pointerCard) {
    return [pointerCard];
  }
  const pointerGroup = pointerHits.find((hit) => isKanbanGroupId(String(hit.id)));
  if (pointerGroup) {
    const groupRect = args.droppableRects.get(pointerGroup.id);
    const cardsInGroup = [];
    for (const container of nextArgs.droppableContainers) {
      if (isKanbanGroupId(String(container.id)) || moving.has(String(container.id))) {
        continue;
      }
      const rect = args.droppableRects.get(container.id);
      if (!groupRect || !rect || !rectsOverlapHorizontally(rect, groupRect)) {
        continue;
      }
      cardsInGroup.push(container);
    }
    if (cardsInGroup.length === 0) {
      return [pointerGroup];
    }
    const cardHit = closestCorners({ ...nextArgs, droppableContainers: cardsInGroup })[0];
    if (cardHit) {
      return [cardHit];
    }
    return [pointerGroup];
  }
  const corners = closestCorners(nextArgs);
  const cornerCard = corners.find((hit) => !isKanbanGroupId(String(hit.id)));
  if (cornerCard) {
    return [cornerCard];
  }
  return pointerHits.length > 0 ? pointerHits : corners;
}

export interface KanbanDropResult {
  cards: readonly Card[];
  target: KanbanColumnId;
  origin: KanbanColumnId;
  targetGroup: KanbanGroupId;
  targetIndex: number;
}

interface DragSession {
  cardIds: string[];
  activeGroup: KanbanGroupId;
  origin: KanbanColumnId;
  width: number;
  title: string;
}

interface KanbanDndContextValue {
  projection: KanbanDragProjection | null;
  cardsById: ReadonlyMap<string, Card>;
  draggingIds: readonly string[];
  draggingColumn: KanbanColumnId | null;
}

const KanbanDndContext = createContext<KanbanDndContextValue>({
  projection: null,
  cardsById: new Map(),
  draggingIds: [],
  draggingColumn: null,
});

export function useKanbanBoardDnd(): KanbanDndContextValue {
  return useContext(KanbanDndContext);
}

export function useKanbanDropColumn(): KanbanColumnId | null {
  const { projection } = useKanbanBoardDnd();
  if (!projection) {
    return null;
  }
  return columnForGroup(projection.targetGroup);
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => {
      setReduced(media.matches);
    };
    update();
    media.addEventListener('change', update);
    return () => {
      media.removeEventListener('change', update);
    };
  }, []);
  return reduced;
}

function suppressNextClick(): void {
  const suppress = (clickEvent: MouseEvent) => {
    const target = clickEvent.target;
    if (!(target instanceof Element) || target.closest('[data-card-row]') === null) {
      return;
    }
    clickEvent.preventDefault();
    clickEvent.stopPropagation();
  };
  document.addEventListener('click', suppress, true);
  window.setTimeout(() => {
    document.removeEventListener('click', suppress, true);
  }, 250);
}

function sameProjection(current: KanbanDragProjection | null, next: KanbanDragProjection): boolean {
  if (
    !current ||
    current.targetGroup !== next.targetGroup ||
    current.targetIndex !== next.targetIndex
  ) {
    return false;
  }
  return KANBAN_GROUP_IDS.every(
    (group) => current.groups[group].join('\0') === next.groups[group].join('\0'),
  );
}

function placementFor(
  active: DragOverEvent['active'] | DragEndEvent['active'],
  over: DragOverEvent['over'] | DragEndEvent['over'],
): 'before' | 'after' {
  const translated = active.rect.current.translated;
  const overRect = over?.rect;
  if (!translated || !overRect) {
    return 'before';
  }
  const activeMiddle = translated.top + translated.height / 2;
  const overMiddle = overRect.top + overRect.height / 2;
  return activeMiddle > overMiddle ? 'after' : 'before';
}

export function KanbanBoardDnd({
  cards,
  groups,
  selectedIds,
  usersById,
  onDrop,
  children,
}: {
  cards: readonly Card[];
  groups: KanbanGroups;
  selectedIds: readonly string[];
  usersById: ReadonlyMap<string, User>;
  onDrop: (result: KanbanDropResult) => void;
  children: ReactNode;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const [projection, setProjection] = useState<KanbanDragProjection | null>(null);
  const [overlayCard, setOverlayCard] = useState<Card | null>(null);
  const [overlayWidth, setOverlayWidth] = useState(320);
  const [overlayCount, setOverlayCount] = useState(1);
  const [draggingIds, setDraggingIds] = useState<readonly string[]>([]);
  const [draggingColumn, setDraggingColumn] = useState<KanbanColumnId | null>(null);
  const cardsRef = useRef(cards);
  const groupsRef = useRef(groups);
  const selectedIdsRef = useRef(selectedIds);
  const onDropRef = useRef(onDrop);
  const sessionRef = useRef<DragSession | null>(null);
  const projectionRef = useRef<KanbanDragProjection | null>(null);
  const boardScrollRef = useRef(0);
  const dragScrollLockRef = useRef<number | null>(null);
  cardsRef.current = cards;
  groupsRef.current = groups;
  selectedIdsRef.current = selectedIds;
  onDropRef.current = onDrop;

  const sensors = useSensors(
    useSensor(KanbanPointerSensor, { activationConstraint: { distance: 6 } }),
  );
  const collisionDetection: CollisionDetection = (args) =>
    detectKanbanCollision(args, sessionRef.current?.cardIds ?? []);
  const cardsById = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);

  useEffect(() => {
    const onScroll = (event: Event) => {
      const node = event.target;
      if (!(node instanceof HTMLElement) || !node.hasAttribute('data-kanban-scroll')) {
        return;
      }
      const lock = dragScrollLockRef.current;
      if (lock !== null && node.scrollLeft < lock - 16) {
        node.scrollLeft = lock;
        return;
      }
      boardScrollRef.current = node.scrollLeft;
    };
    document.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('scroll', onScroll, true);
      document.documentElement.classList.remove('kanban-dragging');
    };
  }, []);

  useLayoutEffect(() => {
    if (!sessionRef.current) {
      return;
    }
    const node = document.querySelector('[data-kanban-scroll]');
    if (!(node instanceof HTMLElement)) {
      return;
    }
    const lock = dragScrollLockRef.current;
    if (lock !== null && node.scrollLeft < lock - 16) {
      node.scrollLeft = lock;
    }
  });

  const publishProjection = (next: KanbanDragProjection | null) => {
    projectionRef.current = next;
    setProjection(next);
  };

  const clearDrag = () => {
    document.documentElement.classList.remove('kanban-dragging');
    sessionRef.current = null;
    dragScrollLockRef.current = null;
    publishProjection(null);
    setDraggingIds([]);
    setDraggingColumn(null);
    setOverlayCard(null);
  };

  const projectFrom = (overId: string | null, placement: 'before' | 'after') => {
    const session = sessionRef.current;
    if (!session) {
      return null;
    }
    return projectKanbanDrag({
      groups: groupsRef.current,
      movingIds: session.cardIds,
      overId,
      overPlacement: placement,
      activeGroup: session.activeGroup,
    });
  };

  const onDragStart = (event: DragStartEvent) => {
    const cardId = String(event.active.id);
    const card = cardsRef.current.find((candidate) => candidate.id === cardId);
    const located = findKanbanGroup(groupsRef.current, cardId);
    if (!card || !located) {
      return;
    }
    const movingIds = resolveDragMovingIds({
      groups: groupsRef.current,
      dragIds: selectedIdsRef.current,
      activeId: cardId,
      activeGroup: located.group,
    });
    const row = document.querySelector(`[data-card-row="${CSS.escape(cardId)}"]`);
    const width = row instanceof HTMLElement ? row.getBoundingClientRect().width : 320;
    sessionRef.current = {
      cardIds: movingIds,
      activeGroup: located.group,
      origin: columnForGroup(located.group),
      width,
      title: card.title,
    };
    const scroller = document.querySelector('[data-kanban-scroll]');
    if (scroller instanceof HTMLElement) {
      boardScrollRef.current = scroller.scrollLeft;
      dragScrollLockRef.current = scroller.scrollLeft;
    }
    setDraggingIds(movingIds);
    setDraggingColumn(columnForGroup(located.group));
    document.documentElement.classList.add('kanban-dragging');
    setOverlayCard(card);
    setOverlayWidth(width);
    setOverlayCount(movingIds.length);
    publishProjection(
      projectKanbanDrag({
        groups: groupsRef.current,
        movingIds,
        overId: cardId,
        overPlacement: 'before',
        activeGroup: located.group,
      }),
    );
  };

  const onDragOver = (event: DragOverEvent) => {
    const session = sessionRef.current;
    const overId = event.over ? String(event.over.id) : null;
    // The dragged card's placeholder keeps its id. Treating that hit as a new
    // target snaps the slot back to the origin, which moves the placeholder
    // under the pointer again and loops until React aborts.
    if (session && overId !== null && session.cardIds.includes(overId)) {
      return;
    }
    const next = projectFrom(overId, placementFor(event.active, event.over));
    if (!next || sameProjection(projectionRef.current, next)) {
      return;
    }
    publishProjection(next);
  };

  const finish = (event: DragEndEvent | null) => {
    const session = sessionRef.current;
    const scroller = document.querySelector('[data-kanban-scroll]');
    const lock = dragScrollLockRef.current;
    if (scroller instanceof HTMLElement && lock !== null && scroller.scrollLeft < lock - 16) {
      scroller.scrollLeft = lock;
    }
    const overId = event?.over ? String(event.over.id) : null;
    const overPlaceholder = session !== null && overId !== null && session.cardIds.includes(overId);
    const placement = event ? placementFor(event.active, event.over) : 'before';
    const next =
      event && session
        ? overPlaceholder
          ? projectionRef.current
          : projectFrom(overId, placement)
        : null;
    clearDrag();
    if (!event || !session || !next) {
      return;
    }
    suppressNextClick();
    const moved = session.cardIds.flatMap((id) => {
      const card = cardsRef.current.find((candidate) => candidate.id === id);
      return card ? [card] : [];
    });
    onDropRef.current({
      cards: moved,
      target: columnForGroup(next.targetGroup),
      origin: session.origin,
      targetGroup: next.targetGroup,
      targetIndex: next.targetIndex,
    });
  };

  const dndContextValue = useMemo<KanbanDndContextValue>(
    () => ({ projection, cardsById, draggingIds, draggingColumn }),
    [cardsById, draggingColumn, draggingIds, projection],
  );

  return (
    <KanbanDndContext.Provider value={dndContextValue}>
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        autoScroll={{ layoutShiftCompensation: false, threshold: { x: 0.05, y: 0.1 } }}
        accessibility={{
          announcements: {
            onDragStart: () => {
              const session = sessionRef.current;
              if (!session) {
                return undefined;
              }
              return session.cardIds.length > 1
                ? `Moving ${session.cardIds.length} cards`
                : `Picked up ${session.title}`;
            },
            onDragOver: ({ over }) => {
              if (!over) {
                return undefined;
              }
              const id = String(over.id);
              return isKanbanGroupId(id) ? `Over ${columnForGroup(id)}` : undefined;
            },
            onDragEnd: ({ over }) => (over ? 'Card dropped' : 'Move cancelled'),
            onDragCancel: () => 'Move cancelled',
          },
        }}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={(event) => {
          finish(event);
        }}
        onDragCancel={() => {
          clearDrag();
          suppressNextClick();
        }}
      >
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        <DragOverlay
          dropAnimation={reducedMotion ? null : DROP_ANIMATION}
          style={{ pointerEvents: 'none' }}
          zIndex={60}
        >
          {overlayCard ? (
            <div
              className="kanban-drag-overlay relative"
              style={{ width: overlayWidth }}
              aria-hidden="true"
            >
              <CardRow element="div" card={overlayCard} usersById={usersById} />
              {overlayCount > 1 ? (
                <div className="kanban-drag-badge">{`Moving ${overlayCount} cards`}</div>
              ) : null}
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </KanbanDndContext.Provider>
  );
}

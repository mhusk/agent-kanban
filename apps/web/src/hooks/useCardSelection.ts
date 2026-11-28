import { useState } from 'react';

export interface CardSelectionSnapshot {
  selectedIds: readonly string[];
  anchorId: string | null;
  selectMode: boolean;
}

export interface ListSelection {
  selectedIds: readonly string[];
  selectedCount: number;
  selectMode: boolean;
  isSelected: (cardId: string) => boolean;
  toggleSelectMode: () => void;
  clearSelection: () => void;
  selectAllVisible: () => void;
  toggleCard: (cardId: string, shiftKey: boolean) => void;
}

export function createCardSelectionSnapshot(): CardSelectionSnapshot {
  return { selectedIds: [], anchorId: null, selectMode: false };
}

export function cardSelectionContextKey(
  parts: readonly (string | number | boolean | null | undefined)[],
): string {
  return parts
    .map((part) => (part === null || part === undefined ? '' : String(part)))
    .join('\u001f');
}

export function uniqueCardIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

export function toggleSelectMode(state: CardSelectionSnapshot): CardSelectionSnapshot {
  return { ...state, selectMode: !state.selectMode };
}

export function clearCardSelection(state: CardSelectionSnapshot): CardSelectionSnapshot {
  return { ...state, selectedIds: [], anchorId: null };
}

export function resetCardSelectionForContext(): CardSelectionSnapshot {
  return createCardSelectionSnapshot();
}

export function selectAllVisible(
  state: CardSelectionSnapshot,
  orderedIds: readonly string[],
): CardSelectionSnapshot {
  const selectedIds = uniqueCardIds(orderedIds);
  return {
    ...state,
    selectedIds,
    anchorId: selectedIds[0] ?? null,
  };
}

export function pruneCardSelection(
  state: CardSelectionSnapshot,
  orderedIds: readonly string[],
): CardSelectionSnapshot {
  const visible = uniqueCardIds(orderedIds);
  const visibleSet = new Set(visible);
  const selectedIds = visible.filter((id) => state.selectedIds.includes(id));
  const anchorId =
    state.anchorId !== null && visibleSet.has(state.anchorId) ? state.anchorId : null;
  if (
    anchorId === state.anchorId &&
    selectedIds.length === state.selectedIds.length &&
    selectedIds.every((id, index) => id === state.selectedIds[index])
  ) {
    return state;
  }
  return { ...state, selectedIds, anchorId };
}

export function applyCardSelectionClick(
  state: CardSelectionSnapshot,
  orderedIds: readonly string[],
  cardId: string,
  shiftKey: boolean,
): CardSelectionSnapshot {
  const ids = uniqueCardIds(orderedIds);
  const indexById = new Map(ids.map((id, index) => [id, index]));
  if (!indexById.has(cardId)) {
    return state;
  }

  const anchorIndex =
    state.anchorId !== null && indexById.has(state.anchorId)
      ? indexById.get(state.anchorId)!
      : null;
  if (shiftKey && anchorIndex !== null) {
    const targetIndex = indexById.get(cardId)!;
    const from = Math.min(anchorIndex, targetIndex);
    const to = Math.max(anchorIndex, targetIndex);
    const next = new Set(state.selectedIds);
    for (let index = from; index <= to; index += 1) {
      next.add(ids[index]!);
    }
    return {
      ...state,
      selectedIds: ids.filter((id) => next.has(id)),
      anchorId: state.anchorId,
    };
  }

  const next = new Set(state.selectedIds);
  if (next.has(cardId)) {
    next.delete(cardId);
  } else {
    next.add(cardId);
  }
  return {
    ...state,
    selectedIds: ids.filter((id) => next.has(id)),
    anchorId: cardId,
  };
}

export function useCardSelection(orderedIds: readonly string[], contextKey: string): ListSelection {
  const [context, setContext] = useState(contextKey);
  const [snapshot, setSnapshot] = useState(createCardSelectionSnapshot);

  if (context !== contextKey) {
    setContext(contextKey);
    setSnapshot(resetCardSelectionForContext());
  }

  const visible = pruneCardSelection(
    context === contextKey ? snapshot : createCardSelectionSnapshot(),
    orderedIds,
  );

  const commit = (next: CardSelectionSnapshot) => {
    setSnapshot(next);
  };

  return {
    selectedIds: visible.selectedIds,
    selectedCount: visible.selectedIds.length,
    selectMode: visible.selectMode,
    isSelected: (cardId: string) => visible.selectedIds.includes(cardId),
    toggleSelectMode: () => commit(toggleSelectMode(visible)),
    clearSelection: () => commit(clearCardSelection(visible)),
    selectAllVisible: () => commit(selectAllVisible(visible, orderedIds)),
    toggleCard: (cardId: string, shiftKey: boolean) =>
      commit(applyCardSelectionClick(visible, orderedIds, cardId, shiftKey)),
  };
}

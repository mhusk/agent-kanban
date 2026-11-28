import { describe, expect, it } from 'vitest';
import {
  applyCardSelectionClick,
  cardSelectionContextKey,
  clearCardSelection,
  createCardSelectionSnapshot,
  pruneCardSelection,
  resetCardSelectionForContext,
  selectAllVisible,
  toggleSelectMode,
} from '../hooks/useCardSelection.js';

const ORDER = ['alpha', 'bravo', 'charlie', 'delta'] as const;

describe('useCardSelection', () => {
  it('toggles a card and moves the shift-click anchor', () => {
    const first = applyCardSelectionClick(createCardSelectionSnapshot(), ORDER, 'bravo', false);
    expect(first).toEqual({
      selectedIds: ['bravo'],
      anchorId: 'bravo',
      selectMode: false,
    });

    const second = applyCardSelectionClick(first, ORDER, 'bravo', false);
    expect(second.selectedIds).toEqual([]);
    expect(second.anchorId).toBe('bravo');
  });

  it('shift-click selects the inclusive range and keeps cards outside it', () => {
    const anchored = applyCardSelectionClick(
      { selectedIds: ['delta'], anchorId: 'alpha', selectMode: false },
      ORDER,
      'charlie',
      true,
    );
    expect(anchored.selectedIds).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
    expect(anchored.anchorId).toBe('alpha');

    const backward = applyCardSelectionClick(
      { selectedIds: [], anchorId: 'charlie', selectMode: true },
      ORDER,
      'alpha',
      true,
    );
    expect(backward.selectedIds).toEqual(['alpha', 'bravo', 'charlie']);
    expect(backward.anchorId).toBe('charlie');
    expect(backward.selectMode).toBe(true);
  });

  it('shift-click without an anchor toggles just that card', () => {
    const next = applyCardSelectionClick(createCardSelectionSnapshot(), ORDER, 'delta', true);
    expect(next.selectedIds).toEqual(['delta']);
    expect(next.anchorId).toBe('delta');
  });

  it('ignores clicks for cards that are not in the ordered list', () => {
    const state = createCardSelectionSnapshot();
    expect(applyCardSelectionClick(state, ORDER, 'missing', false)).toBe(state);
  });

  it('selects every visible id once and clear keeps select mode', () => {
    const selected = selectAllVisible(
      { selectedIds: ['bravo'], anchorId: 'bravo', selectMode: true },
      ['alpha', 'alpha', 'charlie'],
    );
    expect(selected.selectedIds).toEqual(['alpha', 'charlie']);
    expect(selected.anchorId).toBe('alpha');
    expect(selected.selectMode).toBe(true);

    const cleared = clearCardSelection(selected);
    expect(cleared.selectedIds).toEqual([]);
    expect(cleared.anchorId).toBeNull();
    expect(cleared.selectMode).toBe(true);
  });

  it('prunes hidden ids and resets selection when the route or filter changes', () => {
    const selected = {
      selectedIds: ['alpha', 'hidden'],
      anchorId: 'hidden',
      selectMode: true,
    };
    expect(pruneCardSelection(selected, ['charlie', 'alpha'])).toEqual({
      selectedIds: ['alpha'],
      anchorId: null,
      selectMode: true,
    });
    expect(pruneCardSelection(selected, ['hidden', 'alpha'])).toEqual({
      selectedIds: ['hidden', 'alpha'],
      anchorId: 'hidden',
      selectMode: true,
    });

    const reset = resetCardSelectionForContext();
    expect(reset).toEqual(createCardSelectionSnapshot());
    expect(toggleSelectMode(reset).selectMode).toBe(true);
  });

  it('builds a context key that changes when a filter changes', () => {
    expect(cardSelectionContextKey(['todo', '', null, 'all'])).toBe(
      cardSelectionContextKey(['todo', undefined, '', 'all']),
    );
    expect(cardSelectionContextKey(['todo', 'milk', null, 'all'])).not.toBe(
      cardSelectionContextKey(['todo', '', null, 'all']),
    );
  });
});

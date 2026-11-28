import { useEffect, useRef } from 'react';
import type { KanbanNavigation } from '../lib/kanbanBoard.js';
import { useListKeyboardNav } from './useListKeyboardNav.js';

export function useKanbanKeyboardNav(navigation: KanbanNavigation): void {
  const { kanbanRef } = useListKeyboardNav();
  const sourceRef = useRef(navigation);
  sourceRef.current = navigation;

  useEffect(() => {
    kanbanRef.current = sourceRef;
    return () => {
      if (kanbanRef.current === sourceRef) {
        kanbanRef.current = null;
      }
    };
  }, [kanbanRef]);
}

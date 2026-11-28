import { createContext, useContext, type ReactNode } from 'react';
import type { Card } from '@agent-kanban/shared';
import type { QuickEditKind } from '../lib/shortcuts.js';

interface ShortcutChrome {
  openCheatsheet: () => void;
  openQuickEdit: (kind: QuickEditKind, cards: readonly Card[]) => void;
}

const ShortcutChromeContext = createContext<ShortcutChrome | null>(null);

export function ShortcutChromeProvider({
  openCheatsheet,
  openQuickEdit,
  children,
}: {
  openCheatsheet: () => void;
  openQuickEdit: (kind: QuickEditKind, cards: readonly Card[]) => void;
  children: ReactNode;
}) {
  return (
    <ShortcutChromeContext.Provider value={{ openCheatsheet, openQuickEdit }}>
      {children}
    </ShortcutChromeContext.Provider>
  );
}

function useShortcutChrome(): ShortcutChrome {
  const chrome = useContext(ShortcutChromeContext);
  if (!chrome) {
    throw new Error('Shortcut chrome must be used within ShortcutChromeProvider');
  }
  return chrome;
}

export function useOpenCheatsheet(): () => void {
  return useShortcutChrome().openCheatsheet;
}

export function useOpenQuickEdit(): (kind: QuickEditKind, cards: readonly Card[]) => void {
  return useShortcutChrome().openQuickEdit;
}

import { createContext, useContext, type ReactNode } from 'react';

const ShortcutChromeContext = createContext<(() => void) | null>(null);

export function ShortcutChromeProvider({
  openCheatsheet,
  children,
}: {
  openCheatsheet: () => void;
  children: ReactNode;
}) {
  return (
    <ShortcutChromeContext.Provider value={openCheatsheet}>
      {children}
    </ShortcutChromeContext.Provider>
  );
}

export function useOpenCheatsheet(): () => void {
  const openCheatsheet = useContext(ShortcutChromeContext);
  if (!openCheatsheet) {
    throw new Error('useOpenCheatsheet must be used within ShortcutChromeProvider');
  }
  return openCheatsheet;
}

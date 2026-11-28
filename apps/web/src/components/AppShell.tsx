import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { APP_NAME, type Card, type User } from '@agent-kanban/shared';
import {
  CalendarDays,
  CheckCircle2,
  Flame,
  ListTodo,
  Plus,
  Settings,
  type LucideIcon,
} from 'lucide-react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { fetchHouseholdUsers } from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { useDesktopBoardMode } from '../hooks/useDesktopBoardMode.js';
import { readBackgroundLocation } from '../lib/boardNavigation.js';
import { moveKanbanFocus, type KanbanNavigation } from '../lib/kanbanBoard.js';
import { ActivePage } from '../pages/ActivePage.js';
import { CardDetailPage } from '../pages/CardDetailPage.js';
import { DonePage } from '../pages/DonePage.js';
import { KanbanBoardPage } from '../pages/KanbanBoardPage.js';
import { SchedulePage } from '../pages/SchedulePage.js';
import { SettingsPage } from '../pages/SettingsPage.js';
import { TodoPage } from '../pages/TodoPage.js';
import { CardDetailDrawer } from './CardDetailDrawer.js';
import {
  useGlobalShortcuts,
  useSyncShortcutPopovers,
  type InstantCardAction,
} from '../hooks/useGlobalShortcuts.js';
import { ListCursorProvider, useListKeyboardNav } from '../hooks/useListKeyboardNav.js';
import { resolveActionCards, type QuickEditKind } from '../lib/shortcuts.js';
import { OfflineBanner } from './OfflineBanner.js';
import { CommandPalette, type BoardPaletteAction } from './CommandPalette.js';
import { QuickActionPopover } from './QuickActionPopover.js';
import { QuickAddModal } from './QuickAddModal.js';
import { ShortcutChromeProvider } from './ShortcutChrome.js';
import { ShortcutsHelpModal } from './ShortcutsHelpModal.js';
import { ToastProvider } from './ToastProvider.js';

interface TabConfig {
  to: string;
  label: string;
  title: string;
  icon: LucideIcon;
}

const TABS: readonly TabConfig[] = [
  { to: '/', label: 'To-Do', title: 'To-Do', icon: ListTodo },
  { to: '/active', label: 'Active', title: 'Active', icon: Flame },
  { to: '/schedule', label: 'Schedule', title: 'Schedule', icon: CalendarDays },
  { to: '/done', label: 'Done', title: 'Done', icon: CheckCircle2 },
  { to: '/settings', label: 'Settings', title: 'Settings', icon: Settings },
] as const;

export interface AppShellProps {
  user: User;
}

export function AppShell({ user }: AppShellProps) {
  return (
    <ToastProvider>
      <ListCursorProvider>
        <AppShellLayout user={user} />
      </ListCursorProvider>
    </ToastProvider>
  );
}

function AppShellLayout({ user }: AppShellProps) {
  const { mode, signOut, getAccessToken } = useAppAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const cursor = useListKeyboardNav();
  const { view, isDesktop, setView, toggleView } = useDesktopBoardMode();
  const backgroundLocation = readBackgroundLocation(location.state);
  const routeLocation = backgroundLocation ?? location;
  const boardViewActive = view === 'board' && routeLocation.pathname === '/';
  const drawerOpen = backgroundLocation !== null && location.pathname.startsWith('/cards/');
  cursor.openCardStateRef.current = boardViewActive
    ? { backgroundLocation: backgroundLocation ?? location }
    : null;
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [cheatsheetOpen, setCheatsheetOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickEdit, setQuickEdit] = useState<QuickEditKind | null>(null);
  const [editCards, setEditCards] = useState<readonly Card[]>([]);
  const instantActionRef = useRef<(action: InstantCardAction) => void>(() => undefined);
  const overlayOpen = quickAddOpen || cheatsheetOpen || paletteOpen || quickEdit !== null;
  const overlayWasOpen = useRef(false);

  const closeQuickEdit = () => setQuickEdit(null);
  const openCheatsheet = () => setCheatsheetOpen(true);
  const openQuickEdit = (kind: QuickEditKind, cards: readonly Card[]) => {
    setPaletteOpen(false);
    setQuickAddOpen(false);
    setCheatsheetOpen(false);
    setEditCards(cards);
    setQuickEdit(kind);
  };

  useSyncShortcutPopovers({
    quickAddOpen,
    cheatsheetOpen,
    paletteOpen,
    quickEditOpen: quickEdit !== null,
    closeQuickAdd: () => setQuickAddOpen(false),
    closeCheatsheet: () => setCheatsheetOpen(false),
    closePalette: () => setPaletteOpen(false),
    closeQuickEdit,
    drawerOpen,
    closeDrawer: () => {
      if (window.history.length > 1) {
        navigate(-1);
        return;
      }
      navigate('/');
    },
  });
  useGlobalShortcuts({
    userId: user.id,
    openQuickAdd: () => setQuickAddOpen(true),
    toggleCheatsheet: () => setCheatsheetOpen((open) => !open),
    togglePalette: () => {
      setPaletteOpen((open) => {
        if (open) {
          return false;
        }
        setQuickEdit(null);
        setQuickAddOpen(false);
        setCheatsheetOpen(false);
        return true;
      });
    },
    openQuickEdit,
    instantActionRef,
  });

  useEffect(() => {
    if (overlayWasOpen.current && !overlayOpen) {
      document.getElementById('main-content')?.focus({ preventScroll: true });
    }
    overlayWasOpen.current = overlayOpen;
  }, [overlayOpen]);

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  useEffect(() => {
    if (location.pathname.startsWith('/cards/')) {
      document.title = `Card Detail | ${APP_NAME}`;
      return;
    }
    const activeTab = TABS.find((tab) => tab.to === location.pathname) ?? TABS[0];
    document.title = `${activeTab?.title ?? 'Home'} | ${APP_NAME}`;
  }, [location.pathname]);

  const showFab =
    location.pathname === '/' || location.pathname === '/active' || location.pathname === '/done';

  return (
    <ShortcutChromeProvider openCheatsheet={openCheatsheet} openQuickEdit={openQuickEdit}>
      <div className="flex min-h-dvh flex-col bg-slate-50 text-slate-900">
        <a
          href="#main-content"
          className="visually-hidden fixed top-[calc(0.5rem+var(--safe-area-top))] left-[calc(0.5rem+var(--safe-area-left))] z-50 rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white shadow"
        >
          Skip to main content
        </a>

        <header className="sticky top-0 z-20 border-b border-slate-200 bg-white pt-[var(--safe-area-top)] pr-[var(--safe-area-right)] pl-[var(--safe-area-left)]">
          <div
            className={`mx-auto flex w-full items-center justify-between gap-3 px-4 py-3 ${
              boardViewActive ? 'max-w-none' : 'max-w-xl'
            }`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <img src="/icon.svg" alt="" width={28} height={28} className="h-7 w-7 rounded-lg" />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900">{APP_NAME}</p>
                <p className="truncate text-xs text-slate-600">
                  {user.displayName} (@{user.handle})
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <div
                role="group"
                aria-label="Desktop view"
                className="hidden lg:inline-flex rounded-xl border border-slate-300 p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={view === 'board'}
                  onClick={() => setView('board')}
                  className={`min-h-11 rounded-lg px-3 text-sm font-semibold ${
                    view === 'board'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  Board
                </button>
                <button
                  type="button"
                  aria-pressed={view === 'list'}
                  onClick={() => setView('list')}
                  className={`min-h-11 rounded-lg px-3 text-sm font-semibold ${
                    view === 'list'
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  List
                </button>
              </div>
              {view === 'board' ? (
                <nav aria-label="Board" className="hidden items-center gap-1 lg:flex">
                  <NavLink
                    to="/schedule"
                    className="inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-medium text-slate-800 hover:bg-slate-100"
                  >
                    Schedule
                  </NavLink>
                  <NavLink
                    to="/settings"
                    className="inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-medium text-slate-800 hover:bg-slate-100"
                  >
                    Settings
                  </NavLink>
                  <button
                    type="button"
                    aria-label="Shortcuts help"
                    onClick={() => setCheatsheetOpen(true)}
                    className="inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-semibold text-slate-800 hover:bg-slate-100"
                  >
                    ?
                  </button>
                </nav>
              ) : null}
              {mode === 'emulator' ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
                  Emulator
                </span>
              ) : null}
              <button
                type="button"
                aria-label="Keyboard shortcuts"
                aria-expanded={cheatsheetOpen}
                aria-haspopup="dialog"
                onClick={() => setCheatsheetOpen((open) => !open)}
                className="desktop-shortcuts-button min-h-11 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 transition hover:bg-slate-100"
              >
                Shortcuts
                <kbd className="rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-600">
                  ?
                </kbd>
              </button>
              <button
                type="button"
                onClick={() => {
                  void signOut();
                }}
                className="min-h-11 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-800 transition hover:bg-slate-100"
              >
                Sign out
              </button>
            </div>
          </div>
        </header>

        <OfflineBanner />

        <main
          className={`mx-auto w-full flex-1 px-4 pt-6 pb-[calc(6rem+var(--safe-area-bottom))] ${
            boardViewActive ? 'max-w-none' : 'max-w-xl'
          }`}
        >
          <Routes location={routeLocation}>
            <Route
              path="/"
              element={
                view === 'board' ? <KanbanBoardPage user={user} /> : <TodoPage user={user} />
              }
            />
            <Route path="/active" element={<ActivePage user={user} />} />
            <Route path="/schedule" element={<SchedulePage />} />
            <Route path="/done" element={<DonePage user={user} />} />
            <Route path="/settings" element={<SettingsPage user={user} />} />
            <Route path="/cards/:id" element={<CardDetailPage user={user} />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
          {drawerOpen ? (
            <Routes>
              <Route path="/cards/:id" element={<CardDetailDrawer user={user} />} />
            </Routes>
          ) : null}

          <p className="mt-8 border-t border-slate-200 pt-4 text-center text-xs text-slate-500">
            Signed in as {user.displayName} ({user.email})
          </p>
        </main>

        {showFab ? (
          <button
            type="button"
            aria-label="New card"
            onClick={() => setQuickAddOpen(true)}
            className="fixed right-[max(1rem,var(--safe-area-right))] bottom-[calc(5rem+var(--safe-area-bottom))] z-30 flex h-14 w-14 items-center justify-center rounded-full bg-sky-700 text-white shadow-lg transition hover:bg-sky-800 active:scale-95 sm:right-[max(2rem,var(--safe-area-right))]"
          >
            <Plus className="h-6 w-6 shrink-0" strokeWidth={2.5} aria-hidden="true" />
          </button>
        ) : null}

        <QuickAddModal
          open={quickAddOpen}
          onClose={() => setQuickAddOpen(false)}
          currentUser={user}
          users={usersQuery.data ?? [user]}
        />
        <ShortcutsHelpModal open={cheatsheetOpen} onClose={() => setCheatsheetOpen(false)} />
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          onNavigate={(path) => navigate(path)}
          onQuickAdd={() => setQuickAddOpen(true)}
          onQuickEdit={(kind) => {
            const list = cursor.listSourceRef.current?.current ?? null;
            const cards = resolveActionCards({
              listCards: list?.cards ?? null,
              selectedIds: list?.selectedIds ?? [],
              focusedCardId: cursor.focusedIdRef.current,
              detailCard: cursor.detailSourceRef.current?.current ?? null,
            });
            if (cards.length === 0) {
              return;
            }
            openQuickEdit(kind, cards);
          }}
          onInstant={(action) => instantActionRef.current(action)}
          onBoard={(action) => {
            runBoardPaletteAction(action, {
              isDesktop,
              toggleView,
              focusCard: cursor.focusCard,
              focusedCardId: cursor.focusedIdRef.current,
              kanban: cursor.kanbanRef.current?.current ?? null,
            });
          }}
        />
        <QuickActionPopover
          kind={quickEdit}
          cards={editCards}
          users={usersQuery.data ?? [user]}
          onClose={closeQuickEdit}
          onCards={setEditCards}
        />

        {view === 'list' ? (
          <nav
            aria-label="Primary"
            className="fixed right-0 bottom-0 left-0 z-20 border-t border-slate-200 bg-white/95 pr-[var(--safe-area-right)] pb-[var(--safe-area-bottom)] pl-[var(--safe-area-left)] backdrop-blur"
          >
            <ul className="mx-auto grid w-full max-w-xl grid-cols-5">
              {TABS.map((tab) => {
                const Icon = tab.icon;
                return (
                  <li key={tab.to} className="min-w-0">
                    <NavLink
                      to={tab.to}
                      end={tab.to === '/'}
                      className={({ isActive }) =>
                        [
                          'flex min-h-14 w-full min-w-0 flex-col items-center justify-center gap-0.5 px-0.5 text-center text-[11px] leading-tight font-semibold transition',
                          isActive
                            ? 'border-t-2 border-sky-600 text-sky-700'
                            : 'border-t-2 border-transparent text-slate-600 hover:text-slate-900',
                        ].join(' ')
                      }
                    >
                      <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
                      <span className="max-w-full">{tab.label}</span>
                    </NavLink>
                  </li>
                );
              })}
            </ul>
          </nav>
        ) : null}
      </div>
    </ShortcutChromeProvider>
  );
}

function runBoardPaletteAction(
  action: BoardPaletteAction,
  input: {
    isDesktop: boolean;
    toggleView: () => void;
    focusCard: (cardId: string) => void;
    focusedCardId: string | null;
    kanban: KanbanNavigation | null;
  },
): void {
  switch (action) {
    case 'toggle-view':
      if (input.isDesktop) {
        input.toggleView();
      }
      return;
    case 'column-left':
    case 'column-right': {
      if (!input.kanban) {
        return;
      }
      const nextId = moveKanbanFocus({
        columns: input.kanban.columns,
        focusedCardId: input.focusedCardId,
        direction: action === 'column-left' ? 'left' : 'right',
      });
      if (nextId) {
        input.focusCard(nextId);
      }
      return;
    }
    case 'move-left':
    case 'move-right':
      input.kanban?.moveCards(action === 'move-left' ? 'left' : 'right');
      return;
    default: {
      const neverAction: never = action;
      return neverAction;
    }
  }
}

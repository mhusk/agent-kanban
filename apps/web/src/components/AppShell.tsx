import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { APP_NAME, type Card, type User } from '@agent-kanban/shared';
import {
  BarChart3,
  CalendarDays,
  CheckCircle2,
  Flame,
  ListTodo,
  Plus,
  Settings,
  type LucideIcon,
} from 'lucide-react';
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { fetchHouseholdUsers } from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { useDesktopBoardMode, type DesktopViewPreference } from '../hooks/useDesktopBoardMode.js';
import { readBackgroundLocation } from '../lib/boardNavigation.js';
import { moveKanbanFocus, type KanbanNavigation } from '../lib/kanbanBoard.js';
import { Select } from './Select.js';
import {
  useGlobalShortcuts,
  useSyncShortcutPopovers,
  type InstantCardAction,
} from '../hooks/useGlobalShortcuts.js';
import { usePushLifecycle } from '../hooks/usePushLifecycle.js';
import { ListCursorProvider, useListKeyboardNav } from '../hooks/useListKeyboardNav.js';
import { analyticsEntryMode } from '../lib/analyticsUi.js';
import { resolveActionCards, type QuickEditKind } from '../lib/shortcuts.js';
import { OfflineBanner } from './OfflineBanner.js';
import type { BoardPaletteAction } from './CommandPalette.js';
import { ShortcutChromeProvider } from './ShortcutChrome.js';
import { ToastProvider } from './ToastProvider.js';

const ActivePage = lazy(() =>
  import('../pages/ActivePage.js').then((module) => ({ default: module.ActivePage })),
);
const CardDetailPage = lazy(() =>
  import('../pages/CardDetailPage.js').then((module) => ({ default: module.CardDetailPage })),
);
const DonePage = lazy(() =>
  import('../pages/DonePage.js').then((module) => ({ default: module.DonePage })),
);
const KanbanBoardPage = lazy(() =>
  import('../pages/KanbanBoardPage.js').then((module) => ({ default: module.KanbanBoardPage })),
);
const AnalyticsPage = lazy(() =>
  import('../pages/AnalyticsPage.js').then((module) => ({ default: module.AnalyticsPage })),
);
const SchedulePage = lazy(() =>
  import('../pages/SchedulePage.js').then((module) => ({ default: module.SchedulePage })),
);
const SettingsPage = lazy(() =>
  import('../pages/SettingsPage.js').then((module) => ({ default: module.SettingsPage })),
);
const TodoPage = lazy(() =>
  import('../pages/TodoPage.js').then((module) => ({ default: module.TodoPage })),
);
const CardDetailDrawer = lazy(() =>
  import('./CardDetailDrawer.js').then((module) => ({ default: module.CardDetailDrawer })),
);
const CommandPalette = lazy(() =>
  import('./CommandPalette.js').then((module) => ({ default: module.CommandPalette })),
);
const QuickActionPopover = lazy(() =>
  import('./QuickActionPopover.js').then((module) => ({ default: module.QuickActionPopover })),
);
const QuickAddModal = lazy(() =>
  import('./QuickAddModal.js').then((module) => ({ default: module.QuickAddModal })),
);
const AnalyticsDialog = lazy(() =>
  import('./AnalyticsDialog.js').then((module) => ({ default: module.AnalyticsDialog })),
);
const ScheduleDialog = lazy(() =>
  import('./ScheduleDialog.js').then((module) => ({ default: module.ScheduleDialog })),
);
const SettingsDialog = lazy(() =>
  import('./SettingsDialog.js').then((module) => ({ default: module.SettingsDialog })),
);
const ShortcutsHelpModal = lazy(() =>
  import('./ShortcutsHelpModal.js').then((module) => ({ default: module.ShortcutsHelpModal })),
);

function RouteLoadingFallback() {
  return (
    <div
      className="flex flex-1 items-center justify-center py-12"
      role="status"
      aria-label="Loading"
    >
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-slate-300 border-t-sky-600" />
    </div>
  );
}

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
  const { mode, getAccessToken } = useAppAuth();
  usePushLifecycle(user.id, getAccessToken);
  const location = useLocation();
  const navigate = useNavigate();
  const cursor = useListKeyboardNav();
  const { view, isDesktop, setView, toggleView } = useDesktopBoardMode();
  const backgroundLocation = readBackgroundLocation(location.state);
  const routeLocation = backgroundLocation ?? location;
  const boardViewActive =
    view === 'board' &&
    (routeLocation.pathname === '/' ||
      routeLocation.pathname === '/analytics' ||
      routeLocation.pathname === '/schedule' ||
      routeLocation.pathname === '/settings');
  const drawerOpen = backgroundLocation !== null && location.pathname.startsWith('/cards/');
  cursor.openCardStateRef.current = boardViewActive
    ? { backgroundLocation: backgroundLocation ?? location }
    : null;
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [cheatsheetOpen, setCheatsheetOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickEdit, setQuickEdit] = useState<QuickEditKind | null>(null);
  const [editCards, setEditCards] = useState<readonly Card[]>([]);
  const instantActionRef = useRef<(action: InstantCardAction) => void>(() => undefined);
  const settingsEscapeRef = useRef<(() => void) | null>(null);
  const overlayOpen =
    quickAddOpen ||
    cheatsheetOpen ||
    paletteOpen ||
    scheduleOpen ||
    analyticsOpen ||
    settingsOpen ||
    quickEdit !== null;
  const overlayWasOpen = useRef(false);

  const closeQuickEdit = () => setQuickEdit(null);
  const openCheatsheet = () => setCheatsheetOpen(true);
  const closeSchedule = () => {
    setScheduleOpen(false);
    if (location.pathname === '/schedule') {
      navigate({ pathname: '/', search: location.search }, { replace: true });
    }
  };
  const closeAnalytics = () => {
    setAnalyticsOpen(false);
    if (location.pathname === '/analytics') {
      navigate({ pathname: '/', search: location.search }, { replace: true });
    }
  };
  const closeSettings = () => {
    setSettingsOpen(false);
    if (location.pathname === '/settings') {
      navigate({ pathname: '/', search: location.search }, { replace: true });
    }
  };
  const openAppPath = (path: string) => {
    if (path === '/schedule' && isDesktop && view === 'board') {
      setSettingsOpen(false);
      setAnalyticsOpen(false);
      setScheduleOpen(true);
      if (location.pathname !== '/') {
        navigate({ pathname: '/', search: location.search });
      }
      return;
    }
    if (path === '/analytics' && analyticsEntryMode({ isDesktop, view }) === 'dialog') {
      setSettingsOpen(false);
      setScheduleOpen(false);
      setAnalyticsOpen(true);
      if (location.pathname !== '/' && location.pathname !== '/analytics') {
        navigate({ pathname: '/', search: location.search });
      }
      return;
    }
    if (path === '/settings' && isDesktop && view === 'board') {
      setScheduleOpen(false);
      setAnalyticsOpen(false);
      setSettingsOpen(true);
      if (location.pathname !== '/') {
        navigate({ pathname: '/', search: location.search });
      }
      return;
    }
    setScheduleOpen(false);
    setAnalyticsOpen(false);
    setSettingsOpen(false);
    navigate(path);
  };
  const chooseDesktopView = (next: DesktopViewPreference) => {
    setView(next);
    setScheduleOpen(false);
    setAnalyticsOpen(false);
    setSettingsOpen(false);
    if (location.pathname !== '/') {
      navigate({ pathname: '/', search: location.search });
    }
  };
  const openQuickEdit = (kind: QuickEditKind, cards: readonly Card[]) => {
    setPaletteOpen(false);
    setQuickAddOpen(false);
    setCheatsheetOpen(false);
    setScheduleOpen(false);
    setAnalyticsOpen(false);
    setSettingsOpen(false);
    setEditCards(cards);
    setQuickEdit(kind);
  };

  useSyncShortcutPopovers({
    quickAddOpen,
    cheatsheetOpen,
    scheduleOpen,
    analyticsOpen,
    settingsOpen,
    paletteOpen,
    quickEditOpen: quickEdit !== null,
    closeQuickAdd: () => setQuickAddOpen(false),
    closeCheatsheet: () => setCheatsheetOpen(false),
    closeSchedule,
    closeAnalytics,
    closeSettings: () => {
      if (settingsEscapeRef.current) {
        settingsEscapeRef.current();
        return;
      }
      closeSettings();
    },
    closePalette: () => setPaletteOpen(false),
    closeQuickEdit,
    drawerOpen,
    closeDrawer: () => {
      if (window.history.length > 1) {
        navigate(-1);
        return;
      }
      navigate({ pathname: '/', search: location.search });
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
        setScheduleOpen(false);
        setAnalyticsOpen(false);
        setSettingsOpen(false);
        return true;
      });
    },
    openQuickEdit,
    instantActionRef,
    navigateTo: openAppPath,
  });

  useEffect(() => {
    if (overlayWasOpen.current && !overlayOpen && !drawerOpen) {
      document.getElementById('main-content')?.focus({ preventScroll: true });
    }
    overlayWasOpen.current = overlayOpen;
  }, [drawerOpen, overlayOpen]);

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  useEffect(() => {
    if (view === 'board' && location.pathname === '/schedule') {
      setScheduleOpen(true);
    }
    if (view === 'board' && location.pathname === '/analytics') {
      setAnalyticsOpen(true);
    } else if (view !== 'board') {
      setAnalyticsOpen(false);
    }
    if (view === 'board' && location.pathname === '/settings') {
      setSettingsOpen(true);
    } else if (view !== 'board') {
      setSettingsOpen(false);
    }
  }, [location.pathname, view]);

  useEffect(() => {
    if (location.pathname.startsWith('/cards/')) {
      document.title = `Card Detail | ${APP_NAME}`;
      return;
    }
    if (location.pathname === '/analytics' || analyticsOpen) {
      document.title = `Analytics | ${APP_NAME}`;
      return;
    }
    const activeTab = TABS.find((tab) => tab.to === location.pathname) ?? TABS[0];
    document.title = `${activeTab?.title ?? 'Home'} | ${APP_NAME}`;
  }, [analyticsOpen, location.pathname]);

  const showFab =
    location.pathname === '/' || location.pathname === '/active' || location.pathname === '/done';

  return (
    <ShortcutChromeProvider openCheatsheet={openCheatsheet} openQuickEdit={openQuickEdit}>
      <div
        className={
          boardViewActive
            ? 'flex h-dvh flex-col overflow-clip bg-slate-50 text-slate-900'
            : 'flex min-h-dvh flex-col bg-slate-50 text-slate-900'
        }
      >
        <a
          href="#main-content"
          className="visually-hidden fixed top-[calc(0.5rem+var(--safe-area-top))] left-[calc(0.5rem+var(--safe-area-left))] z-50 rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white shadow"
        >
          Skip to main content
        </a>

        <header
          className={`z-20 border-b border-slate-200 bg-white pt-[var(--safe-area-top)] pr-[var(--safe-area-right)] pl-[var(--safe-area-left)] ${
            boardViewActive ? 'shrink-0' : 'sticky top-0'
          }`}
        >
          <div
            className={`mx-auto flex w-full items-center gap-3 px-4 py-3 ${
              boardViewActive ? 'max-w-none' : 'max-w-xl'
            }`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <Link
                to={{ pathname: '/', search: location.search }}
                onClick={() => {
                  setScheduleOpen(false);
                  setAnalyticsOpen(false);
                  setSettingsOpen(false);
                }}
                className="-my-1 flex min-h-11 min-w-0 items-center gap-2.5 rounded-xl py-1 pr-1 transition hover:opacity-80"
              >
                <img src="/icon.svg" alt="" width={28} height={28} className="h-7 w-7 rounded-lg" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-900">{APP_NAME}</p>
                  <p className="truncate text-xs text-slate-600">
                    {user.displayName} (@{user.handle})
                  </p>
                </div>
              </Link>
              <Select
                aria-label="View"
                value={view}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next === 'board' || next === 'list') {
                    chooseDesktopView(next);
                  }
                }}
                wrapperClassName="hidden w-44 shrink-0 lg:block"
              >
                <option value="board">Board</option>
                <option value="list">Mobile</option>
                <option value="list-soon" disabled>
                  List - coming soon
                </option>
                <option value="calendar-soon" disabled>
                  Calendar - coming soon
                </option>
              </Select>
            </div>

            {boardViewActive ? (
              <div id="desktop-search-slot" className="hidden min-w-0 flex-1 lg:block" />
            ) : (
              <div className="hidden flex-1 lg:block" />
            )}

            <div className="ml-auto flex shrink-0 items-center gap-2">
              {view === 'board' ? (
                <nav aria-label="Board" className="hidden items-center gap-1 lg:flex">
                  <button
                    type="button"
                    onClick={() => {
                      setSettingsOpen(false);
                      setAnalyticsOpen(false);
                      setScheduleOpen(true);
                    }}
                    className="inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-medium text-slate-800 hover:bg-slate-100"
                  >
                    Schedule
                  </button>
                  <button
                    type="button"
                    aria-expanded={analyticsOpen}
                    aria-haspopup="dialog"
                    onClick={() => openAppPath('/analytics')}
                    className="inline-flex min-h-11 items-center rounded-xl px-3 text-sm font-medium text-slate-800 hover:bg-slate-100"
                  >
                    Analytics
                  </button>
                  <button
                    type="button"
                    aria-label="Settings"
                    aria-expanded={settingsOpen}
                    aria-haspopup="dialog"
                    onClick={() => {
                      setScheduleOpen(false);
                      setAnalyticsOpen(false);
                      setSettingsOpen(true);
                    }}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl text-slate-800 hover:bg-slate-100"
                  >
                    <Settings className="h-5 w-5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="Shortcuts help"
                    aria-expanded={cheatsheetOpen}
                    aria-haspopup="dialog"
                    onClick={() => setCheatsheetOpen(true)}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl text-sm font-semibold text-slate-800 hover:bg-slate-100"
                  >
                    ?
                  </button>
                </nav>
              ) : (
                <button
                  type="button"
                  aria-label="Analytics"
                  onClick={() => openAppPath('/analytics')}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-xl text-slate-800 hover:bg-slate-100"
                >
                  <BarChart3 className="h-5 w-5" aria-hidden="true" />
                </button>
              )}
              {mode === 'emulator' ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900">
                  Emulator
                </span>
              ) : null}
            </div>
          </div>
        </header>

        <OfflineBanner />

        <main
          className={
            boardViewActive
              ? 'mx-auto flex min-h-0 w-full max-w-none flex-1 flex-col overflow-clip px-4 py-3'
              : 'mx-auto w-full max-w-xl flex-1 px-4 pt-6 pb-[calc(6rem+var(--safe-area-bottom))]'
          }
        >
          <Suspense fallback={<RouteLoadingFallback />}>
            <Routes location={routeLocation}>
              <Route
                path="/"
                element={
                  view === 'board' ? <KanbanBoardPage user={user} /> : <TodoPage user={user} />
                }
              />
              <Route path="/active" element={<ActivePage user={user} />} />
              <Route
                path="/schedule"
                element={view === 'board' ? <KanbanBoardPage user={user} /> : <SchedulePage />}
              />
              <Route
                path="/analytics"
                element={view === 'board' ? <KanbanBoardPage user={user} /> : <AnalyticsPage />}
              />
              <Route path="/done" element={<DonePage user={user} />} />
              <Route
                path="/settings"
                element={
                  view === 'board' ? <KanbanBoardPage user={user} /> : <SettingsPage user={user} />
                }
              />
              <Route path="/cards/:id" element={<CardDetailPage user={user} />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
          {drawerOpen ? (
            <Suspense fallback={null}>
              <Routes>
                <Route path="/cards/:id" element={<CardDetailDrawer user={user} />} />
              </Routes>
            </Suspense>
          ) : null}

          {boardViewActive ? null : (
            <p className="mt-8 border-t border-slate-200 pt-4 text-center text-xs text-slate-500">
              Signed in as {user.displayName} ({user.email})
            </p>
          )}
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

        {quickAddOpen ? (
          <Suspense fallback={null}>
            <QuickAddModal
              open={quickAddOpen}
              onClose={() => setQuickAddOpen(false)}
              currentUser={user}
              users={usersQuery.data ?? [user]}
            />
          </Suspense>
        ) : null}
        {cheatsheetOpen ? (
          <Suspense fallback={null}>
            <ShortcutsHelpModal open={cheatsheetOpen} onClose={() => setCheatsheetOpen(false)} />
          </Suspense>
        ) : null}
        {scheduleOpen ? (
          <Suspense fallback={null}>
            <ScheduleDialog open={scheduleOpen} onClose={closeSchedule} />
          </Suspense>
        ) : null}
        {analyticsOpen ? (
          <Suspense fallback={null}>
            <AnalyticsDialog open={analyticsOpen} onClose={closeAnalytics} />
          </Suspense>
        ) : null}
        {settingsOpen ? (
          <Suspense fallback={null}>
            <SettingsDialog
              open={settingsOpen}
              onClose={closeSettings}
              user={user}
              onEscapeRef={settingsEscapeRef}
            />
          </Suspense>
        ) : null}
        {paletteOpen ? (
          <Suspense fallback={null}>
            <CommandPalette
              open={paletteOpen}
              onClose={() => setPaletteOpen(false)}
              onNavigate={openAppPath}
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
                  boardFilters: cursor.boardFilterRef.current?.current ?? null,
                });
              }}
            />
          </Suspense>
        ) : null}
        {quickEdit !== null ? (
          <Suspense fallback={null}>
            <QuickActionPopover
              kind={quickEdit}
              cards={editCards}
              users={usersQuery.data ?? [user]}
              onClose={closeQuickEdit}
              onCards={setEditCards}
            />
          </Suspense>
        ) : null}

        {view === 'list' ? (
          <nav
            aria-label="Primary"
            className="fixed right-0 bottom-0 left-0 z-20 border-t border-slate-200 bg-white/95 pr-[var(--safe-area-right)] pb-[var(--safe-area-bottom)] pl-[var(--safe-area-left)] backdrop-blur"
          >
            <ul className="mx-auto grid w-full max-w-xl grid-cols-5">
              {TABS.map((tab) => {
                const Icon = tab.icon;
                const iconOnly = tab.to === '/settings';
                return (
                  <li key={tab.to} className="min-w-0">
                    <NavLink
                      to={tab.to}
                      end={tab.to === '/'}
                      aria-label={iconOnly ? tab.label : undefined}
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
                      {iconOnly ? null : <span className="max-w-full">{tab.label}</span>}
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
    boardFilters: { toggle: () => void; clear: () => void } | null;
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
    case 'toggle-filters':
      input.boardFilters?.toggle();
      return;
    case 'clear-filters':
      input.boardFilters?.clear();
      return;
    default: {
      const neverAction: never = action;
      return neverAction;
    }
  }
}

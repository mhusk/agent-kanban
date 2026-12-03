# Implementation Plan: Desktop URL-Backed Quick Filters

- **Date:** 2026-11-30
- **Status:** Draft
- **Scope:** Hide the always-visible `FilterBar` on the desktop Kanban Board (`>= 1024px`, Board mode), replace it with a compact `Filter` button and keyboard-first `BoardFilterPopover` (`f` to open/toggle, `x` to clear with Undo toast, `Shift+X` for card selection), support single-select People + multi-tag **AND** filtering with live counts backed by bookmarkable URL query parameters (`?person=...&tag=...`), and show removable inline chips + `Clear` only while filters are active. Search text (`/`), `Show Snoozed`, `Include archived`, and mobile/list `FilterBar` stay unchanged. No backend API, Firestore index, or cloud primitive changes required. Implementation waits for explicit go-ahead.

## Goal

1. Reclaim vertical space on the desktop Kanban Board by hiding the persistent `FilterBar` when no filters are active.
2. Make filtering keyboard-fast: `f` opens a compact filter popover with a type-to-filter box, live card counts, and stackable `Enter` selection; `x` clears active filters immediately with an Undo toast.
3. Persist active People and Tags filters in clean, human-readable URL query parameters (`?person=...&tag=...`) so users can bookmark any filtered view directly in their browser.

## Assumptions & Open Decisions

- **Confirmed — Shortcut remapping (`x` conflict):** `f` opens/toggles the desktop Board filter popover; `x` clears active Board filters (People + Tags); **Toggle selection** moves from `x` to `Shift+X` across desktop Board and List views (`ShortcutsHelpModal` and Command Palette updated to match).
- **Confirmed — Filter options:** Single-select **People** (`All people`, `Assigned to me`, or any household member) + Multi-select named **Tags** (AND semantics, case-insensitive via `normalizeTag`). No special `Unassigned` or `Untagged` buckets in this phase.
- **Confirmed — Filter scope & Desktop-only URL backing:** Only **People** (`person`) and **Tags** (`tag`) live in the filter popover and URL. Search text (`/`), `Show Snoozed`, and `Include archived` remain separate in-memory controls and are not cleared by `x`. Mobile/List views (`TodoPage.tsx`, `ActivePage.tsx`, `DonePage.tsx`) keep their existing in-memory `<FilterBar>` unchanged and ignore URL params; resizing a window back to desktop `>= 1024px` (Board mode) reads and applies the URL params automatically.
- **Confirmed — Popover keyboard flow (`f`):**
  - Opens with the type-to-filter input focused (`aria-label="Filter people and tags"`).
  - Typing narrows both People and Tags live; `ArrowDown` / `ArrowUp` moves option highlight.
  - Pressing `Enter` when a query is typed or an option is arrow-highlighted toggles that option, **clears the type-to-filter input**, and **keeps the popover open** so the user can immediately stack another filter.
  - Pressing `Enter` when the type-to-filter input is empty and no option is arrow-highlighted — or pressing `Esc` or clicking outside — closes the popover.
- **Confirmed — Live matching counts inside the popover:**
  - Tags list shows tags present on currently loaded board cards (plus any active URL tags) with **live matching card counts** (e.g., `#home 4`), computed against visible board cards (respecting `includeArchivedDone` and `showSnoozed`). For an unselected tag `t`, the count reflects how many visible board cards would match if `t` were added; for an already-selected tag, it shows the current filtered count. Person options similarly show matching counts under the current tag filters.
- **Confirmed — Hidden when empty, inline chips when active:** When no filters are active, no filter bar renders—only a compact `Filter` button in the Board header beside `Show Snoozed` and `Select`. When filters are active, a compact inline strip displays removable chips (`Assigned to me ×`, `#home ×`, etc.) and a `Clear` button (`x` hint).
- **Confirmed — To-Do auto-expand & 0-match empty state while filtered:**
  - When any filter (`person` or `tag`) is active, the `To-Do` column **auto-expands** (skips the Top-5 collapse so all matching To-Do cards are immediately visible).
  - When active filters match **0 cards** across visible columns, display a compact `"No cards match your filters"` banner with a `Clear` (`x`) button above the columns.
- **Confirmed — Creating cards while filtered:**
  - Inline column Quick-Add (`ColumnCardComposer`) and `More options` (`QuickAddModal`) inherit **all active filter tags** (`tags: [...selectedTags]`) **and** assign the **filtered person** when a specific household member is resolved (`assignedUserIds: [resolvedPersonId]`, ensuring `awareUserIds` still includes `user.id` and other household members so the creator retains card visibility and the new card appears immediately under the active filter).
- **Confirmed — Clear filters feedback (`x` or `Clear` button):**
  - Clearing active filters shows a brief `"Filters cleared"` toast via `ToastProvider` (`useToast`) with an **Undo** button that restores the previous `?person=...&tag=...` search params (protecting against accidental `x` presses from old selection muscle memory).
- **Confirmed — URL schema & bookmark resilience:**
  - `person`: omitted when `'all'`; `'me'` when selecting `"Assigned to me"`; canonical lowercase household member handle (e.g., `?person=sam`) for another household member. The parser also accepts a raw `userId` or `@handle` gracefully. Never strip or overwrite an unresolved `person` param while `usersQuery` is still loading on a cold-loaded bookmark; if a bookmarked handle does not match any household member after `users` loads, keep it visible as a removable chip (matching 0 cards) rather than silently showing unfiltered cards.
  - `tag`: omitted when empty; sorted, deduplicated comma-separated lowercase tag names when serialized (e.g., `?tag=errands,home`). The parser accepts both comma-separated (`?tag=errands,home`) and repeated (`?tag=errands&tag=home`) params. Active URL tags not present on currently loaded board cards still appear in the popover's Tags list so they can be unchecked.
  - URL updates use `setSearchParams(next, { replace: true })` so toggling filters does not pollute browser Back history while keeping the address bar immediately bookmarkable.
- **Scope & navigation preservation:**
  - Opening a card in the slide-over drawer (`/cards/:id` via `backgroundLocation`) or opening `ScheduleDialog` / `SettingsDialog` on desktop Board preserves `?person=...&tag=...` behind the overlay and upon closing.
- **Existing test updates:** `apps/web/src/__tests__/shortcuts.test.ts`, `e2e/m8-shortcuts.spec.ts`, and `e2e/m9-kanban-dnd-keys.spec.ts` currently press `x` for card selection and must be updated to `Shift+X` in Phases 2 and 4.
- **Public-safe fixtures:** Use only fictional names (`Alex Rivera`, `Sam Rivera`), handles (`alex`, `sam`), and generic tags (`#errands`, `#home`, `#groceries`) in docs and tests.

---

## Phases & Validation Gates

### Phase 1: URL filter state, live counts & Quick-Add defaults (`apps/web/src/lib/boardFilters.ts`)

**Changes:**

- [ ] Create `apps/web/src/lib/boardFilters.ts` with pure helpers:
  - `parseBoardFiltersFromSearch(searchParams)`: parses `person` (`'all' | 'me' | string`) and `tag` (`string[]`, supporting both comma-separated `?tag=errands,home` and repeated `?tag=errands&tag=home`, normalized via `normalizeTag`, deduplicated, and sorted).
  - `serializeBoardFiltersToSearchParams(currentParams, filters, users)`: updates `person` (`'me'` for `"Assigned to me"`, canonical lowercase handle for another household member, or omitted for `'all'`) and `tag` (sorted comma-separated list or omitted when empty) while preserving unrelated query parameters.
  - `resolvePersonFilterUser(personFilter, users, currentUserId)`: maps `'me'` or matching `handle`/`@handle`/`userId` to a resolved member, distinguishes unresolved cold-load (`users` empty) from an unknown handle after `users` loads, and supports zero-match safe filtering.
  - `cardMatchesBoardFilters(card, filters, users, currentUserId)`: enforces single-select person match and multi-tag **AND** matching (card must contain every selected tag, case-insensitive).
  - `filterBoardOptions(query, users, availableTags, selectedTags, currentUserId)`: combines `availableTags` with any active `selectedTags` absent from current cards and filters People and Tags by the popover search query.
  - `computeBoardFilterCounts(visibleCards, filters, users, currentUserId, availableTags)`: computes live matching card counts for each Person option (under active tags) and each Tag option (for an unselected tag, the count if added to current filters; for an already-selected tag, the current filtered count).
  - `resolveQuickAddFilterDefaults(filters, users, currentUserId)`: returns `{ assignedUserIds, awareUserIds, tags }` for inline Quick-Add / `More options` (assigning the filtered household member when resolved while keeping `currentUserId` in `awareUserIds` so visibility isolation is preserved).
- [ ] Add unit tests in `apps/web/src/__tests__/boardFilters.test.ts` covering comma and repeated `?tag=` params, normalization/deduplication, `person=me` vs `?person=<handle>` vs `@handle` / `userId` resolution, unknown handle cold-load and zero-match behavior, preserving unrelated query params, multi-tag AND matching, live counts (`computeBoardFilterCounts`), and Quick-Add defaults (`resolveQuickAddFilterDefaults`).

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: Exit code `0` with all shared/web unit tests and TypeScript checks passing.
- If it fails: Inspect `parseBoardFiltersFromSearch`, `serializeBoardFiltersToSearchParams`, or `computeBoardFilterCounts` edge cases (empty `?tag=`, duplicate tags, mixed case, `?person=me` vs handle, or preserving non-filter query params).

---

### Phase 2: Shortcut remapping (`f`, `x`, `Shift+X`) & Board filter controller wiring

**Changes:**

- [ ] Update `apps/web/src/lib/shortcuts.ts`:
  - Add `'toggle-filters'` (`f`) and `'clear-filters'` (`x`) to `GlobalShortcutAction`.
  - Move `'toggle-selection'` from `x` to `Shift+X` (`intent.shiftKey && intent.key.toLowerCase() === 'x'`).
  - Update `SHORTCUT_DEFINITIONS` (which drives `ShortcutsHelpModal`) for `f` (`Filter board`), `x` (`Clear filters`), and `Shift+X` (`Toggle selection`).
- [ ] Update `apps/web/src/hooks/useListKeyboardNav.tsx`:
  - Add `boardFilterRef` and `useRegisterBoardFilters` (mirroring `kanbanRef`) to expose `{ open, toggle, clear }` from `KanbanBoardPage.tsx`.
  - Include `boardFilterRef.current?.current.open` in `Escape` close priority (`nextEscapeStep`).
- [ ] Update `apps/web/src/hooks/useGlobalShortcuts.ts`:
  - Dispatch `'toggle-filters'` and `'clear-filters'` against `boardFilterRef` (safe no-op outside desktop Board or when no filters are active).
- [ ] Update `apps/web/src/components/CommandPalette.tsx` and `apps/web/src/components/AppShell.tsx`:
  - Add `Filter board` (`f`) and `Clear filters` (`x`) board palette actions.
- [ ] Update `apps/web/src/__tests__/shortcuts.test.ts` to cover `f` (`toggle-filters`), `x` (`clear-filters`), and `Shift+X` (`toggle-selection`).

**Validation Gate 2:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: Exit code `0` with updated shortcut unit tests passing.
- If it fails: Check `plainListOrGlobal` `intent.shiftKey` branching in `apps/web/src/lib/shortcuts.ts` (`Shift+X` must run before the generic `if (intent.shiftKey) return { type: 'ignore' }` guard).

---

### Phase 3: `BoardFilterPopover`, `QuickAddModal` defaults & Desktop Board integration

**Changes:**

- [ ] Create `apps/web/src/components/BoardFilterPopover.tsx`:
  - Native `<dialog>` popover matching `ShortcutsHelpModal` / `QuickActionPopover` Chrome `requestAnimationFrame` close pattern.
  - Auto-focused type-to-filter input (`aria-label="Filter people and tags"`), `ArrowDown` / `ArrowUp` option navigation, and `Esc` / backdrop click to close.
  - Pressing `Enter` when a query is typed or an option is arrow-highlighted toggles that option, **clears the type-to-filter input**, and **keeps the popover open** for stacking another filter; pressing `Enter` when the input is empty and no option is arrow-highlighted closes the popover.
  - **People** section (`All people`, `Assigned to me`, and household members) and multi-select **Tags** section (combining `availableTags` + any active URL tags not on currently loaded cards), each displaying **live matching card counts** and a `"Matches cards with all selected tags"` note.
  - `Clear all` action button and footer shortcut/bookmark hint (`f` to open, `x` to clear, bookmark URL to save).
- [ ] Update `apps/web/src/components/QuickAddModal.tsx`:
  - Add optional `initialAssignedUserIds?: readonly string[]` prop (defaulting to `[currentUser.id]`, keeping `currentUser.id` in `awareUserIds` when assigned to another household member) so `More options` from `ColumnCardComposer` preserves both filtered tags and filtered person.
- [ ] Update `apps/web/src/pages/KanbanBoardPage.tsx`:
  - Replace `selectedTag` and `personFilter` `useState` with URL-backed `useSearchParams()` (`{ replace: true }`).
  - Remove `<FilterBar>` from the desktop Board while keeping the portaled `CardSearchField`.
  - Add a compact `Filter` button (`ListFilter` icon + active filter count badge) in the Board header beside `Show Snoozed` and `Select`.
  - Render a compact inline strip of removable chips (`Assigned to me ×`, `#home ×`, etc.) and a `Clear` button (`x` hint) only when `hasActiveFilters` is true.
  - Auto-expand `To-Do` (render all matching `filtered.todo` cards, skipping Top-5 collapse) whenever `hasActiveFilters` is true.
  - Render a compact `"No cards match your filters"` banner with a `Clear` (`x`) button when `hasActiveFilters && visibleCards.length === 0`.
  - Pass `resolveQuickAddFilterDefaults(...)` into `createMutation` and `More options` (`QuickAddModal`), update `cardSelectionContextKey` to include `selectedTags`, and register `useRegisterBoardFilters`.
  - In `clearFilters()` (invoked by `x`, header `Clear`, popover `Clear all`, or empty-state `Clear`), snapshot the previous `person`/`tag` params and call `showToast({ message: 'Filters cleared', undo: () => restorePreviousFilters() })`.
- [ ] Verify `apps/web/src/components/AppShell.tsx` drawer (`backgroundLocation`) and `ScheduleDialog` / `SettingsDialog` preserve active `?person=...&tag=...` query params on `/` when opened and closed.

**Validation Gate 3:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck && pnpm --filter @agent-kanban/web build`
- Expected result: Exit code `0`; unit tests, TypeScript check, and Vite production bundle succeed.
- If it fails: Check `useSearchParams` mocks in unit tests, `QuickAddModal` prop defaults, or `<dialog>` focus/`Escape` coordination with `useSyncShortcutPopovers`.

---

### Phase 4: E2E tests & Human-Guided Live Walkthrough

**Changes:**

- [ ] Update `e2e/m8-shortcuts.spec.ts` and `e2e/m9-kanban-dnd-keys.spec.ts` from `page.keyboard.press('x')` to `page.keyboard.press('Shift+X')` for card selection.
- [ ] Add `e2e/desktop-url-filters.spec.ts` covering:
  - Hidden-by-default Board filters (no inline `FilterBar` on desktop Board; compact `Filter` header button visible).
  - Pressing `f` opens `BoardFilterPopover`, typing narrows People & Tags with live card counts, `Enter` toggles and clears the input while keeping the popover open for stacking multiple tags, `Enter` on empty input (or `Esc`) closes, and URL query params update (`?person=me` / `?person=sam`, `?tag=errands,home`) with AND filtering.
  - `To-Do` auto-expands beyond 5 matching cards while filtered, and `"No cards match your filters"` + `Clear` appears when 0 cards match.
  - Inline Quick-Add while `?person=sam&tag=errands,home` is active creates a card assigned to Sam with both tags that appears immediately in the filtered column.
  - Reloading and cold-loading a bookmarked URL restores the filtered board without dropping unresolved params before `users` load.
  - Pressing `x` (or clicking `Clear`) clears People and Tags filters, removes `?person`/`?tag` from the URL, leaves search text (`/`), `Show Snoozed`, and `Include archived` untouched, and shows `"Filters cleared"` toast with working `Undo`.
  - Opening/closing the Card Detail drawer and `ScheduleDialog` / `SettingsDialog` preserves active URL filters.
  - `Shift+X` toggles card selection; mobile viewport (`< 1024px`) continues to render `<FilterBar>` unchanged and resizing back to `>= 1024px` re-applies the URL filters.
- [ ] Complete the `[HUMAN]` Live Walkthrough against the running app across three discrete areas:
  1. **Clean Board & `f` popover:** Confirm no inline filter bar appears when unfiltered, press `f`, type + `Enter` to stack a person and multiple tags (checking live counts and input reset), verify To-Do auto-expands and 0-match shows the empty-state banner, and test inline Quick-Add inheriting active filters.
  2. **URL bookmarks & `x` clear + Undo:** Copy/bookmark a filtered URL, open it in a fresh tab/reload to verify state restores cleanly, then press `x` to clear filters without disturbing search text or `Show Snoozed`, and verify toast `Undo` restores them.
  3. **Shortcut ergonomics & mobile parity:** Verify `Shift+X` toggles card selection, `Esc` closes the filter popover cleanly, opening a card drawer keeps the filtered URL intact, and mobile view (`< 1024px`) keeps the existing `FilterBar`.

**Validation Gate 4:**

- Command / check: `pnpm ci:verify` + live walkthrough checkoff
- Expected result: `pnpm ci:verify` exits `0` and all 3 live walkthrough areas pass.
- If it fails: Inspect Playwright failures for stale `press('x')` selectors, `FilterBar` assumptions on desktop Board, or URL query stripping during drawer/dialog navigation.

---

### Phase 5: Documentation

**Changes:**

- [ ] Update `docs/PRD.md` and `README.md` with desktop Board URL filters (`?person=...&tag=...`), `f` filter popover, `x` clear filters (with Undo toast), `Shift+X` toggle selection, and Quick-Add filter inheritance.
- [ ] Check off completed items in `docs/features/desktop-url-filters.md` and set **Status** to `Complete`.
- [ ] Move the feature entry in `docs/IMPLEMENTATION_PLAN.md` from `## Upcoming` to `## Completed`.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm format:check && pnpm typecheck && pnpm hygiene:check && pnpm test`
- Expected result: Exit code `0` with clean lint, formatting, typecheck, hygiene, and all unit test suites passing.

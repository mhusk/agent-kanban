# Implementation Plan: Animated Board Drag-and-Drop & Persisted Card Reordering

Current To-Do order is pinned, then priority score, and a saved drag position is ignored in that column. See [todo-column-priority-sort.md](todo-column-priority-sort.md).

- **Date:** 2026-11-29
- **Status:** Complete
- **Scope:** Shared card schema & ordering helpers (`packages/shared`), Card API & MCP persistence (`apps/api`), and Desktop Kanban Board drag-and-drop & keyboard reordering (`apps/web`). Mobile/List drag-and-drop is deferred to a follow-up (though mobile lists automatically reflect the persisted order from the API). No new Firestore composite indexes or cloud primitives required. Building waits until asked.

## Goal

Make moving cards on the Desktop Kanban Board feel tactile and immediate: picking up a card lifts a floating hover preview that follows the cursor across lists, sibling cards smoothly part out of the way in real time to open a visible drop slot (both when reordering up/down within a list and when moving between lists), drops land optimistically with a smooth settle animation, and manual card order persists across reloads and devices in `To-Do`, `Doing`, and `Blocked`.

## Assumptions & Open Decisions

- **Confirmed:** Persist manual `sortOrder` (`number | null`) in `To-Do`, `Doing`, and `Blocked`. `Done` remains newest-first (`updatedAt DESC`) and `Snoozed` stays wake-order (`deferUntil ASC`, `updatedAt DESC` tiebreak).
- **Confirmed:** In `To-Do`, `pinned` cards stay in the top pinned group and `unpinned` cards below; manual `sortOrder` sticks within each group across reloads, and nightly AI `bulk_update_priorities` updates `priorityScore` / `priorityReason` without clearing or scrambling manually ordered cards. Dragging in `To-Do` reorders within the card's own group (`pinned` vs `unpinned`) rather than silently toggling `pinned`.
- **Confirmed:** Phase 1 scope is Desktop Kanban Board (`>= 1024px`) mouse/trackpad drag plus `Shift+↑` / `Shift+↓` keyboard reordering; mobile touch drag-and-drop is deferred.
- **Confirmed:** Adopt `@dnd-kit/core`, `@dnd-kit/sortable`, and `@dnd-kit/utilities` in `apps/web` for GPU-composited card-shifting transforms, lifted `DragOverlay`, multi-container collision detection, edge auto-scroll, and accessible screen-reader announcements.
- **Schema & backwards compatibility:** Existing cards default to `sortOrder: null` via `CardSchema` Zod default (zero-downtime backwards compatibility, no Firestore data migration).
- **Fractional midpoint indexing:** `1000` step spacing with midpoint `(prev + next) / 2` updates only the moved card(s) when surrounding neighbors already have spaced `sortOrder` values. When neighbors are `null` or the gap drops to `<= 1e-6`, the helper lazily re-spaces the group with `1000, 2000, ...` in a single atomic `PATCH /api/cards/bulk` call.
- **Canonical column comparators:**
  - `To-Do`: `pinned DESC` -> `sortOrder ASC` (non-null before `null`) -> `priorityScore DESC` (nulls last) -> `due ASC` (nulls last) -> `createdAt ASC` -> `id ASC`.
  - `Doing` / `Blocked`: `sortOrder === null` cards first (newest `updatedAt DESC`) so newly added or non-positionally moved cards appear at the top, followed by `sortOrder ASC` (non-null) -> `updatedAt DESC` -> `createdAt DESC` -> `id ASC`. Positional drops lazily seed any preceding `null` siblings so the dropped card lands at the exact hovered slot.
  - `Done`: `updatedAt DESC` -> `createdAt DESC` -> `id ASC`.
  - `Snoozed`: `deferUntil ASC` (nulls last) -> `updatedAt DESC` -> `id ASC`.
- **Lifecycle resets & column rules:**
  - Completing (`POST /api/cards/:id/complete`, `POST /api/cards/bulk/complete`) or archiving a card clears `sortOrder: null` (matching `pinned` auto-clear, so recurring resets start cleanly in AI score order). Changing status without an explicit `sortOrder` also clears `sortOrder: null`.
  - Dropping onto `Done` continues to run recurring-safe `bulkCompleteCards` with the Undo toast; dropping onto `Snoozed` continues to open Snooze presets; dragging out of `Snoozed` wakes the card (`deferUntil: null`) and persists its dropped `status` + `sortOrder`.
- **Multi-select & Top 5 behavior:**
  - Multi-select drags (`dragCardIds`) move the selected set together as a contiguous block at the target slot with a stacked preview badge (`Moving N cards`).
  - In `To-Do`, cards drag freely among currently rendered unpinned cards (expanding `Show N more` allows reordering across the entire `To-Do` list).
- **Accessibility & motion:** Animate only compositor-friendly `transform`/`opacity`; opt into spatial transforms, slight overlay tilt/scale, and drop animation via `@media (prefers-reduced-motion: no-preference)` (keeping drop borders, dashed placeholders, and focus rings under `prefers-reduced-motion: reduce`); toggle a root `kanban-dragging` class for `cursor: grabbing` and `-webkit-user-select: none; user-select: none` (Safari support); keep `scroll-behavior: auto` on drag-scrollable containers so auto-scroll never fights smooth scrolling; support `Escape` cancel; announce drag and keyboard reorder results via a polite live region.

---

## Phases & Validation Gates

### Phase 1: Shared `sortOrder` schema & ordering helpers (`packages/shared`)

**Changes:**

- [x] Add `sortOrder: z.number().finite().nullable().default(null)` to `CardSchema`, and optional `sortOrder` (`z.number().finite().nullable().optional()`) to `CreateCardInputSchema`, `UpdateCardInputSchema`, and `BulkCardUpdateItemSchema` in `packages/shared/src/schemas/card.ts`.
- [x] Add `packages/shared/src/utils/cardOrder.ts` and export it from `packages/shared/src/index.ts`:
  - `compareTodoCards`: `pinned DESC` -> `sortOrder ASC` (non-null first) -> `priorityScore DESC` (nulls last) -> `due ASC` (nulls last) -> `createdAt ASC` -> `id ASC`.
  - `compareOrderedColumnCards`: `sortOrder === null` first (`updatedAt DESC`) -> `sortOrder ASC` -> `updatedAt DESC` -> `createdAt DESC` -> `id ASC`.
  - `compareSnoozedCards`: `deferUntil ASC` (nulls last) -> `updatedAt DESC` -> `id ASC`.
  - `computeReorderUpdates`: calculates midpoint `sortOrder` updates for single or multi-card contiguous block insertion, lazily re-spacing the column/group with `1000` steps when adjacent neighbors are `null` or gap `<= 1e-6`, and enforcing `pinned` / `unpinned` boundaries in `To-Do`.
- [x] Add unit tests in `packages/shared/src/__tests__/cardOrder.test.ts` and update `packages/shared/src/__tests__/schemas.test.ts` to cover schema defaults, midpoint insertion, lazy re-spacing, multi-card block moves, and `To-Do` pinned/unpinned isolation.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/shared typecheck`
- Expected result: exit code 0, all shared schema and card-order unit tests pass.
- If it fails: inspect `computeReorderUpdates` boundary indices (`0`, end of list, `null` neighbor seeding, and `<= 1e-6` re-spacing) before wiring the API.

---

### Phase 2: API & MCP persistence for `sortOrder` (`apps/api`)

**Changes:**

- [x] Wire `sortOrder` into `apps/api/src/handlers/cards.ts`:
  - Persist optional `sortOrder` on `createCardHandler` and `updateCardHandler`, and track `sortOrder` in `TRACKED_CARD_DIFF_FIELDS`.
  - Clear `sortOrder: null` when `status` changes without an explicit `sortOrder`, on `changeCardStatusHandler`, on `completeCardHandler` (including recurring resets), and on `archiveCardHandler`.
  - Replace local `compareTodoCards` in `cards.ts` with shared `compareTodoCards`, `compareOrderedColumnCards`, and `compareSnoozedCards` in `listCardsHandler`.
- [x] Wire `sortOrder` into `apps/api/src/handlers/priorities.ts`:
  - Apply optional `sortOrder` in `bulkUpdateCardsHandler` (clearing `sortOrder: null` when `status` changes without explicit `sortOrder`, or when archived), and include `sortOrder` in `BULK_TRACKED_DIFF_FIELDS`.
  - Clear `sortOrder: null` in `planBulkCompletion` (both non-recurring completion and recurring reset).
  - Verify `bulkUpdatePrioritiesHandler` never modifies `sortOrder`.
- [x] Expose optional `sortOrder` on `update_card` and `bulk_update_cards` schemas in `apps/api/src/mcp/server.ts`.
- [x] Add unit tests in `apps/api/src/__tests__/cards.unit.test.ts` and emulator tests in `apps/api/tests/prioritization.test.ts` / `apps/api/tests/bulk-safety.test.ts` covering `sortOrder` persistence, AI priority rescore preservation, status/complete/archive resets, and visibility isolation (`404` on unauthorized card IDs).

**Validation Gate 2:**

- Command / check: `pnpm --filter @agent-kanban/api test && pnpm --filter @agent-kanban/api typecheck`
- Expected result: exit code 0; unit and Firestore emulator integration suites pass.
- If it fails: check whether `CardSchema.parse` defaults or `TRACKED_CARD_DIFF_FIELDS` diff snapshots omit `sortOrder` on legacy test fixtures, or if the Firestore emulator isn't running for `tests/*.test.ts`.

---

### Phase 3: Board DnD engine with `@dnd-kit`, live card-parting & lifted hover preview (`apps/web`)

**Changes:**

- [x] Install `@dnd-kit/core`, `@dnd-kit/sortable`, and `@dnd-kit/utilities` in `apps/web/package.json`.
- [x] Add pure projection and optimistic cache update helpers in `apps/web/src/lib/kanbanBoard.ts` (and unit tests in `apps/web/src/__tests__/kanbanBoard.test.ts`):
  - Live drag-over column and `To-Do` group (`pinned` vs `unpinned`) projection so sibling cards shift apart smoothly during hover without mutating server state until drop.
  - Cross-column insertion index calculation, multi-select contiguous block resolution (`dragCardIds`), and optimistic `['cards', 'board', ...]` React Query cache updater.
- [x] Refactor `apps/web/src/components/KanbanBoardDnd.tsx`:
  - Configure `@dnd-kit` `DndContext` with `PointerSensor` (6px activation distance, `isKanbanDragBlockedTarget` guard, and post-drag click suppression), multi-container collision detection (`pointerWithin` with `closestCorners` fallback), and edge auto-scroll.
  - Render `<DragOverlay>` as a lifted floating hover card matching the source card's measured width, with elevated shadow, subtle tilt/scale (gated by reduced-motion preference), stacked multi-select badge (`Moving N cards`), and smooth settle `dropAnimation`.
  - Support `Escape` cancel to snap back cleanly without firing `onDrop`.
- [x] Update `apps/web/src/components/KanbanColumn.tsx` and `apps/web/src/pages/KanbanBoardPage.tsx`:
  - Wrap columns (`Doing`, `Blocked`, `Done`, `Snoozed`) and `To-Do` (`pinned` / `unpinned`) groups in `SortableContext` (`verticalListSortingStrategy`) with `SortableCardRow` (`useSortable` GPU-composited `CSS.Transform.toString` and dashed drop-slot placeholder while dragging).
  - Use shared `compareTodoCards`, `compareOrderedColumnCards`, and `compareSnoozedCards` for board column sorting.
  - Perform optimistic React Query updates on drop via `computeReorderUpdates` + `bulkUpdateCards` (or `bulkCompleteCards` for `Done`, quick-edit snooze modal for `Snoozed`, and `deferUntil: null` wake for cards dragged out of `Snoozed`), rolling back and showing an error toast on failure.
- [x] Update `apps/web/src/index.css`:
  - Add root `.kanban-dragging` class setting `cursor: grabbing` and `-webkit-user-select: none; user-select: none` for Safari text-selection suppression.
  - Gate spatial overlay tilt/scale and drop transitions inside `@media (prefers-reduced-motion: no-preference)`, keeping drop borders, dashed placeholders, and focus rings visible when `prefers-reduced-motion: reduce` is set.
  - Ensure drag-scrollable column containers do not use `scroll-behavior: smooth`.

**Validation Gate 3:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck && pnpm --filter @agent-kanban/web build`
- Expected result: exit code 0; unit tests, TypeScript check, and Vite production bundle succeed.
- Browser check: start local dev/emulator app, pick up a card in `To-Do`, `Doing`, and `Blocked`, drag up/down and across columns, and confirm sibling cards part smoothly, the lifted card hovers across lists, and order survives page reload.
- If it fails: check `isKanbanDragBlockedTarget` / `PointerSensor` activation filtering if clicks or checkboxes stop working, or verify `SortableContext` `items` match rendered card IDs inside each group (`pinned` vs `unpinned`).

---

### Phase 4: Keyboard vertical reordering (`Shift+↑` / `Shift+↓`) & live announcements (`apps/web`)

**Changes:**

- [x] Add `'move-up'` (`Shift+ArrowUp`) and `'move-down'` (`Shift+ArrowDown`) to `ListShortcutAction`, `isBoardColumnAction`, `plainListOrGlobal`, and `SHORTCUT_DEFINITIONS` in `apps/web/src/lib/shortcuts.ts`.
- [x] Extend `KanbanNavigation` in `apps/web/src/lib/kanbanBoard.ts` with `reorderCard: (direction: 'up' | 'down') => void` and wire `'move-up'` / `'move-down'` dispatch in `apps/web/src/hooks/useListKeyboardNav.tsx`.
- [x] Implement optimistic `reorderCard` in `apps/web/src/pages/KanbanBoardPage.tsx`:
  - Compute target index within the active column/group (`To-Do` `pinned`, `To-Do` `unpinned`, `Doing`, or `Blocked`; no-op in `Done`/`Snoozed` or at group boundaries).
  - Persist via `computeReorderUpdates` + `bulkUpdateCards`, keep cursor focus on the moved card, scroll it into view (`block: 'nearest'`), and announce the new position via an `aria-live="polite"` region.
- [x] Add unit tests in `apps/web/src/__tests__/shortcuts.test.ts` and `apps/web/src/__tests__/kanbanBoard.test.ts`.

**Validation Gate 4:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If it fails: check `plainListOrGlobal` in `shortcuts.ts`—`Shift+ArrowUp` / `Shift+ArrowDown` must be matched before the generic `if (intent.shiftKey) return { type: 'ignore' }` guard.

---

### Phase 5 (`[HUMAN]`): Live Desktop Walkthrough

**Changes:**

Walk through each discrete QA area live in desktop Chrome and Safari against the deployed/local app (one area at a time—if anything fails, fix with a regression test, verify CI, and re-confirm):

- [x] **Area 1 — Within-column reorder & persistence:** Drag a card up and down in `To-Do` (within unpinned and within pinned), `Doing`, and `Blocked`; confirm sibling cards shift out of the way in real time and the order survives a hard reload.
- [x] **Area 2 — Cross-column hover, drop & special columns:** Drag a card between `To-Do`, `Doing`, and `Blocked` and observe the floating hover preview and target slot opening; drop onto `Done` (confirm completion + Undo toast, plus recurring reset) and `Snoozed` (confirm Snooze preset popover), and drag a card out of `Snoozed`.
- [x] **Area 3 — Multi-select drag:** Select multiple cards (`x` or checkboxes) and drag them together to another position or column; confirm the stacked `Moving N cards` preview and contiguous drop order.
- [x] **Area 4 — Keyboard reorder, Cancel & Reduced Motion:** Focus a card (`j`/`k`), press `Shift+↑` / `Shift+↓` to reorder within the list, press `Escape` mid-drag to cancel back to origin, and verify behavior with `prefers-reduced-motion: reduce` enabled.
- [x] **Area 5 — AI rescore preservation:** Run an AI priority update (`bulk_update_priorities`) while manually ordered `To-Do` cards exist; confirm scores update without scrambling manual positions.

---

### Final Phase: Documentation & Onboarding Update

**Changes:**

- [x] Update `docs/PRD.md` (replace `"no fake within-column reordering"` with persisted `sortOrder`, animated board drag-and-drop, `To-Do` pinned/unpinned manual order across AI rescores, and `Shift+↑`/`Shift+↓` shortcuts).
- [x] Mark all completed checkboxes in this file and set **Status** to `Complete`.
- [x] Move the row for `card-drag-reordering.md` from `Upcoming` to `Completed` in `docs/IMPLEMENTATION_PLAN.md` with a one-sentence summary.
- [x] Leave `README.md` unchanged unless a setup step or dependency note changed during execution.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm -r test`
- Expected result: exit code 0 across lint, typecheck, public-hygiene scan, and all package test suites with no stale docs or broken links.

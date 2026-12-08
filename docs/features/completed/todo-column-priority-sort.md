# Implementation Plan: To-Do column always sorted by priority

- **Date:** 2026-12-05
- **Status:** Complete
- **Decided 2026-12-07 (Michael):** Saved drag positions are ignored. To-Do order is pins first, then priority. Hand placement does not matter.
- **Scope:** Shared To-Do comparator (`packages/shared`), the desktop board gestures that write `sortOrder` (`apps/web`), and the docs that still describe manual To-Do order. Phone To-Do and `GET /api/cards?status=todo` follow the same comparator and need no new route. Doing and Blocked keep manual order. No schema change, Firestore migration, or new index.

## Goal

The To-Do column always opens in priority order. A saved drag position does not bury a higher `priorityScore`. Pinned cards stay in their own group at the top. Doing and Blocked still keep the order you drag them into.

## Assumptions & Open Decisions

- **Confirmed:** To-Do order is `pinned` first, then `priorityScore` descending (unscored last), then `due` ascending (no date last), then `createdAt` ascending, then `id` ascending. `sortOrder` is not part of that comparison.
- **Confirmed:** The same `compareTodoCards` orders the desktop To-Do column, the phone To-Do list (`sort=priority`), `GET /api/cards?status=todo`, and the To-Do section of the workspace snapshot. Doing and Blocked stay on `compareOrderedColumnCards`.
- **Confirmed:** A drag up or down inside To-Do, and `Shift+↑` / `Shift+↓` while a To-Do card is focused, do nothing and write nothing. Dragging a card into Doing, Blocked, Done, or Snoozed still works. Doing and Blocked still save a position and still respond to `Shift+↑` / `Shift+↓`.
- **Confirmed:** The top five unpinned To-Do cards stay the collapsed default. They are the first five of this priority order. There is no sort control on the column.
- Stored `sortOrder` values already on To-Do cards stay in Firestore and are ignored while the card is in To-Do. There is no backfill.
- A drop or keyboard move into To-Do from another column sets `status` to `todo` and `sortOrder` to `null`, and clears `deferUntil` when the card was snoozed. The card then appears at its priority rank. The server already clears `sortOrder` on a status change that omits a new position; the board must stop sending a midpoint when the destination is To-Do.
- `sortOrder` stays on the schema. Create, update, and bulk update still accept it. A value stored on a To-Do card is ignored until the card is in Doing or Blocked and that column's comparator runs. `bulk_update_priorities` still does not modify `sortOrder`. A higher score moves the card as soon as the list re-sorts.
- Dragging inside To-Do does not part sibling cards. A drag from another column onto To-Do does not open a slot in that column. The lifted card is the preview, and the drop lands in priority order.
- The completed drag-and-drop plan stays as history. This plan replaces only its To-Do sort and within-To-Do reorder rules.

## Phases & Validation Gates

### Phase 1: To-Do comparator ignores manual position

**Changes:**

- [x] In `packages/shared/src/utils/cardOrder.ts`, change `compareTodoCards` so it no longer calls `compareSortOrderNonNullFirst`. Order is pinned, then `priorityScore` descending with nulls last, then `due` ascending with nulls last, then `createdAt` ascending, then `id` ascending. Update the function comment to match.
- [x] Leave `compareOrderedColumnCards`, `compareSnoozedCards`, and `computeReorderUpdates` in place. Doing and Blocked still use them.
- [x] In `packages/shared/src/__tests__/cardOrder.test.ts`, replace the `compareTodoCards` case that expects `pinned-manual` and `unpinned-first` ahead of a higher score. A card with `sortOrder: 1000` and `priorityScore: 1` sorts after a card with `sortOrder: null` and `priorityScore: 99`. Pinned still precedes unpinned. Equal scores still break on sooner `due`, then earlier `createdAt`, then `id`.
- [x] Adjust the To-Do cases in that file that re-sort with `compareTodoCards` after `computeReorderUpdates`. Assert the priority order. Keep asserting the numeric `sortOrder` values `computeReorderUpdates` returns for Doing and Blocked.
- [x] In `apps/api/src/__tests__/cards.unit.test.ts`, change `puts manual sortOrder ahead of priority in To-Do` so the score `99` card precedes the `sortOrder: 1000` card. Keep the Doing assertion that a null `sortOrder` stays ahead of a placed card.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/shared typecheck && pnpm --filter @agent-kanban/api exec vitest run src/__tests__/cards.unit.test.ts`
- Expected result: exit code 0. The shared order tests and the API unit test agree that a manual position does not outrank a higher To-Do score.
- If it fails: a test is still sorting the fixture with the old `sortOrder`-first expectation, or `compareTodoCards` still calls `compareSortOrderNonNullFirst`. The Doing assertion in the same API test should still show `fresh` before `placed`.

### Phase 2: Board stops reordering inside To-Do

**Changes:**

- [x] In `apps/web/src/lib/kanbanBoard.ts`, `projectKanbanDrag` leaves both To-Do groups unchanged when the moving cards start in `todo-pinned` or `todo-unpinned` and the hover target resolves to either To-Do group. A drag that starts outside To-Do and hovers To-Do removes those ids from the source column and does not insert them into `todo-pinned` or `todo-unpinned`.
- [x] In `buildPositionalDropUpdates`, when `target` is `todo`, skip `computeReorderUpdates`. Return one item per moving card that is entering To-Do or waking from snooze: `status: 'todo'`, `sortOrder: null`, and `deferUntil: null` when the card is deferred. Return an empty list when every moving card is already an active To-Do card.
- [x] In `apps/web/src/pages/KanbanBoardPage.tsx`, `reorderCard` returns immediately for `todo-pinned` and `todo-unpinned` before it builds updates or announces a new position. `applyPositionalDrop` persists the To-Do items from `buildPositionalDropUpdates` and writes nothing when that list is empty.
- [x] In `apps/web/src/lib/shortcuts.ts`, set the `move-up` and `move-down` cheatsheet labels to say the shortcut moves a card inside Doing or Blocked.
- [x] Extend `apps/web/src/__tests__/kanbanBoard.test.ts`. A drag inside To-Do keeps `pin-a` before `pin-b`. A drag from To-Do onto Doing still inserts into Doing. `buildPositionalDropUpdates` for a Doing card dropped on To-Do returns `{ cardId, status: 'todo', sortOrder: null }` and no midpoint. The same helper returns `[]` for a card that is already in To-Do.

**Validation Gate 2:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If it fails: `projectKanbanDrag` is still clamping a To-Do drag to the end of its pinned group, or `buildPositionalDropUpdates` is still calling `computeReorderUpdates` for `target: 'todo'`.
- Browser: on the desktop board, drag a low-score To-Do card above a higher score and release. The column returns to priority order and a reload shows the same order. `Shift+↑` on a focused To-Do card does not move it. Drag that card into Doing, drop it between two cards, reload, and confirm Doing kept that slot. Drag it back to To-Do and confirm it joins priority order with `sortOrder` cleared.

### Final Phase: Documentation

**Changes:**

- [x] In `docs/PRD.md`, state the To-Do order as pinned, then `priorityScore` descending, `due` ascending, `createdAt` ascending. Say a stored `sortOrder` does not change that order, and that within-column drag and `Shift+↑` / `Shift+↓` apply to Doing and Blocked.
- [x] In `README.md`, replace the desktop-board sentence that says cards are not reordered inside a column. To-Do stays in priority order. Doing and Blocked keep a dragged position.
- [x] At the top of `docs/features/completed/card-drag-reordering.md`, add one sentence pointing here for the current To-Do rule. Leave the rest of that file as the record of what shipped.
- [x] Record any gate failure that came from a test still expecting `sortOrder` to win inside To-Do. None. The Phase 1 and Phase 2 tests were the only ones with that expectation, and they were updated with the comparator. Doing still expects a null `sortOrder` ahead of a placed card.
- [x] Mark the phase checkboxes in this file and set **Status** to `Complete`. In `docs/IMPLEMENTATION_PLAN.md`, move this row from Upcoming to the completed feature list.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/api exec vitest run src/__tests__/cards.unit.test.ts`
- Expected result: exit code 0. `docs/IMPLEMENTATION_PLAN.md` links this file as complete, and the PRD To-Do sort sentence does not mention a manual position.
- If it fails: `pnpm hygiene:check` means a fixture picked up a real name, email, or secret-shaped string. Keep sample card titles generic.

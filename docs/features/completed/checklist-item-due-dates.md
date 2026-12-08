# Implementation Plan: Due dates on checklist items

- **Date:** 2026-12-03
- **Status:** Complete. A later fix stops item dates from replacing a firm due or a due set on the card. An empty card due is still filled. See the due-date rule in `docs/PRD.md`.
- **Scope:** Checklist item schema, checklist write handlers, card create, recurring and bulk complete, MCP `manage_checklist` and `toggle_checklist_item`, the desktop card panel, and Card Detail. The board already shows `card.due`. No new event, webhook, Firestore index, or MCP tool.

## Goal

A checklist item can have a calendar due date. The card's due date becomes the earliest date among checklist items that are still open. On 3 December, a checklist with items due 5 December and 10 December makes the card due 5 December. Checking the 5 December item moves the card due date to 10 December. Checking that item too clears the card due date.

## Assumptions & Open Decisions

- Confirmed: an item date is `YYYY-MM-DD` or empty. No time of day, and no per-item firm or reminder flag.
- Confirmed: the card due date is the earliest date among **unchecked** items on **every** checklist on the card. Checked items are ignored. Items with no date are ignored. An overdue open item still wins, because it is earlier.
- Confirmed: when no open item has a date, clear the card due date **only if** an open item had a date before this change. A previous hand-set card date does not come back. A card that has never had a dated item keeps today's due-date behavior, including a hand-set date next to an undated list. Checking "milk" on that list does not clear a card due 20 December.
- Confirmed: the first open item date replaces a hand-set card date. `dueHasTime` becomes false. `dueFirm` stays as it is.
- Confirmed: a direct edit of the card due date does not run this rule. The next checklist change does.
- Confirmed: unchecking a dated item puts that date back into the earliest-date pick.
- Confirmed: the server stores the result on `card.due`. Board sort, filters, due-soon and overdue scans, webhooks, and agents read that field. There is no new event type. When the stored due date changes, clear `dueSoonNotifiedAt` and `overdueNotifiedAt`, the same way a normal due edit does.
- Confirmed: repeating completion shifts every dated item, then sets the card due date from the earliest open item. See Phase 3. A repeating card whose items have no dates keeps today's reset.
- The stored field is `due` on the checklist item, nullable, defaulting to `null` when an old card omits it. Search tokens stay the item text.
- [`checklist-yes-no.md`](../checklist-yes-no.md) is a separate draft. `due` and a future `declined` flag are independent. Whichever plan lands second must keep the other's field on item objects and on recurring reset.
- Trello import stays undated. Checklist rows from an export do not gain dates.
- REST and MCP call the same handlers. Tool count stays 25.

```mermaid
flowchart TD
  edit[Checklist change]
  anyOpen{Any open item has a date?}
  earliest[Card due becomes that earliest date]
  hadDated{Did an open item have a date before this change?}
  clear[Clear the card due date]
  keep[Leave the card due date as it is]
  edit --> anyOpen
  anyOpen -->|yes| earliest
  anyOpen -->|no| hadDated
  hadDated -->|yes| clear
  hadDated -->|no| keep
```

## Phases & Validation Gates

### Phase 1: Shared item date and rollup

**Changes:**

- [x] Add `due` to `ChecklistItemSchema` in `packages/shared/src/schemas/card.ts`: a calendar date or `null`, default `null` when omitted. Add optional `due` to create-item, create-checklist, replace-items, and update-item payloads. An update may send only `due`. `null` clears the item date.
- [x] Add `packages/shared/src/utils/checklistDue.ts`.
  - `earliestOpenChecklistDue(checklists)` returns the earliest `YYYY-MM-DD` among unchecked items that have a date, or `null`.
  - `applyChecklistDueRollup(previousChecklists, nextChecklists, currentDue, currentDueHasTime)` follows the flowchart above and returns the next `{ due, dueHasTime }`.
  - `shiftChecklistItemDates(checklists, shift)` moves every dated item, checked or not. An interval shift adds `{ every, unit }` in the recurrence timezone. A day shift adds a calendar-day count. Undated items stay undated.
- [x] `packages/shared/src/__tests__/checklistDue.test.ts` locks the 5 December / 10 December case, checking the earlier item, clearing when the last dated item is checked, an overdue item beating a later one, two checklists, undated items ignored, a hand-set card date kept when no item has a date, that hand-set date cleared once a dated item existed and is then checked, unchecking a dated item, a one-week interval shift of 5 December and 10 December to 12 December and 17 December, and a legacy item object without `due` parsing as `null` in `packages/shared/src/__tests__/schemas.test.ts`.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm -r typecheck`
- Expected result: exit code 0.
- If it fails: a stored checklist item fixture is missing `due`, or a rollup test still treats a checked item as open. Fix the fixture or the helper before any handler writes item dates.

### Phase 2: Persist item dates and the card due date

**Changes:**

- [x] In `apps/api/src/handlers/checklists.ts`, create, replace, add, update, and delete items and checklists through `applyChecklistDueRollup`. Copy `due` onto each stored item. Include the item date and, when it changes, the card `due` in the activity diff.
- [x] In `apps/api/src/handlers/cards.ts`, card create copies item `due` and runs the same rollup. A create payload with an item due 5 December stores that as the card due date even if the payload also sends a later card due date. A create payload with no item dates keeps the submitted card due date.
- [x] When the rollup changes `card.due`, set `dueSoonNotifiedAt` and `overdueNotifiedAt` to `null`.
- [x] In `apps/api/src/mcp/server.ts`, add optional `due` to `manage_checklist` and `toggle_checklist_item`. Both tools keep calling the existing checklist handlers. No new tool.
- [x] Extend `apps/api/tests/checklists-search.test.ts`: add items due 5 December and 10 December and expect the card due date to be 5 December; check the 5 December item and expect 10 December; check the 10 December item and expect `due: null`; delete the earliest dated item and expect the next one; a hidden card still returns `404`.

**Validation Gate 2:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:checklists-search && pnpm --filter @agent-kanban/api test:mcp"`
- Expected result: exit code 0.
- If it fails: a card that already had a due date and only undated items coming back with `due: null` means the rollup cleared on a change that never had an item date. A toggle that does not move the card date means the handler wrote the item and skipped `applyChecklistDueRollup`.

### Phase 3: Repeating completion shifts item dates

**Changes:**

- [x] Share one helper between single complete in `apps/api/src/handlers/cards.ts` and bulk complete in `apps/api/src/handlers/priorities.ts`.
- [x] If no checklist item has a date, keep today's reset: uncheck every item and set the card due date from `computeNextDueDate`.
- [x] If any item has a date, shift every dated item, uncheck all items, then set the card due date from `earliestOpenChecklistDue`. Recompute `deferUntil` from that date with `dueHasTime: false`. The card due date stays a calendar date even when the cron next instant has a time.
- [x] Interval rules add the same `every` and `unit` in the recurrence timezone to each item date.
- [x] Cron rules add the calendar-day gap between the card's current due date and `computeNextDueDate`. If the card has no due date, use the earliest item date as that anchor.
- [x] Extend `apps/api/tests/comments-recurrence.test.ts` and `apps/api/tests/bulk-safety.test.ts`: a weekly card whose items are due 5 December and 10 December completes to unchecked items due 12 December and 17 December, and the card due date is 12 December. A repeating card with no item dates still advances only the card due date.

**Validation Gate 3:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:comments-recurrence && pnpm --filter @agent-kanban/api test:bulk"`
- Expected result: exit code 0.
- If it fails: the card due date matches `computeNextDueDate` while the items still show the old dates, which means that complete path unchecks items and skips the shift. Single complete and bulk complete must call the same helper.

### Phase 4: Date control on each item

**Changes:**

- [x] In `apps/web/src/lib/api.ts`, `addChecklistItem` and `updateChecklistItem` accept `due`.
- [x] On each item row in `apps/web/src/components/PanelCardRecords.tsx` and `apps/web/src/pages/CardDetailPage.tsx`, add a date input. Empty sends `due: null`. The add row stays text-only; the new row shows the date input after it appears.
- [x] Optimistic checklist updates use `applyChecklistDueRollup` so the card due chip moves before the response, and roll back the item date and the card due date together on error.
- [x] Extend `apps/web/src/__tests__/panelCardRecords.test.tsx` so a dated item renders its date and changing or clearing that date calls the update callback with `due`.

**Validation Gate 4:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If it fails: the panel test is looking for a date control that only exists on Card Detail, or the optimistic patch updates `checked` and leaves `card.due` stale.
- Browser: on the desktop board, open a card, add two checklist items, set them to 5 December and 10 December, and confirm the card chip shows 5 December. Check the 5 December item and confirm the chip shows 10 December. Check the 10 December item and confirm the chip clears. Reload and confirm the dates stayed. Repeat the same three checks on the full card page.

### Final Phase: Documentation

**Changes:**

- [x] In `docs/PRD.md`, describe a checklist item due date as an optional calendar date, describe the card due date as the earliest open item date, and describe a recurring reset as shifting those item dates before unchecking them.
- [x] In `README.md`, note that `manage_checklist` and `toggle_checklist_item` accept an optional item `due`.
- [x] The rollup kept a hand-set date on an undated list, and both complete paths shifted dated items. The first emulator run failed because `firebase emulators:exec` serves `apps/api/dist/index.js`; `pnpm --filter @agent-kanban/api build` then the same tests passed.
- [x] Mark the phase checkboxes in this file and set **Status** to `Complete`. In `docs/IMPLEMENTATION_PLAN.md`, move this feature's link line from Upcoming to Completed.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test`
- Expected result: exit code 0. The feature link in `docs/IMPLEMENTATION_PLAN.md` points at this file, and the PRD reset sentence says item dates shift forward.
- If it fails: `pnpm hygiene:check` means a fixture picked up a real name, email, or secret-shaped string. Keep sample item text fictional (`Pack water`, `Milk`).

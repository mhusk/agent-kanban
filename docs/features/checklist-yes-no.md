# Implementation Plan: Yes and no on checklist items

- **Date:** 2026-11-28
- **Status:** Implemented
- **Scope:** Checklist item schema, checklist write handlers, MCP `manage_checklist` and `toggle_checklist_item`, recurring and bulk complete, Card Detail, and the activity line for an item update. The board chip stays a yes/total count. No new event, webhook, Firestore index, or MCP tool. Implemented. This plan does not check off a milestone step. The first unchecked milestone step remains M5.2. The M6.3 `[HUMAN]` gate stays in place.

## Goal

A checklist item can be unanswered, a green yes, or a red no. A guest list works by putting one person on each line: green means they are coming, red means they cannot. A grocery list still works by marking a line yes. The name stays readable in every state.

## Assumptions & Open Decisions

- Confirmed: every checklist item gets both marks. There is no separate attendance checklist type.
- Confirmed: Card Detail shows two buttons on each item. The green check sets yes. The red X sets no. Tapping the active button clears that item back to unanswered. Tapping the other button switches the answer in one step.
- Confirmed: the name is not struck through for yes or for no.
- Confirmed: a count stays `3/6` while every item is yes or unanswered, and only a yes counts as done. When any item is no, that checklist header also shows the no count and the waiting count, including zero waiting (`3/6 · 2 no · 0 waiting`). The Checklists section heading does the same when any item on the card is no. The board chip stays `☑ 3/6`.
- Confirmed: completing a repeating card clears every yes and every no back to unanswered. Bulk complete uses the same clear.
- An item stores `checked` and `declined`, both booleans. Yes is `checked: true, declined: false`. No is `checked: false, declined: true`. Unanswered is both false. Both true is rejected. Existing cards omit `declined`; the schema default is `false`, so they read as unanswered or yes exactly as they do today.
- `due` and `declined` coexist. A recurring or bulk reset clears both marks and keeps today's item due behavior: dated items still shift, undated items stay undated. A no stays unchecked, so that item's date still counts as open for the card due rollup.
- A patch that sends only `checked: true` stores yes and clears a previous no. A patch that sends only `checked: false` clears yes and leaves a no in place. A patch that sends only `declined: true` stores no and clears yes. A patch that sends only `declined: false` clears no and leaves yes in place. The two buttons always send both fields.
- Search tokens stay the item text. `checked` and `declined` are not searchable words.
- Workspace snapshot `checklistCounts` stays `{ checked, total }`, and `checked` means yes. Agents read `declined` on each item. REST and MCP call the same handlers. Tool count stays 33.
- A human yes or no still writes `card.checklist_item_updated` and still emits no extra webhook. An agent write still emits no event.
- Activity lines: yes is `checked "Alex"`, clearing a yes is `unchecked "Alex"`, no is `marked "Alex" no`, and clearing a no is `cleared no on "Alex"`. Switching from no to yes uses the checked line. Switching from yes to no uses the marked-no line.
- Trello import and seed data that only set `checked` keep working. Omitted `declined` becomes false on parse.
- The green and red buttons each meet the existing 44px tap size. The button name includes the item text, and the icon is a check or an X, so the answer is not conveyed by color alone.

## Phases & Validation Gates

### Phase 1: Shared item state

**Changes:**

- [x] Add `declined: z.boolean().default(false)` to `ChecklistItemSchema` in `packages/shared/src/schemas/card.ts`. Reject an item where `checked` and `declined` are both true. Add optional `declined` to the create-item, create-checklist, and replace-items payloads, with the same rejection when both marks are true in one payload.
- [x] Add `packages/shared/src/utils/checklistItem.ts`.
  - `resolveChecklistItemMarks(previous, patch)` applies the patch rules above and returns `{ checked, declined }`.
  - `clearChecklistItemMarks(item)` returns the same item with both marks false.
- [x] `packages/shared/src/__tests__/checklistItem.test.ts` locks yes, no, unanswered, switching, a legacy check that clears a no, a legacy uncheck that leaves a no, and a both-true rejection.
- [x] `packages/shared/src/__tests__/schemas.test.ts` locks that an item object without `declined` parses as `declined: false`.
- [x] Set `declined: false` on every checklist item object the type checker treats as a stored item, so the new output field typechecks. Behavior stays yes-or-unanswered until Phase 2.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm -r typecheck`
- Expected result: exit code 0.
- If it fails: a checklist item object is missing `declined`, or a schema case still allows both marks. Fix that fixture or refine before any handler starts writing `declined: true`.

### Phase 2: Persist yes and no

**Changes:**

- [x] In `apps/api/src/handlers/checklists.ts`, build create, replace, add, and update items through `resolveChecklistItemMarks`. A both-true payload returns `400` from the schema before the transaction.
- [x] In `apps/api/src/handlers/cards.ts` and `apps/api/src/handlers/priorities.ts`, the recurring reset goes through `applyRecurringChecklistReset`, which maps items through `clearChecklistItemMarks`. Item `due` values still shift when present.
- [x] In `apps/api/src/mcp/server.ts`, add optional `declined` to `manage_checklist` and `toggle_checklist_item`. Both tools keep calling `updateChecklistItemHandler` and the other checklist handlers. No new tool.
- [x] Extend `apps/api/tests/checklists-search.test.ts`: set no, switch that item to yes, clear it, and reject both marks in one patch. A hidden card still returns `404` for the item patch.
- [x] Extend `apps/api/tests/comments-recurrence.test.ts` and `apps/api/tests/bulk-safety.test.ts`: a recurring complete leaves each reset item `checked: false` and `declined: false`.

**Validation Gate 2:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:checklists-search && pnpm --filter @agent-kanban/api test:comments-recurrence && pnpm --filter @agent-kanban/api test:bulk && pnpm --filter @agent-kanban/api test:mcp"`
- Expected result: exit code 0.
- If it fails: a `400` on an old toggle payload means the handler treated an omitted `declined` as true. A reset test that still shows `declined: true` means that complete path still copies the previous item without `clearChecklistItemMarks`.

### Phase 3: Card Detail controls and counts

**Changes:**

- [x] Add `formatChecklistTally({ checked, declined, total })` in `apps/web/src/lib/format.ts`. It returns `3/6` when `declined` is 0, and `3/6 · 2 no · 1 waiting` when anyone declined. Waiting is `total - checked - declined`.
- [x] Extend `getChecklistProgress` to also return `declined`. `apps/web/src/components/CardRow.tsx` keeps using `checked` and `total` only.
- [x] Extend the `card.checklist_item_updated` headline in `format.ts` for the four activity lines in Assumptions.
- [x] Lock the tally and the four headlines in `apps/web/src/__tests__/format.test.ts`, including the existing `checked "Pack water"` case.
- [x] In `apps/web/src/lib/api.ts`, `updateChecklistItem` accepts `declined`.
- [x] In `apps/web/src/pages/CardDetailPage.tsx`, replace the item checkbox with the green check and the red X. Optimistic updates write both fields and roll back both on error. The item text stays `text-slate-800`. The checklist title and the Checklists heading use `formatChecklistTally`.

**Validation Gate 3:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If it fails: the headline test for a plain check is looking at `declined` before `checked`. A yes that was previously a no must stay `checked "…"`.
- Browser: open a card, add a checklist with three names, mark one yes and one no, and reload. The yes stays green, the no stays a red X, the third name stays unanswered, and the header shows `1/3 · 1 no · 1 waiting`. Clear the no and the header returns to `1/3`. On a board or list that shows the card, the chip still reads `☑ 1/3`.

### Final Phase: Documentation

**Changes:**

- [x] In `docs/PRD.md`, describe checklist items as yes, no, or unanswered, and describe a recurring reset as clearing both marks.
- [x] Record any gate failure that came from an omitted `declined` or from a reset path that only set `checked: false`. None did. Single complete and bulk complete both use `applyRecurringChecklistReset`, which clears both marks and still shifts item due dates.
- [x] Mark the phase checkboxes in this file and set **Status** to Implemented. In `docs/IMPLEMENTATION_PLAN.md`, change this feature's link line from draft to complete.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test`
- Expected result: exit code 0. The feature link in `docs/IMPLEMENTATION_PLAN.md` points at this file, and the PRD reset sentence names both marks.
- If it fails: `pnpm hygiene:check` means a fixture picked up a real name, email, or secret-shaped string. Keep the sample names fictional (`Alex`, `Pack water`).

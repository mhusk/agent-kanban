# Implementation Plan: Follow-up on blocked cards

- **Date:** 2026-11-28
- **Status:** Complete
- **Scope:** Card field `followUpAt`, status and archive writes, the 15-minute `scanDueCards` job, one new webhook event, Card Detail, the Active Blocked section, and Schedule Upcoming. No new tab and no keyboard shortcut. Building waits until asked. The next unchecked implementation step remains M6.3 `[HUMAN]`. This plan does not check off M6.3.

## Goal

A blocked card can carry one follow-up datetime. The library-print case: the card stays in Blocked, and Monday 9:00 is the check-in. If the card is still blocked when that time arrives, the scheduled scan moves it to To-Do and emits `card.follow_up_due` once, so it can rank with the other To-Do cards and a subscribed agent wakes up. If you leave Blocked before then, the date is cleared and that event never fires.

This is separate from a due date and from snooze. A due date means the task itself is coming due or late. Snooze hides a card until a wake time. A follow-up keeps the card visible in Blocked until the check-in, then returns it to To-Do.

## Assumptions & Open Decisions

- Confirmed: one `followUpAt` datetime. Presets match snooze and add three days: Tomorrow 9 AM, Next Monday, +3 days, +7 days, plus a custom datetime. Repeating “every N days while blocked” waits.
- Confirmed: only `status: 'blocked'` may store a follow-up. The control is on blocked cards.
- Confirmed: when the datetime arrives and the card is still blocked, set `status` to `todo`, clear `followUpAt`, and emit one system event. Do not pin the card and do not change `priorityScore` or `priorityReason`. An existing score ranks it in To-Do. An unscored card stays unscored until an agent scores it. The event is the wake-up.
- Confirmed: surfaces are Card Detail, the Blocked section on Active, a Schedule Upcoming row, `followUpAt` on the card in REST, MCP, and `workspaceSnapshot`, and the webhook event. No separate snapshot array. Schedule reads a `followUpCards` list from `GET /api/cards/recurring` because that page does not load the snapshot.
- A due date and a follow-up are independent. The scanner does not write `due`, `dueFirm`, or `dueHasTime`. After the card returns to To-Do, the existing due-soon and overdue passes still apply.
- The app cannot see an outside reply. The follow-up is cancelled only by leaving Blocked, completing, archiving, or clearing the date.
- A manual or agent status change away from `blocked` (`todo`, `doing`, or `done`) clears `followUpAt` and does not emit `card.follow_up_due`. Human status changes still emit `card.status_changed`. Agent writes still emit no event.
- Setting `followUpAt` to a datetime while the resulting status is not `blocked` is a `400`. A status change that omits `followUpAt` clears a stored date instead of rejecting. Sending `status: 'todo'` and a new `followUpAt` in one write is a `400`.
- Complete and archive clear `followUpAt`, including recurring complete (that path sets `todo` and must not keep a blocked-only date).
- Bulk card update uses the same rule. A bulk item that sets a follow-up on a card that will not be blocked fails that item. A bulk status change off `blocked` that does not send `followUpAt` clears it.
- The Monday move writes an activity row (`actorType: 'system'`, action `card.status_changed`, diff covering `status` and `followUpAt`) so the card history shows the move. It does not also emit a `card.status_changed` webhook. Subscribers who want this wake-up subscribe to `card.follow_up_due`. Payload: `{ previousFollowUpAt, fromStatus: 'blocked', toStatus: 'todo' }`.
- A second scan finds nothing because `followUpAt` is already null and `status` is `todo`. No notified-at flag.
- A datetime in the past is valid. The next scan, within 15 minutes, releases it.
- Preset times use the same browser-local 9:00 helpers as snooze (`localMorning`, `nextMondayMorning`). The stored value is an ISO instant. The scanner compares instants and does not reinterpret them in `HOUSEHOLD_TIMEZONE`.
- A blocked card that is also snoozed or recurring can show both a snooze or recurrence row and a “Follow up …” row. Releasing a follow-up does not complete a recurrence and does not clear `deferUntil`. The scan still wakes elapsed snoozes first, then releases elapsed follow-ups, then runs due-soon and overdue.
- Settings webhook checkboxes need no new list. They already render `EventTypeSchema.options`.
- Legacy cards omit `followUpAt`. Schema default is `null`. The scan query only matches a non-empty `followUpAt`.

## Phases & Validation Gates

### Phase 1: Shared schema

**Changes:**

- [x] Add `followUpAt: IsoDateTimeSchema.nullable().default(null)` on `CardSchema`. Accept it on `CreateCardInputSchema`, `UpdateCardInputSchema`, and `BulkCardUpdateItemSchema`.
- [x] Add `'card.follow_up_due'` to `EventTypeSchema`.
- [x] Lock the field in `packages/shared/src/__tests__/schemas.test.ts`: a blocked card may carry a datetime, a card object that omits `followUpAt` parses as `null`, and `EventTypeSchema` accepts `card.follow_up_due`.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/shared typecheck`
- Expected result: exit code 0.
- If it fails: the new enum value or the defaulted field is missing from a fixture that parses a full `Card` or `EventType`.

### Phase 2: Write rules, REST, and MCP

**Changes:**

- [x] One helper used by create, update, status change, archive, complete, and bulk update. Non-blocked or archived result stores `followUpAt: null`. An explicit datetime on a result that is not blocked returns `400` with a message that a follow-up can only be set on a blocked card.
- [x] Include `followUpAt` in `TRACKED_CARD_DIFF_FIELDS` in `apps/api/src/handlers/cards.ts`.
- [x] Add `followUpAt` to the MCP create, update, and bulk tool schemas in `apps/api/src/mcp/server.ts`. Handlers stay shared. No new MCP tool.
- [x] Emulator tests: create and update a blocked card with `followUpAt`; reject a follow-up on a `todo` card; `POST /api/cards/:id/status` from `blocked` to `todo` clears the date and writes `card.status_changed` only; an agent status change clears the date and writes no event; complete and archive clear the date; a bulk status change off `blocked` clears it.

**Validation Gate 2:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:cards && pnpm --filter @agent-kanban/api test:schedule && pnpm --filter @agent-kanban/api test:bulk && pnpm --filter @agent-kanban/api test:mcp"`
- Expected result: exit code 0.
- If it fails: a `400` on a previously valid create usually means the helper ran on a card whose status default is `todo` while a test sent `followUpAt`. A missing MCP field shows up as a schema reject before the handler.

### Phase 3: Scanner and Firestore index

**Changes:**

- [x] In `firebase/firestore.indexes.json`, add a `cards` composite index: `archived ASC`, `status ASC`, `followUpAt ASC`.
- [x] In `apps/api/src/jobs/dueScanner.ts`, after the snooze wake pass and before the due pass, query `archived == false`, `status == 'blocked'`, `followUpAt > ''`, `followUpAt <= nowIso`.
- [x] In a transaction, re-read the card and skip it when it is archived, not blocked, or the stored `followUpAt` is null or still in the future. Otherwise set `status: 'todo'`, `followUpAt: null`, `enteredStatusAt`, `lastTouchedAt`, and `updatedAt`. Leave `priorityScore`, `priorityReason`, `pinned`, `due`, and `deferUntil` unchanged.
- [x] Write the system activity row and one `card.follow_up_due` event. Do not write a second event.
- [x] Extend `DueScannerResult` with `followUpsReleased`.
- [x] Extend `apps/api/tests/jobs.test.ts`: a blocked card whose `followUpAt` has passed becomes `todo`, emits `card.follow_up_due` once, and a second `runDueScanner` emits nothing; a card moved to `doing` before the scan is left alone; `priorityScore` is unchanged.

**Validation Gate 3:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:jobs"`
- Expected result: exit code 0, including the new follow-up cases.
- If it fails: `FAILED_PRECONDITION` means the new index is missing or the query field order does not match `archived`, then `status`, then `followUpAt`. A second event on the repeat run means the transaction did not clear `followUpAt` before writing the event.

### Phase 4: Card Detail, Active, and Schedule

**Changes:**

- [x] `apps/web/src/lib/api.ts`: client helper to patch `followUpAt`, parallel to `updateCardDeferUntil`. Parse `followUpCards` on the recurring schedule response.
- [x] `apps/api/src/handlers/cards.ts` `listRecurringCardsHandler`: add `followUpCards` for visible, non-archived, `blocked` cards with `followUpAt !== null`, including cards that are also recurring or snoozed. Sort by `followUpAt`.
- [x] `apps/web/src/lib/scheduleUi.ts`: presets `Tomorrow 9 AM`, `Next Monday`, `+3 days`, `+7 days`. Upcoming items with `kind: 'follow_up'` and a “Follow up …” label, bucketed by the follow-up day. Do not reuse the snooze chip text.
- [x] `apps/web/src/pages/CardDetailPage.tsx`: a Follow-up section only when `card.status === 'blocked'`, with those presets, a custom datetime, and clear.
- [x] `apps/web/src/pages/ActivePage.tsx` Blocked rows: show the chip when `followUpAt` is set, and a control with the same presets and clear. The control must not navigate via the card link.
- [x] `apps/web/src/pages/SchedulePage.tsx`: Upcoming shows follow-up rows from `followUpCards`. All Recurring stays the recurring master list.
- [x] Unit tests in `apps/web/src/__tests__/scheduleUi.test.ts` for the Monday preset and a follow-up timeline item landing in Next 7 Days with a follow-up label.

**Validation Gate 4:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- Browser, with the emulators running: on a blocked card, set Next Monday, confirm the chip on Active and a “Follow up …” row on Schedule Upcoming, then clear it and confirm both disappear. Move that card to Doing and confirm the date is gone. This browser pass happens in this phase; a unit test is not a substitute.
- If it fails: a follow-up row missing on Schedule usually means `followUpCards` was not returned for a card that also has `recurrence` or `deferUntil`.

### Phase 5: Documentation

**Changes:**

- [x] `docs/PRD.md`: in the event-type list, add `card.follow_up_due`. In section 10, add a short bullet for blocked follow-up: one `followUpAt` on a blocked card, release to `todo` from `scanDueCards`, separate from `due` and `deferUntil`.
- [x] `docs/DEPLOYMENT_SETUP.md`: record the new `cards` index (`archived`, `status`, `followUpAt`) next to the existing composite indexes.
- [x] Mark the completed checkboxes in this file. Leave **Status** as `In Progress` until Phase 6 passes, then set it to `Complete`. Status is `Complete`.

**Validation Gate 5:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check`
- Expected result: exit code 0.
- If it fails: hygiene failures are personal strings or secrets in the new docs or fixtures. Keep fixtures on `example.test` and generic dates.

### Phase 6 `[HUMAN]`: Deploy and verify the index and scanner

Cloud deploy boundary. Local emulator tests do not prove the production composite index or Cloud Scheduler. Do not treat the feature as live in production until this passes. This does not replace or check off M6.3.

**Manual setup and verification:**

1. [x] Push `main` and confirm GitHub Actions `ci.yml` and `deploy.yml` succeed.
2. [x] In Firebase Console → Firestore → Indexes, confirm the `cards` index (`archived ASC`, `status ASC`, `followUpAt ASC`) shows **Enabled**.
3. [x] Trigger or inspect `scanDueCards` in Cloud Scheduler / Cloud Functions logs and confirm a clean run with no `FAILED_PRECONDITION` and no IAM errors.
4. [x] Record index build time or other deploy notes in `docs/DEPLOYMENT_SETUP.md`. A separate index build duration was not recorded. Production follow-up release is confirmed live.

**Validation Gate 6:**

- Command / check: the four steps above, confirmed against production.
- Expected result: index Enabled, `scanDueCards` log clean.
- If it fails: wait for index build before changing the query. A missing index is the first place to look. An IAM or Scheduler error belongs in `docs/DEPLOYMENT_SETUP.md` before any code change.

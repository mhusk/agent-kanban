# Implementation Plan: Recurring card end

- **Date:** 2026-12-04
- **Status:** Draft
- **Scope:** Optional end on both recurrence types (`endDate`, `maxOccurrences`) across the shared schema and recurrence engine (`packages/shared`), create/update/complete/bulk-complete/schedule handlers and MCP tool text (`apps/api`), and the card editors plus cadence label (`apps/web`). No new event type, webhook filter, Firestore index, or migration. Building waits for explicit go-ahead. This plan does not check off a milestone.

## Goal

A repeating card can stop on its own. A monthly payment that runs through December 2030, a lease, or an N-week program should complete one last time and stay done. Today a `recurrence` rule has no end: `completeCardHandler` and `planBulkCompletion` always reset the card, and `projectNextOccurrences` keeps projecting.

## Problem and use cases

- **Dated series.** Cron `0 9 1 * *` with `endDate: "2030-12-01"`. Each completion advances to the next 1st. Completing the 1 December 2030 card would schedule 1 January 2031, which is after the end, so that completion marks the card done instead.
- **Counted series.** Weekly interval or cron with `maxOccurrences: 8`. The 8th completion marks the card done. The label shows how many completions are left, including the open one.
- **Whichever comes first.** Both fields may be set. The completion that would pass either limit ends the series.
- **Open-ended cards stay open-ended.** Omitting both fields is today's behavior. Existing documents gain nothing until the next write.

## Locked Design Decisions

1. **The end lives on the existing rule, for both types.** Add the same optional fields to `CronRecurrenceSchema` and `IntervalRecurrenceSchema` in `packages/shared/src/schemas/card.ts`. Do not add a third recurrence type.
   - `endDate`: `YYYY-MM-DD` calendar date in `recurrence.timezone`, or the household timezone when the rule has none. No occurrence whose calendar date is after it. An occurrence on that date still happens.
   - `maxOccurrences`: integer from 1 to 10000. The Nth completion ends the series.
   - `completedCount`: server-owned integer. Omitted in stored JSON and in API responses when it is 0. Readers treat omit as 0.
   - `endedAt`: server-owned ISO timestamp. Omitted until the series ends.
   - There is no completion counter on the card today, and activity is not a safe counter inside the complete transaction. `maxOccurrences` needs `completedCount`.
   - Client create/update schemas accept `endDate` and `maxOccurrences` only (`nullable` so `null` clears). Strip `completedCount` and `endedAt` if a client echoes them. Zod already strips unknown keys on the recurrence object.

2. **Keep the rule when the series ends.** Weekly analytics in `packages/shared/src/utils/analytics.ts` classifies every historical `card.completed` from the card's **current** `recurrence !== null`. Setting `recurrence` to `null` would turn the whole history into one-off work. `runDailyMaintenance` also skips auto-archive while `recurrence !== null`, so a finished series would sit in Done forever.
   - On the ending completion, set `status: "done"`, set `endedAt`, increment `completedCount`, and leave the rest of the rule in place.
   - Auto-archive then treats `endedAt` like a non-recurring done card (same `AUTO_ARCHIVE_DAYS` cutoff, same `card.auto_archived` activity). A rule without `endedAt` still never auto-archives.
   - `hasRecurrence=true` stays true for an ended card until that archive. The schedule tools below are what hide it.

3. **One planner for both complete paths.** `completeCardHandler` in `apps/api/src/handlers/cards.ts` and `planBulkCompletion` in `apps/api/src/handlers/priorities.ts` duplicate the reset. Put `planRecurringCompletion` in `apps/api/src/services/recurrenceCompletion.ts` and call it from both. The predicate and the projection stop live in `packages/shared/src/utils/recurrence.ts` so the API module is the only place that knows checklist reset, defer, and activity.
   - Compute the prospective next due with the existing `applyRecurringChecklistReset` (checklist dates included). Do not write it yet.
   - End when `endedAt` is already set, or the prospective due's calendar date is after `endDate`, or `completedCount + 1 >= maxOccurrences`.
   - Otherwise reset exactly as today, and store `completedCount + 1` on the rule. `endedAt` stays omitted.
   - Ending uses the **non-reset** completion, not a partial reset: status `done`, checklists unchanged (no uncheck, no date shift), `priorityScore` and `priorityReason` kept, `due` kept, `deferUntil` cleared, pin and `sortOrder` cleared, `lastCompletedAt` set. Do not clear `dueSoonNotifiedAt` or `overdueNotifiedAt` (the due did not move). `resolveFollowUpAt` runs for status `done`, same as a one-off complete.
   - `autoDefer` and `leadDays` run only on a reset, via the existing `computeRecurrenceDeferUntil`. They never push a due past the end. The last open occurrence may still hide until `leadDays` before its due. The ending completion clears `deferUntil`.

4. **Calendar-date boundary, not an instant.** Compare with the same date-only rule as `dueCalendarDate` in `packages/shared/src/utils/recurrence.ts`: a `YYYY-MM-DD` due (and a legacy `T00:00:00.000Z` due) is that calendar date, not UTC midnight shifted into the previous local evening. A timed due uses its calendar date in the recurrence zone. `endDate` is inclusive. DST cannot move the boundary by a day because the end is not an instant. A timed occurrence on the end date counts even when its UTC instant falls on the next UTC date.

5. **Activity says the series ended, and analytics still counts the completion.** Recurring throughput counts `action === "card.completed"` only, and does not dedupe those rows. Write both, in the same transaction, at the completion timestamp:
   - `card.completed` with the non-reset diff. Existing headline stays `completed this card` because `due` and `checklists` are absent.
   - `card.recurrence_ended` (new `ActivityActionSchema` value). Headline `ended this recurrence`, so the log reads "ended this recurrence" after the actor name, matching `completed this card`. Detail names the limit that fired: the end date, `Completed N of N`, or both when both fired.
   - A second `complete_card` or bulk complete on a card that already has `endedAt` and `status: "done"` is a no-op: no new activity, no second analytics hit. Response still returns the card with `recurringReset: false` and `recurrenceEnded: true`.
   - If `endedAt` is set but status is not `done`, mark it done without resetting and without a second `card.recurrence_ended`.

6. **No new webhook event type.** `EventTypeSchema` is the subscription filter list. A new type would miss the final completion for anyone subscribed to `card.completed`, and would force a filter migration. Human completions still emit `card.completed` through `writeEventInTransaction`. Payload:
   - Reset: `{ recurringReset: true, recurrenceEnded: false, previousDue, nextDue }` (today's fields, plus the new flag).
   - End: `{ recurringReset: false, recurrenceEnded: true, previousDue, nextDue }` where `nextDue` equals `previousDue`.
   - Agent actors still emit no event. Both activity rows are still stored.
   - There is no in-repo scorer. The reset path clears priority so an external scorer can score the next occurrence. The end path keeps the score. Scorers should no-op when `recurrenceEnded` is true.
   - Bulk complete adds `recurrenceEndedCardIds` on the HTTP body and on the `cards.bulk_updated` payload (filter to that visibility group, same as `completedCardIds` in `apps/api/src/services/events.ts`). An ended card is in **both** `completedCardIds` and `recurrenceEndedCardIds`, and not in `recurringResetCardIds`. Old clients that only read `completedCardIds` still see it as marked done.

7. **Projection stops inside the shared helper.** `projectNextOccurrences` reads the end off the rule, so `listRecurringCardsHandler` (`projectOccurrencesWithinHorizon`) and `smartQueryCardsHandler` (`upcoming_recurring`) cannot forget it.
   - Cron: stop once the next calendar date is after `endDate`. When `maxOccurrences` is set, also stop once future slots run out. Future slots = `maxOccurrences - completedCount - open`, where `open` is 1 when the current due is null or on or before the end date, and 0 when that due is already after the end. With no count cap, only the date stops the loop.
   - Interval: still return at most the next estimated due. Drop that estimate when its calendar date is after `endDate` or no future slot remains. Do not invent a chain of later interval dates in `nextOccurrences`. Those depend on when the card is actually completed. `remainingOccurrences` for an interval plus `endDate` is a separate walk: count the open card, then add `every`/`unit` from the current due until the calendar date passes `endDate`. Do not use `nextOccurrences.length` as that count.
   - `endedAt` projects nothing.
   - `remainingOccurrences` is `null` when neither limit is set (repeats forever). Otherwise it is how many completions are left, including the open card: the count cap, the date cap (1 for a current due that is still in range, plus future occurrences on or before `endDate`), or the minimum of the two. An ended rule returns `0`. The date walk caps at 10000.
   - Interval plus `endDate` is an estimate that assumes each completion lands on the due date. Early or late completion can change the real remainder. Cron plus `endDate` is exact for the current due. A count cap is exact for both types.
   - API `cadence` stays the raw expression or `every N units` from `describeRecurrenceCadence`. Do not put the "until" sentence in that field.

8. **Schedule responses.**
   - `list_recurring_cards` / `GET /api/cards/recurring` entries gain `endDate: string | null` and `remainingOccurrences: number | null`. `nextOccurrences` already comes from the helper, so it is filtered. Omit cards with `endedAt` (Done and activity keep the record until auto-archive).
   - `smart_query_cards` with `upcoming_recurring` returns the same two fields on each card, spread on after `toPublicCard` (`PublicCard & { endDate, remainingOccurrences }`). Other smart queries do not gain them. Skip `endedAt`. Include the card when its current due is inside the horizon and on or before `endDate`, or when a filtered next occurrence is inside the horizon. The last in-range payment still matches on its current due after the following slot has been excluded.
   - `endDate` inside `recurrence` remains the stored source. The top-level copies are for the schedule tools.

9. **Create and update replace the whole rule.** `updateCardHandler` already does `input.recurrence !== undefined ? input.recurrence : existing.recurrence`. There is no deep merge. Sending the rule without `endDate` and `maxOccurrences`, or with either set to `null`, clears that limit and means repeat forever. Sending `recurrence: null` still removes the rule.
   - Preserve `completedCount` when the cadence is unchanged. Cadence is the trimmed cron `expression`, or interval `every` + `unit`. Changing it resets `completedCount` to 0 (omit it) and clears `endedAt`. Timezone, `autoDefer`, `leadDays`, and the end fields are not the cadence.
   - A recurrence write clears `endedAt` when the new limits still allow another completion (`maxOccurrences` omitted or greater than `completedCount`, and `endDate` omitted or on or after the current due). Raising the cap or pushing the date out is the resume. Status is not changed. `change_card_status` does not end, reset, or clear `endedAt`.
   - `PATCH /api/cards/bulk` with `status: "done"` on a recurring card stays the existing 400. Only `complete_card` and `bulk_complete_cards` apply the end.

10. **Validation is a 400 `VALIDATION_ERROR`.** Reject `endDate` whose calendar date is before the current due's calendar date in the recurrence zone. Same calendar date is valid (that due is the last one). Message: `End date YYYY-MM-DD is before the current due date YYYY-MM-DD.` Use the calendar dates, not the raw ISO string. Also reject an update that moves `due` to a calendar date after `endDate`, including when a timezone change moves a timed due across that line. A date-only due does not move when the zone changes. No current due: `endDate` is allowed; the first completion ends the series if the computed next due is past the end. Bad shapes still fail Zod (`YYYY-MM-DD` only; `maxOccurrences` 1–10000).

11. **No migration.** Missing fields parse as absent. `parseStoredCard` must not require them. Do not backfill `completedCount`. Unlimited rules stay byte-compatible until a later write sets a limit or increments the count.

## Edge cases

- **End date is not an occurrence.** Monthly on the 1st with `endDate` 15 December 2030 includes 1 December 2030 and excludes 1 January 2031. Completing the December card ends the series. The end date does not add a 15 December occurrence. The label names the date the user set.
- **Late completion.** Cron already anchors on the later of `completedAt` and the current due, so a late complete skips missed slots and does not backfill. If that next slot is after `endDate`, the series ends even though an in-range slot was skipped. Interval uses the existing `completedAt + interval` math; if that date is after `endDate`, the series ends.
- **Early completion.** Cron still anchors on the current due when it is later than `completedAt`, so finishing the last in-range occurrence early ends the series instead of scheduling the following slot. An early interval completion can still land on or before `endDate` and reset. Use the computed next due, not a nominal schedule.
- **DST.** Spring-forward and fall-back do not change which calendar date `endDate` means. Existing cron and Luxon month math still owns invalid local times and short months. A cron on the 31st still skips short months; the end does not invent the missing day.
- **Checklist dates.** The end looks at the prospective **card** due from `applyRecurringChecklistReset` (the earliest shifted item date when any item has a date). Item dates are not clamped one by one. See Review defaults.
- **Bulk.** One invalid rule still fails the whole batch (the planner throws `INVALID_RECURRENCE` or `VALIDATION_ERROR` before writes). A mix of one-off, reset, and ended cards succeeds in one transaction. Idempotent replay returns the stored body; only new requests include `recurrenceEndedCardIds`.
- **Already done via status change.** `change_card_status` to `done` still does not reset. The rule has no `endedAt`, so a later `complete_card` still resets if the next due is in range. That is the current complete-on-done behavior, and it is also how a loosened end resumes (decision 9).

## API and MCP

REST bodies already take a `recurrence` object on `POST /api/cards` and `PATCH /api/cards/:id`. MCP `create_card` and `update_card` pass `RecurrenceSchema`. No new tools. Update the tool description strings in `apps/api/src/mcp/server.ts` so agents see:

- `create_card` / `update_card`: optional `recurrence.endDate` (`YYYY-MM-DD` or `null`) and `recurrence.maxOccurrences` (1–10000 or `null`). Omit or `null` means that limit is unset. Replacing the object drops a limit the agent does not send. `completedCount` and `endedAt` are server-owned and ignored.
- `complete_card`: response gains `recurrenceEnded: boolean` next to `recurringReset`.
- `bulk_complete_cards`: response gains `recurrenceEndedCardIds`.
- `list_recurring_cards`: each entry gains `endDate` and `remainingOccurrences`; occurrences stop at the end.
- `smart_query_cards`: `upcoming_recurring` cards gain those two fields; occurrences past the end do not pull a card into the window.

`GET` card payloads include `endDate` and `maxOccurrences` only when set, `completedCount` only when greater than 0, and `endedAt` only when the series has ended.

## UI

- **Cadence sentence.** Extend `describeRecurrence` in `apps/web/src/lib/recurrenceUi.ts`. Keep the current sentence (`Monthly on the 1st at 9:00 AM`, `Every 4 weeks after completion`, `Custom schedule (…)`). Append ` until Dec 1, 2030` from `endDate`, and ` · 3 left` from `maxOccurrences - completedCount`. Format the date from the `YYYY-MM-DD` parts in `en-US` (`Dec 1, 2030`). Do not pass that string through `new Date("2030-12-01")` or `Date.parse`; those treat it as UTC midnight and can render the previous local day. When `endedAt` is set, append ` · ended` and do not append `N left`.
- **Schedule tab.** `formatScheduleCadence` takes the entry's `remainingOccurrences` when it is a number and uses that tighter count in place of the count-only subtraction. Card rows and the desktop panel call `describeRecurrence(card.recurrence)` with no override, so an end-date-only card shows the date and a counted card shows `N left` from the stored counter. The Schedule row shows the server remainder when the date cap is tighter.
- **Editors.** When the repeat mode is not `none`, add an end date (`input type="date"`, clearable) and a "Stop after" number (empty means no cap) to the repeat block on `CardDetailPage` and to `RepeatForm` in `PanelAddOnForms.tsx`. The live cadence line already calls `describeRecurrence(formStateToRecurrence(...))`.
- **Save.** `formStateToRecurrence` omits empty end fields and includes a number or date when set. `recurrencesEqual` compares `endDate` and `maxOccurrences`, or an end-only edit will not save. It does not compare `completedCount` or `endedAt`.
- **Errors.** The server message is the source of truth for "end date before due". `RepeatForm` today fires `onPatch` and ignores failure; await it and show the message in `role="alert"` under the fields. Card Detail shows the same message on the existing save error.

## Acceptance criteria

- [ ] A cron card and an interval card with no end still reset, project, and defer as they do today. Stored JSON for an unlimited rule does not grow `endDate`, `maxOccurrences`, `completedCount`, or `endedAt`.
- [ ] `endDate` equal to the current due's calendar date saves. The next completion, whose prospective due is after that date, marks the card done, sets `endedAt`, leaves checklists and priority in place, clears `deferUntil`, and does not move `due`.
- [ ] `endDate` before that calendar date, and a due moved after `endDate`, return 400 `VALIDATION_ERROR` with the sentence in decision 10. Hidden cards still 404.
- [ ] `maxOccurrences: 3` resets twice (`completedCount` 1 then 2, `remainingOccurrences` 2 then 1) and the third completion ends. The completion that hits the date first ends even when the count has room, and the reverse.
- [ ] Clearing the end (omit or `null`) on an otherwise unchanged cadence makes the next completion reset again. `completedCount` is kept. Changing the cron expression or the interval `every`/`unit` resets the count and clears `endedAt`.
- [ ] `list_recurring_cards` and `upcoming_recurring` omit occurrences after the end, omit `endedAt` cards from the schedule, and return `endDate` plus `remainingOccurrences`. An in-range current due still includes the last open card. API `cadence` stays raw.
- [ ] Human end writes `card.completed` and `card.recurrence_ended`, and a `card.completed` event with `recurrenceEnded: true` and `recurringReset: false`. Agent end writes both activity rows and no event. A repeat complete on an already ended done card writes nothing.
- [ ] Bulk complete uses the same planner. Ended ids are in `completedCardIds` and `recurrenceEndedCardIds` only. One-off and resetting cards in the same batch are unchanged.
- [ ] An ended done card auto-archives after the usual cutoff. A live recurring card still does not.
- [ ] Editors save, clear, and reject the end. The cadence label shows `until Dec 1, 2030`, `· 3 left`, or `· ended` without shifting the date into the previous day.
- [ ] `change_card_status` to `done` still does not end or reset the series.

## Test plan

Shared (`packages/shared/src/__tests__/recurrence.test.ts` and `schemas.test.ts`):

- Legacy rule without the new fields parses, and a response-shaped object omits a zero count.
- Cron and interval: occurrence on `endDate` is in range; the next day is not; a non-occurrence end date does not add a slot.
- Timed due just before local midnight on the end date stays in range; a date-only `YYYY-MM-DD` due is not compared as UTC midnight.
- DST spring-forward and fall-back fixtures around the end date (reuse the zone style already in `recurrence.test.ts`).
- Late cron completion skips to a slot after the end. Early cron completion of the last in-range due ends. Early interval completion inside the end still produces a next due on or before it.
- `maxOccurrences` budget: future projection length is `remaining - 1` while a due is open, and `projectNextOccurrences` returns `[]` when one completion is left. Interval still returns at most one estimate, dropped when it is past the end.
- `remainingOccurrences` is `null` with no limits, the min of both limits, `0` when `endedAt` is set, and does not walk past 10000.
- `leadDays` is not applied by the predicate. The prospective due is judged before defer.

API (emulator):

- `apps/api/tests/cards.test.ts`: create and update accept, return, and clear the end; reject an end before the due and a due after the end; client `completedCount` / `endedAt` are ignored; cadence change resets the count.
- `apps/api/tests/comments-recurrence.test.ts`: cron and interval end on date and on count; checklists stay put when ending and still shift when the next card due is in range; human event payload; agent writes activity and no event; second complete is a no-op; `autoDefer` still snoozes a reset and not an end.
- `apps/api/tests/bulk-safety.test.ts`: mixed batch; `recurrenceEndedCardIds` split; bulk status `done` on a live recurring card is still 400.
- `apps/api/tests/schedule-nudges.test.ts`: horizon and `upcoming_recurring` stop at the end, return the two fields, and keep the last open due.
- `apps/api/tests/mcp.test.ts`: tool round trip for the new fields. Tool count stays the same.
- `apps/api/tests/jobs.test.ts`: ended done card auto-archives; live recurrence does not.
- `apps/api/tests/analytics.test.ts`: after `endedAt` is set, earlier `card.completed` rows for that card still count as recurring.

Web (`apps/web/src/__tests__/recurrenceUi.test.ts`, `scheduleUi.test.ts`, `format.test.ts`):

- Label for a monthly rule until `2030-12-01`, a count-only `3 left`, both, and `ended`.
- `2030-12-01` does not format as 30 November.
- Form round trip omits empty end fields, preserves them when set, and `recurrencesEqual` notices an end-only change.
- `card.recurrence_ended` headline is `ended this recurrence`.

## Review defaults (change these before a build go-ahead if they are wrong)

- Checklist item dates may fall after `endDate` when the earliest shifted item, the card due, is still on or before it. v1 does not clamp or split items.
- `hasRecurrence=true` includes ended cards until auto-archive. Schedule list and `upcoming_recurring` do not.
- Loosening the end clears `endedAt` and leaves status alone. A later `complete_card` on that done card resets, because complete-on-done already resets a live rule.
- Card rows show `N left` from `maxOccurrences` only. The Schedule tab shows the server `remainingOccurrences` when a date cap is tighter. An end-date-only card row shows the date and no count.
- External scorers are out of this repo. The contract is `recurrenceEnded: true` on the existing `card.completed` event. No new event type.

## Out of scope

Per-item checklist ends, a new webhook or activity event beyond `card.recurrence_ended`, backfill, Firestore indexes, changing raw API `cadence`, teaching `change_card_status` or bulk status updates to end a series, and projecting a full future chain for `interval_after_completion`.

## Phases & Validation Gates

### Phase 1: Shared schema and recurrence engine

**Changes:**

- [ ] Add the four fields to both recurrence objects. Input schemas accept only `endDate` and `maxOccurrences`, each nullable. Export no new package entry; the existing `Recurrence` type picks the fields up.
- [ ] Add `occurrenceFallsAfterEnd`, `remainingOccurrences`, and the stop inside `projectNextOccurrences`.
- [ ] Lock the shared cases in the Test plan.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm -r typecheck`
- Expected result: exit code `0`.
- If it fails: a `Recurrence` object literal is missing a field that should be optional. Stored documents without the new keys must still parse. A date-only due compared as UTC midnight will fail the end-date boundary test.

### Phase 2: Create, update, and validation

**Changes:**

- [ ] On create and update, drop null limits, ignore client `completedCount` and `endedAt`, preserve or reset the counter from decision 9, and reject an end before the current due.
- [ ] Cover the cards cases in the Test plan.

**Validation Gate 2:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:cards"`
- Expected result: exit code `0`.
- If it fails: a 400 on an old recurrence body means the input schema required the new fields. They stay optional.

### Phase 3: Completion, bulk, activity, archive

**Changes:**

- [ ] Add `planRecurringCompletion` and use it from `completeCardHandler` and `planBulkCompletion`.
- [ ] Add `card.recurrence_ended`. Handle the new action in `formatActivitySummary` (`ended this recurrence`) and any other exhaustive switch on `ActivityAction`.
- [ ] Add `recurrenceEnded` on the single-card event payload and `recurrenceEndedCardIds` on the bulk body and `buildBulkEventRecords`.
- [ ] Auto-archive ended done cards in `apps/api/src/jobs/dailyMaintenance.ts`.
- [ ] Cover comments-recurrence, bulk, jobs, analytics, and the agent-event case.

**Validation Gate 3:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:comments-recurrence && pnpm --filter @agent-kanban/api test:bulk && pnpm --filter @agent-kanban/api test:jobs && pnpm --filter @agent-kanban/api test:analytics && pnpm --filter @agent-kanban/api test:events"`
- Expected result: exit code `0`.
- If it fails: a recurring history row counted as one-off means the end path cleared `recurrence`. A second complete inflating throughput means the already-ended path wrote another `card.completed`.

### Phase 4: Schedule queries and MCP text

**Changes:**

- [ ] Attach `endDate` and `remainingOccurrences` in `listRecurringCardsHandler` and `upcoming_recurring`. Exclude `endedAt` from those two results.
- [ ] Update the MCP description strings listed under API and MCP. Do not add a tool.
- [ ] Cover schedule and MCP cases.

**Validation Gate 4:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:schedule && pnpm --filter @agent-kanban/api test:mcp"`
- Expected result: exit code `0`.
- If it fails: the MCP inventory test expects a new tool. This feature adds fields to tools that already exist.

### Phase 5: Editors and labels

**Changes:**

- [ ] Extend `describeRecurrence`, `formatScheduleCadence`, the form helpers, Card Detail, and desktop `RepeatForm` as in UI.
- [ ] Lock the web cases in the Test plan.

**Validation Gate 5:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code `0`.
- If it fails: the `2030-12-01` label test rendered 30 November. Format the `YYYY-MM-DD` parts directly.
- Browser: on Card Detail, set a monthly repeat with end date 1 December 2030 and save. The cadence reads `until Dec 1, 2030`. Clear the date, save, and the until-clause is gone. Set "Stop after" to 3 and the line includes `3 left`. Repeat the end-date save from the desktop card panel. On the Schedule tab, a fixture whose next slot is after the end shows the open due and no later occurrence.

### Final Phase: Documentation

**Changes:**

- [ ] Update the recurring-card section in `docs/PRD.md`: optional end, ending completion leaves the rule with `endedAt`, and auto-archive applies once the series has ended.
- [ ] Record any gate failure that came from a UTC date-only comparison, a second completion row, or a client-supplied `completedCount`.
- [ ] Mark the phase checkboxes in this file and set **Status** to `Complete`. Move this file's row in `docs/IMPLEMENTATION_PLAN.md` from Upcoming to Completed.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test`
- Expected result: exit code `0`. The feature link points at this file, and the PRD names `endDate`, `maxOccurrences`, and `endedAt`.
- If it fails: `pnpm hygiene:check` means a fixture picked up a real name, email, or secret-shaped string. Keep sample dates generic (`2030-12-01`) and names fictional.

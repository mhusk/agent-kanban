# Implementation Plan: Priority escalation

- **Date:** 2026-12-05
- **Status:** Phases 1–3 implemented. The scanner event and the badge remain.
- **To-Do order (2026-12-07):** Michael decided a saved `sortOrder` is ignored in To-Do. Order is pinned, then `priorityScore`. That overrides decision 7. Escalation is not implemented in that change.
- **Overdue climb (2026-12-09):** Michael decided an overdue card keeps climbing instead of leveling off at the last knot. Before the due date, and on the due date, the knot tables below are unchanged. After the due date both firm and soft bonuses gain 5 points per calendar day (`OVERDUE_PRIORITY_BONUS_PER_DAY`), and the score still caps at 100.
- **Echo (2026-12-11):** An echoed effective score does not become the new floor. When a write sends `priorityScore` equal to the current effective score and different from the stored floor, and does not send `priorityBaseScore`, the floor stays and the write still succeeds. `priorityBaseScore` wins when both are sent, including when the client means to set the floor to the current effective score. The API does not return 400 for that echo, so a read-modify-write of other fields still succeeds.
- **Scope:** A stored priority floor, a computed effective score, and one opt-in webhook when that score crosses 60. Touches the shared card schema and a new priority helper (`packages/shared`), the card read and write paths plus `scanDueCards` (`apps/api`), MCP tool text, and the priority badge and reason lines (`apps/web`). No new Cloud Scheduler job, Firestore index, secret, push template, or migration script. Building waits for explicit go-ahead. This plan does not check off a milestone.

## Goal

A card's priority rises on its own as the due date gets closer. The creator's number stays the floor. Firm dues climb faster, and farther, than soft dues. The climb stops at 100. People and agents can see why the number moved, and an agent can freeze it.

The scale stays the one already in `docs/PRD.md`: `0–100`, absolute. `100` means the card must be done tomorrow and missing it has direct financial consequences. High scores are for direct financial or legal risk, or for immediate urgency. Effort is not part of the score. The schema has no effort field, and this plan does not add one.

## Problem and use cases

`priorityScore` is written once, usually by an agent on `create_card` or `bulk_update_priorities`, and nothing in the repo changes it after that. `scanDueCards` emits `card.due_soon` and `card.overdue`. It does not rescore. A card due many weeks out keeps the number it was given on the day it was created.

Worked example: a firm card (`dueFirm: true`) is given floor `30` when `daysUntil` is `86` (about twelve weeks). That `30` already reflects "financial, but not soon." Under today's code it is still `30` the day before it is due. The ramp below leaves it at `30` until eight weeks out, then raises it, and reaches `100` when it is due tomorrow.

- **Firm financial card, floor 30.** Stays `30` while it is more than eight weeks out. Crosses `60` at `21` days. Reads `100` when `daysUntil` is `1`, `0`, or negative.
- **The same floor on a soft due.** Stays `30` until four weeks out. Still `55` the day before it is due. Crosses `60` on the due date (`65`). Each overdue day adds `5`, so it reads `70` one day late and `100` after seven days late.
- **No due date.** The floor is the score. Nothing is added.
- **Agent freeze.** `priorityEscalation: "locked"` keeps the read-back score equal to the floor on every day.
- **Next occurrence of a repeating card.** The existing reset clears the floor and the reason. The new occurrence does not inherit the old ramp. It climbs only after a new floor is set.
- **Open-ended cards with no floor.** `priorityScore: null` stays unscored. The ramp does not invent a number.

## Locked Design Decisions

1. **The stored number is the floor. The effective score is computed.** `cards/{cardId}.priorityScore` keeps today's meaning on disk: the creator's `0–100` or `null`. Reads compute the effective score. Nothing writes that effective score back onto the document.
   - A cron that stored the effective score would bump `updatedAt` on every pass, fight `ifUpdatedAt`, and fill the activity log. List and snapshot already load the visible cards and sort in memory (`compareTodoCards` in `packages/shared/src/utils/cardOrder.ts`). The Firestore composite on `priorityScore` is not used as a `orderBy`. Leave that index alone. A later query that `orderBy`s `priorityScore` would be ordering by the floor.
   - `priorityReason` stays the creator's text. The ramp does not edit it.
   - New stored fields, both optional on old documents:
     - `priorityEscalation`: `'auto'` or `'locked'`. Missing means `'auto'`.
     - `priorityEscalatedNotifiedAt`: ISO timestamp or `null`. Same role as `dueSoonNotifiedAt`. Missing means `null`.
   - `priorityBaseScore` is a response field, not a second stored number. It echoes the stored floor so a client can show both. Writing it is how a client sets the floor without touching the effective score (decision 5).

2. **One shared function owns the ramp.** Add `computeEffectivePriority` in `packages/shared/src/utils/priority.ts` and export it from `packages/shared/src/index.ts`. Inputs are the floor, `due`, `dueFirm`, `dueHasTime`, `priorityEscalation`, `now`, and the household IANA timezone. Output is `{ priorityScore, priorityBaseScore, priorityEscalation, priorityEscalationReason }`.
   - `daysUntil` is the whole calendar-day gap in `HOUSEHOLD_TIMEZONE` from today's calendar date to `extractDueCalendarDate(due, dueHasTime, tz)`. Tomorrow is `1`. Today is `0`. Yesterday is `-1`. It is not a count of 24-hour periods, so a DST shift cannot move the ramp by a day. Date-only dues and timed dues on the same local calendar date share a step. Recurrence `timezone` is not used.
   - `done` and `archived` cards do not ramp. Effective score equals the floor, and the reason is `null`. The scanner already skips them.
   - No `due`, or a `null` floor: effective score is the floor (`null` stays `null`), reason is `null`.
   - `'locked'`: effective score equals the floor, reason is `null`.
   - Otherwise the bonus comes from the knots below. Interpolate linearly between the surrounding knots and round with `Math.round` (every bonus is `>= 0`). From the last knot through the due date (`daysUntil` `0`), use that knot's bonus. Effective score is `min(100, floor + bonus)`. The bonus never goes below `0`, so the effective score never sits under the floor. When `daysUntil` is negative, add `OVERDUE_PRIORITY_BONUS_PER_DAY` (`5`) for each calendar day overdue, then apply the same cap. That overdue slope is the 2026-12-09 decision. The knot tables themselves are unchanged.

   Firm knots (`daysUntil` → bonus). `dueFirm: true` is the existing "real consequences if missed" flag from `CardSchema`.

   | `daysUntil` | Bonus |
   | ---: | ---: |
   | `56` or more | `0` |
   | `28` | `20` |
   | `14` | `40` |
   | `2` | `60` |
   | `1`, and the due date (`0`) | `70` |

   Soft knots:

   | `daysUntil` | Bonus |
   | ---: | ---: |
   | `28` or more | `0` |
   | `7` | `15` |
   | `1` | `25` |
   | `0` (the due date) | `35` |

   Overdue, both curves: the due-date bonus plus `5` per calendar day past the due date, then cap the score at `100`.

   Worked example, floor `30`, firm: `86` days → `30`; `56` → `30`; `42` → `40`; `28` → `50`; `22` → `59`; `21` → `60`; `14` → `70`; `7` → `82`; `2` → `90`; `1` and `0` → `100`. A firm floor of `30` is already at the cap on the due date, so it stays `100` while overdue. The same floor, soft: `86` and `28` → `30`; `14` → `40`; `7` → `45`; `1` → `55`; `0` → `65`; one day overdue → `70`; seven days overdue → `100`.

3. **The reason string is computed next to the score.** `priorityEscalationReason` is `null` when the applied bonus is `0`, the floor is `null`, the card is locked, or the card is done or archived. Otherwise:

   - `Firm due in 21 days (+30)` / `Soft due in 7 days (+15)` when `daysUntil > 1`
   - `Firm due tomorrow (+70)` / `Soft due tomorrow (+25)` when `daysUntil === 1`
   - `Firm due today (+70)` / `Soft due today (+35)` when `daysUntil === 0`
   - `Firm overdue by 1 day (+75)` / `Soft overdue by 3 days (+50)` when `daysUntil < 0` (`1 day` when the gap is one, `N days` otherwise). Those two examples use floors the raw bonus still fits under (`10` firm, `30` soft). A firm floor of `30` one day overdue is already capped: `Firm overdue by 1 day (+70) · capped at 100`.

   The number in parentheses is the applied bonus, `effective - floor`, not the raw knot bonus. When the raw bonus would pass `100`, append ` · capped at 100`. A firm floor of `50` due tomorrow reads `100` with reason `Firm due tomorrow (+50) · capped at 100`.

4. **Reads project the effective score onto `priorityScore`.** Every public card (`toPublicCard`, `toCompactCard`, search hits, schedule embeds, snapshot rows) is passed through the helper before it leaves the handler. `get_card`, `list_cards`, `search_cards`, `get_workspace_snapshot`, and `list_recurring_cards` all do this. A client that sorts on `priorityScore` then sees the ramp.
   - The desktop board refetches cards with `sort: 'priority'` and sorts To-Do again with `compareTodoCards` in `apps/web/src/pages/KanbanBoardPage.tsx`. That comparator reads `priorityScore`. The wire value has to be the effective score or the board keeps the floor.
   - The open board does not recompute the ramp in the browser. The next cards query shows the new day. This plan adds no midnight timer.
   - `priorityBaseScore`, `priorityEscalation`, and `priorityEscalationReason` are on both the full card and the compact card. Compact is the default MCP snapshot, and an agent has to see the floor without calling `get_card`.
   - `generatedAt` on the snapshot is the `now` the scores were computed with. Two readers in the same minute get the same number. The clock is the server clock and `HOUSEHOLD_TIMEZONE`, not the browser zone.

5. **Writes still set the floor. A lock is how an override sticks.**
   - `priorityScore` on `POST /api/cards`, `PATCH /api/cards/:id`, and `PATCH /api/cards/priorities` still writes the stored floor, including `null`, except when that number is the current effective score and it differs from the stored floor. That echo leaves the floor in place (2026-12-11). Any other number, including `null`, is a new floor. That keeps today's agent callers working when they send an explicit floor.
   - `priorityBaseScore` on those same bodies also writes the floor. When both are present, `priorityBaseScore` wins. This is the field a client should send when it is holding a read model, because the read model's `priorityScore` is the effective score.
   - Omitting both leaves the floor alone.
   - `priorityEscalation` is optional on create, update, and each bulk-priority item. `'locked'` freezes the score. `'auto'` resumes the ramp. Omitting it on a floor write leaves the current mode in place (`'auto'` when the field was absent).
   - Sending the same floor again does not clear `priorityEscalatedNotifiedAt`. Changing the floor to a different number, or to `null`, does. So does flipping `priorityEscalation`, changing `due` (including a checklist-driven due change in `apps/api/src/handlers/checklists.ts`), and the recurring reset. A nightly `bulk_update_priorities` that rewrites the same numbers does not re-arm the webhook.
   - `request_card_rescore` and bulk `rescoreRequested` keep clearing the floor and `priorityReason`. They also clear the lock (store nothing, which reads as `'auto'`) and `priorityEscalatedNotifiedAt`.
   - Humans still have no numeric score field. `docs/PRD.md` keeps agents as the writers of the number. Human ordering tools stay `pinned` and `sortOrder`, and they already outrank the score (decision 7). Request AI Rescore stays the human "score this again" action.
   - Activity for a floor write stays `card.prioritized` with a diff of the stored floor and reason. The ramp writes no activity row. `formatActivitySummary` does not need a new action.

6. **The webhook is the only scheduled write, and it extends `scanDueCards`.** Effective scores are not persisted. `apps/api/src/index.ts` already runs `scanDueCards` every 15 minutes and `dailyMaintenance` once a day (`0 8 * * *`, no `timeZone` field). The daily job is too coarse for a threshold that flips on a calendar day, and a new scheduler would be a new cloud primitive. The 15-minute function already loads non-archived cards with `due > ''`.
   - After the existing due-soon / overdue pass, walk that same snapshot again. The check does not belong only in the not-yet-overdue branch: an awake overdue card is eligible. Skip when the floor is `null`, the mode is `'locked'`, the card is deferred (`deferUntil` still in the future), or `priorityEscalatedNotifiedAt` is set. Skip when the floor is already `>= 60`. Emit only when the time bonus is what crossed the line: floor `< 60` and effective score `>= 60`.
   - The write matches `dueSoonNotifiedAt`: set `priorityEscalatedNotifiedAt` only. Do not change `updatedAt`, `lastTouchedAt`, `priorityScore`, or `priorityReason`. Re-read inside the transaction. If the due, floor, or mode no longer qualifies, write nothing.
   - Threshold constant: `PRIORITY_ESCALATION_THRESHOLD = 60`, shared with the helper's tests. The payload includes `threshold: 60`.
   - One event per due cycle. The flag stays set until decision 5 clears it. Crossing `80`, becoming overdue, or sitting at `100` does not send another one. `card.due_soon` (two days) and `card.overdue` stay as they are. A firm floor of `30` is notified at `21` days, then still gets `card.due_soon` inside two days. Those are different signals.
   - Actor is the existing system actor (`actorType: 'system'`, `userId: 'system'`). Agent floor writes still emit nothing (`buildEventRecord` returns `null` for `actorType === 'agent'`). This event is allowed because the scanner is not an agent.
   - New `EventTypeSchema` value: `card.priority_escalated`. `card.updated` would hit every update subscriber and is the wrong filter. `card.due_soon` does not cover a cross at `21` days. Existing subscriptions store an explicit `eventTypes` list and will not receive the new type until that list includes it. Do not backfill filters. Settings already renders `EventTypeSchema.options`, so the new checkbox shows up on the next web deploy. `GET /api/events?type=card.priority_escalated` works for polling.
   - Payload on top of the standard card fields from `buildEventRecord`: `priorityBaseScore`, `priorityScore` (effective), `priorityEscalationReason`, `threshold`. No push template. `buildPushPlanForEvent` returns `null` for a type with no entry, so Home Screen push does not fire. Assignees already get push for due soon and overdue.
   - Subscriber note, in the MCP text and the PRD: this event means the ramp crossed `60`. It is not a request to write a new floor. Writing a different floor below `60` while the effective score is still at or above `60` clears the flag and arms one more event.

7. **Sort and snapshot use the effective score only where they already use `priorityScore`.**
   - **Overridden 2026-12-07.** Michael decided manual `sortOrder` is ignored in To-Do. Pins come first, then `priorityScore`. The rest of this decision is the earlier draft and is not the current To-Do rule. See `docs/features/completed/todo-column-priority-sort.md`.
   - To-Do order stays `pinned DESC`, non-null `sortOrder ASC`, `priorityScore DESC`, `due ASC`, `createdAt ASC`, `id ASC`. The score slot is the effective score. Pinned cards stay above unpinned cards. A card with a manual `sortOrder` stays in that slot while the number climbs. This plan does not clear `sortOrder`.
   - Doing and Blocked stay on `compareOrderedColumnCards` (manual order, then `updatedAt`). Their badges change. Their column order does not, except `list_cards` with `sort=priority`, which already sorts every status through `compareTodoCards`.
   - `get_workspace_snapshot` builds `cards` as To-Do (effective `compareTodoCards`), then Doing, then Blocked (`updatedAt`). Only the To-Do prefix reorders. Doing cards remain after every To-Do card. `deferredCards` stays sorted by `deferUntil`. Each deferred row still carries the effective `priorityScore`, so an agent can see the climb before the card wakes.
   - Snoozed board order stays `compareSnoozedCards`. Done stays on the existing done comparator.

8. **Snooze, auto-defer, and recurring reset.**
   - While `deferUntil` is in the future, the card is off the default To-Do list, same as today. The read model still shows the climbed score. The scanner does not emit `card.priority_escalated` until the card is awake, matching the `card.due_soon` skip. `card.overdue` still fires while snoozed. A card that crosses `60` during the snooze emits once on the first scan after wake, in the same run that emits `card.unsnoozed` when that wake happens inside `runDueScanner` (wake runs first, then the due query).
   - `autoDefer` / `leadDays` only hide the card. They do not change the ramp. A card that wakes inside the window with a floor already under `60` and an effective score already at or above `60` gets one event on wake.
   - Recurring completion that resets (`completeCardHandler` and `planBulkCompletion`) already sets `priorityScore` and `priorityReason` to `null` and clears `dueSoonNotifiedAt` / `overdueNotifiedAt`. Also clear `priorityEscalation` and `priorityEscalatedNotifiedAt` there. The next occurrence starts unscored. The ramp applies only after a new floor is written. Do not copy the previous floor forward.
   - A completion that does not reset (a one-off card, status left `done`) keeps the floor, the lock, and the flag. The scanner skips `done`, so the flag does not matter until the card is open again. Reopening does not clear the flag. The same due does not notify a second time.
   - `followUpAt` and `checkBackAt` do not feed the ramp. They already have `card.follow_up_due` and `card.check_back_due`.

9. **No migration.** Old documents have no `priorityEscalation` or `priorityEscalatedNotifiedAt`. `CardSchema` defaults them to `'auto'` and `null`. `parseStoredCard` must keep accepting today's cards. Do not backfill, and do not run a script that rewrites floors. The first read after deploy is what starts showing the ramp.
   - First `scanDueCards` after deploy emits `card.priority_escalated` for every open, non-deferred, unlocked card whose floor is under `60` and whose effective score is already at or above `60`. That is the catch-up. See Review defaults.
   - Seed card `card-seed-1` ("Schedule annual HVAC tune-up") is firm, floor `90`, due tomorrow. Reads return `100`. It does not emit, because the floor is already `>= 60`. Tests that assert a read-back of `90` on that card, or on any other seeded card inside the ramp, have to expect the effective score. The stored floor stays `90`.

## Edge cases

- **DST.** Spring-forward and fall-back do not change `daysUntil`, because both sides are calendar dates in `HOUSEHOLD_TIMEZONE`. A date-only due still becomes overdue at `23:59:59` local via `resolveEffectiveDueInstant`. The ramp uses the calendar date, so the score reaches the final knot on the due date even though the overdue instant is the end of that day.
- **Checklist dates.** An empty card due becomes the earliest open item date (`dueHasTime` false). A firm due stays put. A due set on the card stays put unless it already matches that earliest item date. The ramp follows the card due that remains. Checking off the last dated item clears a rollup-owned due, the score falls back to the floor, and the due-change path clears `priorityEscalatedNotifiedAt`. A later due can notify again.
- **Overdue climb (replaces the plateau, 2026-12-09).** Past the due date the bonus keeps growing by 5 points per calendar day until the score hits 100. A firm floor of `30` is already `100` on the due date, so it stays `100` while overdue. A soft floor of `30` is `65` on the due date, `70` one day overdue, and `100` at seven days overdue. No second webhook.
- **Cap.** A firm floor of `80` due tomorrow is `100`, not `150`. Reason uses the applied `+20` and the capped suffix. No webhook, because the floor was already `>= 60`.
- **`dueFirm` flip.** Turning a soft floor of `30` that is one day overdue into a firm card moves the score from `70` to `100` on the next read. The flag is not cleared by `dueFirm` alone. If the soft card had not yet notified, the next scan emits. If it had, it does not emit again for this due.
- **Echo.** A client that writes the read-back `priorityScore` (`70`) without `priorityBaseScore` does not store `70` as the new floor when `70` is the current effective score. The floor stays. Send `priorityBaseScore` to set the floor, including when the new floor should be that effective number. Decision 5, as updated 2026-12-11, is the rule. The tool description says this in one sentence.
- **Doing and Blocked.** The badge can read `82` while the column order stays put. To-Do is the column that reorders.
- **Manual order.** A To-Do card with `sortOrder` set does not bubble when the score crosses `60`. Pin still wins over both.
- **No floor.** Unscored stays unscored with or without a due. The scanner skips it.
- **Locked and high.** A locked floor of `95` reads `95` on the due date. No webhook.
- **Bulk.** One `bulk_update_priorities` call can mix floor changes and locks. Same-number rewrites do not clear the flag. A card the caller cannot see is still `404` on a single-card route and still rejected inside the bulk handler the way priorities are rejected today. The scanner does not leak invisible cards: the event's `visibleToUserIds` is the card's.
- **Idempotent replay.** Floor writes keep the existing idempotency behavior. The scanner is not an HTTP write. A second scan finds the flag set and emits nothing.

## API and MCP

No new tools. REST bodies gain optional fields. Update the description strings in `apps/api/src/mcp/server.ts`.

- `create_card` / `update_card`: `priorityScore` sets the floor (`0–100` or `null`), same as today, except an echoed effective score (the read-back number, different from the stored floor, sent without `priorityBaseScore`) leaves the floor in place. Optional `priorityBaseScore` sets the floor and wins when both are sent. Optional `priorityEscalation` is `'auto'` or `'locked'`. The description says the stored number is the floor, time is added on top, how to lock it, and that writing the returned `priorityScore` back does not raise the floor. Agent creates still do not emit a scoring webhook. The sentence that tells agents to set a score on create stays, and it names the floor.
- `bulk_update_priorities`: each item gains optional `priorityBaseScore` and `priorityEscalation`. `priorityScore` remains required on the item, as today, and remains the floor, with the same echo exception as `update_card`. When `priorityBaseScore` is also set, it wins.
- `request_card_rescore`: description notes that the lock and the escalation flag clear along with the floor and reason. Human callers still emit `card.rescore_requested`. Agent callers still emit nothing.
- `get_card`, `list_cards`, `search_cards`, `get_workspace_snapshot`, `list_recurring_cards`: each card gains `priorityBaseScore`, `priorityEscalation`, and `priorityEscalationReason`. `priorityScore` is the effective score. Snapshot To-Do order uses it. `deferredCards` keep defer order.
- `GET /api/events` and webhook filters accept `card.priority_escalated`.

`update_card` stays `.strict()`. Unknown keys are still `400` / MCP `-32602`.

## UI

The badge already renders `card.priorityScore` (`CardRow`, `CardDetailPage`, `DesktopCardPanel`) and colors it at `>= 50` and `>= 80`. That number becomes the effective score with no new color rule.

- When `priorityEscalationReason` is non-null, show it under the creator's `priorityReason` on the card row (one line, clamped), on Card Detail, and in the desktop panel. The creator reason is unchanged. Example under a row: the stored reason, then `Firm due in 21 days (+30)`.
- When the effective score differs from `priorityBaseScore`, the badge `aria-label` includes both. `Priority score 60, base 30. Firm due in 21 days (+30).`
- When `priorityEscalation` is `'locked'`, the badge label says the score is locked, and there is no ramp line.
- No new control for typing a number, and no new control for the lock. Agents set the lock through the API. Humans still pin, snooze, and request a rescore.
- To-Do order follows the effective score except where pin or `sortOrder` already wins. Doing, Blocked, Snoozed, and Done do not change their comparators.

## Acceptance criteria

- [ ] A firm card with floor `30` and `daysUntil` `86` reads `priorityScore` `30`, `priorityBaseScore` `30`, and `priorityEscalationReason` `null`. The stored document's `priorityScore` is still `30`.
- [ ] The same card reads `60` at `21` days (`Firm due in 21 days (+30)`), `100` at `1` day, and `100` when overdue. A soft floor of `30` reads `55` at `1` day, `65` on the due date, and `70` one day overdue.
- [ ] A missing `due`, a `null` floor, a done card, and an archived card read the floor with a null reason.
- [ ] `priorityEscalation: "locked"` reads the floor on a due date that would otherwise add a bonus. Unlocking resumes the ramp.
- [ ] `POST` and `PATCH` with `priorityScore` store that number as the floor. Sending `priorityBaseScore` and a different `priorityScore` stores `priorityBaseScore`. Writing the same floor does not clear `priorityEscalatedNotifiedAt`. Changing the floor, the due, or the mode does.
- [ ] To-Do order uses the effective score after pin and `sortOrder`. A card with `sortOrder` set does not move when the score crosses `60`. Doing and Blocked order is unchanged. Snapshot `deferredCards` stay in `deferUntil` order and still show the effective score.
- [ ] Recurring reset clears the floor, the reason, the lock, and `priorityEscalatedNotifiedAt`. The next occurrence reads `null` until a new floor is set. A one-off complete keeps the floor.
- [ ] Snoozed and auto-deferred cards do not emit `card.priority_escalated`. The first scan after wake emits once when the floor is under `60` and the effective score is at or above `60`.
- [ ] The scanner sets only `priorityEscalatedNotifiedAt` and emits `card.priority_escalated` with the system actor. `updatedAt` and `lastTouchedAt` stay put. A second scan emits nothing. A floor already `>= 60` emits nothing. Agent floor writes emit no event. No push is sent.
- [ ] A subscription that does not list `card.priority_escalated` does not receive it. One that does, receives one delivery for the crossing.
- [ ] Hidden cards still `404`. The event's `visibleToUserIds` is the card's.
- [ ] The row, Card Detail, and the desktop panel show the effective badge and the ramp sentence when the bonus is non-zero. Locked cards show a locked label and no ramp sentence.

## Test plan

Shared (`packages/shared/src/__tests__/priority.test.ts`, plus `schemas.test.ts` for the new event type and the defaulted fields):

- An old card object with no `priorityEscalation` and no `priorityEscalatedNotifiedAt` parses as `'auto'` and `null`.
- Firm and soft tables for floor `30` at the days in decision 2, including `22` → `59` and `21` → `60`.
- Floor `50` firm, due tomorrow: effective `100`, reason ends with `capped at 100`, applied bonus `50`.
- Floor `null`, no due, locked, `done`, and `archived` add nothing.
- Calendar-day gap in `America/New_York` across the spring-forward and fall-back fixtures already used in `packages/shared/src/__tests__/dates.test.ts`. A date-only due and a timed due on that calendar date return the same bonus.
- `daysUntil` `0` uses the final knot and the due-today wording. `daysUntil` `-1` and `-3` add 5 points per overdue day on top of that knot and use the overdue wording, with `1 day` singular.

API (emulator):

- `apps/api/tests/cards.test.ts`: create and update store the floor, honor `priorityBaseScore` over `priorityScore`, and return the effective score for a due inside the ramp. A far due (`daysUntil` `86`) round-trips `30`. `PATCH` with `priorityEscalatedNotifiedAt` is `400`. Create ignores that key.
- `apps/api/tests/prioritization.test.ts`: bulk priority still requires `priorityScore` as the floor. Same-number rewrite keeps the flag. A changed floor clears it. Rescore clears floor, reason, lock, and flag. Snapshot To-Do order follows the effective score. `card-seed-1` reads `100` with floor `90`.
- `apps/api/tests/comments-recurrence.test.ts`: reset clears the new fields. A card left `done` keeps them.
- `apps/api/tests/jobs.test.ts`: one emit when floor `30` and the due is `21` days out (firm). No emit when locked, snoozed, floor `null`, floor `80`, or the flag is already set. The flag write leaves `updatedAt` alone. Wake-then-emit for a card that crossed `60` while deferred. `DueScannerResult` includes `priorityEscalatedEmitted`.
- `apps/api/tests/events.test.ts` and `apps/api/tests/webhooks.test.ts`: the new type is delivered only to a subscription that lists it. Payload carries the floor, the effective score, the reason, and `threshold: 60`. Agent actor still produces no event on a floor write.
- `apps/api/tests/push.test.ts`: `card.priority_escalated` builds no push plan.
- `apps/api/tests/mcp.test.ts`: tool round trip for the new fields. Tool count stays the same.
- `apps/api/tests/checklists-search.test.ts`: a checklist-driven due change clears the flag, and search hits return the effective score.

Web (`apps/web` tests around the badge and activity copy):

- The ramp sentence renders when the reason is set, and it does not replace `priorityReason`.
- Locked label, and the `aria-label` that includes the base.
- A To-Do list with a manual `sortOrder` stays put when `priorityScore` jumps.

## Review defaults (change these before a build go-ahead if they are wrong)

- Firm terminal bonus is `+70`, so a firm floor of `30` reads `100` the day before it is due. `dueFirm` is "real consequences if missed," which is wider than "direct financial or legal risk." The knot table is the proposal that matches the worked example. A smaller firm bonus is the first open question.
- The first scan after deploy emits for every card that already qualifies. It does not silently stamp the flag.
- A manual `sortOrder` is left in place when the score crosses `60`.
- No Home Screen push for `card.priority_escalated`.
- A write of the read-back `priorityScore` is not a new floor when it equals the current effective score and differs from the stored floor. The API does not reject it. `priorityBaseScore` sets the floor. Decided 2026-12-11.
- Tool text tells agents the stored number is a floor and that time is added on top. Existing floors are not rewritten. A floor of `30` that was chosen because the due was twelve weeks out still climbs from `30`. It does not jump to a guessed "real" stakes number.
- Reopening a done card does not clear `priorityEscalatedNotifiedAt`.
- `followUpAt` and `checkBackAt` do not move the score.

## Open questions

- **How hard should a firm due climb?** The owner's `100` is "due tomorrow, and missing it has direct financial consequences." `dueFirm` is the only stored stand-in for that, and it is currently any hard due. With `+70`, every firm floor of `30` or more reads `100` on the day before it is due, including a firm social commitment. Alternative: cap the firm bonus lower (for example `+40`, so floor `30` reads `70` tomorrow) and let only a high floor reach `100`. This plan uses `+70` so the worked example reaches `100`.
- **Should the first production scan notify cards that are already over the line?** The default is yes, once each. The alternative is a one-time stamp of `priorityEscalatedNotifiedAt` on cards that are already overdue, with no event, so only future crossings notify. Cards that are not yet overdue and already qualify would still emit.
- **Should a climbed score clear manual To-Do order?** Answered 2026-12-07: Michael decided manual `sortOrder` is ignored in To-Do, which overrides decision 7. A saved drag position does not keep a card in place. The rest of this paragraph is the earlier draft. Today a drag sets `sortOrder`, and that beats `priorityScore`. Leaving it means a card someone placed by hand will not surface when it becomes urgent. Clearing `sortOrder` when the effective score crosses `60` would let it rejoin score order, and would also undo a deliberate placement.
- **Should assignees get a push when the score crosses `60`?** The default is webhook only. Push at `21` days would be a new notification beside the existing due-soon and overdue pushes. Adding it means a new entry in `PUSH_EVENT_TEMPLATES` and a copy line that does not include the comment or the reason text beyond a short label.
- **Should the API reject an echoed effective score?** Decided 2026-12-11: do not reject it. Ignore that echoed number so the floor does not ratchet, and let `priorityBaseScore` win when both are sent. A different `priorityScore` is still a new floor, so current agents that send an explicit floor keep working.

## Out of scope

An effort field, a per-card curve, persisting the effective score, a new Cloud Scheduler job, a new Firestore index, a new secret, Home Screen push, backfilling webhook filters, rewriting existing floors, carrying a floor onto the next recurring occurrence, escalating from `followUpAt` or `checkBackAt`, a human numeric editor, an activity row for the automatic climb, and emitting `card.updated` when the computed score changes.

## Phases & Validation Gates

### Phase 1: Shared ramp and schema defaults

**Changes:**

- [x] Add `priorityEscalation` and `priorityEscalatedNotifiedAt` to `CardSchema` with the defaults in decision 1. Add the response fields to `PublicCard` projection types and `CompactCardSchema`. Add optional `priorityBaseScore` and `priorityEscalation` to the create, update, and `BulkPriorityUpdateItemSchema` inputs. Leave `priorityEscalatedNotifiedAt` off those inputs. `UpdateCardInputSchema` is `.strict()`, so a client that sends the flag gets `400`. Create drops keys that are not on `CreateCardInputSchema`.
- [ ] Add `'card.priority_escalated'` to `EventTypeSchema` with the scanner in Phase 4. This phase does not add the event type.
- [x] Add `computeEffectivePriority` and `PRIORITY_ESCALATION_THRESHOLD`.
- [x] Lock the shared cases in the Test plan.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm -r typecheck`
- Expected result: exit code `0`.
- If it fails: a `Card` literal is missing a field that should be optional. Stored documents without the new keys must still parse. A `daysUntil` computed from UTC midnight instead of the household calendar date will fail the DST case.

### Phase 2: Read projection and sort

**Changes:**

- [x] Project the helper in the public-card mappers used by get, list, search, snapshot, and recurring list. Pass `now` and `HOUSEHOLD_TIMEZONE`. Sort To-Do and `sort=priority` on the projected score.
- [x] Cover the read and snapshot order cases, including `card-seed-1` reading `100`.

**Validation Gate 2:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:cards && pnpm --filter @agent-kanban/api test:prioritization && pnpm --filter @agent-kanban/api test:checklists-search"`
- Expected result: exit code `0`.
- If it fails: a round-trip expected the stored floor on a card whose due is inside the ramp. Assert the effective score, or set `priorityEscalation` to `'locked'` when the test is about the stored number.

### Phase 3: Floor writes, flag resets, recurring reset

**Changes:**

- [x] Apply decision 5 in `apps/api/src/handlers/cards.ts`, `apps/api/src/handlers/priorities.ts`, and the checklist due path in `apps/api/src/handlers/checklists.ts`. An echoed effective score does not raise the floor (2026-12-11).
- [x] Clear the lock and `priorityEscalatedNotifiedAt` in both recurring reset copies (`completeCardHandler` and `planBulkCompletion`).
- [x] Cover update, bulk, rescore, and recurrence cases.

**Validation Gate 3:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:cards && pnpm --filter @agent-kanban/api test:prioritization && pnpm --filter @agent-kanban/api test:bulk && pnpm --filter @agent-kanban/api test:comments-recurrence"`
- Expected result: exit code `0`.
- If it fails: a recurring reset that leaves `priorityEscalation: "locked"` on the next occurrence means the clear was applied in only one of the two reset paths.

### Phase 4: Scanner event and MCP text

**Changes:**

- [ ] Emit `card.priority_escalated` from `runDueScanner` under decision 6. Add `priorityEscalatedEmitted` to `DueScannerResult`.
- [ ] Update the MCP description strings listed under API and MCP. Do not add a tool.
- [ ] Cover jobs, events, webhooks, push, and MCP.

**Validation Gate 4:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:jobs && pnpm --filter @agent-kanban/api test:events && pnpm --filter @agent-kanban/api test:webhooks && pnpm --filter @agent-kanban/api test:push && pnpm --filter @agent-kanban/api test:mcp"`
- Expected result: exit code `0`.
- If it fails: the MCP inventory test expects a new tool. This feature adds fields and a description sentence to tools that already exist. A push test that fails wants a template. This event has none.

### Phase 5: `[HUMAN]` Deploy-and-verify the scanner

This phase changes the existing `scanDueCards` function (`onSchedule` every 15 minutes in `apps/api/src/index.ts`). It does not add a Cloud Scheduler job, a Firestore index, a secret, or an IAM role. `due > ''` on non-archived cards is the query the function already runs. Do not start the UI phase until this gate passes.

**Changes:**

- [ ] Deploy functions from the branch that contains Phase 4.
- [ ] On a card created for this check (firm, floor under `60`, due inside the firm ramp, not snoozed), confirm one `card.priority_escalated` delivery to a subscription whose filter lists that type.
- [ ] Confirm a second scanner run does not deliver again, and that the card's `updatedAt` is unchanged.
- [ ] Confirm a subscription that omits the new type gets nothing, and that no push is sent for it.
- [ ] Record the result in `docs/DEPLOYMENT_SETUP.md`: `scanDueCards` also emits `card.priority_escalated`, opt-in, no new index and no new scheduler.

**Validation Gate 5:**

- Command / check: the live function log for `scanDueCards` shows a successful run, and the opted-in subscription received one event whose `priorityScore` is the effective score and whose `priorityBaseScore` is the floor.
- Expected result: one delivery, no `updatedAt` change, no push, no new index build.
- If it fails: a missing-index error means the pass issued a new query. It must reuse the existing due scan. A delivery with no matching subscription means filters were backfilled. They must not be.

### Phase 6: Badge and reason line

**Changes:**

- [ ] Render `priorityEscalationReason`, the base in the badge label, and the locked label, as in UI.
- [ ] Lock the web cases in the Test plan.

**Validation Gate 6:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code `0`.
- If it fails: the row replaced `priorityReason` with the ramp sentence. The creator reason stays, and the ramp sentence is a second line.
- Browser: open a firm card whose floor is `30` and whose due is `21` days out. The badge reads `60`, the creator reason is still there, and the line under it reads `Firm due in 21 days (+30)`. Move the due to `86` days out and reload. The badge reads `30` and the ramp line is gone. Pin the `21`-day card and confirm it stays above an unpinned card with a higher score. Put a manual order on it and confirm it stays in that slot after a reload.

### Final Phase: Documentation

**Changes:**

- [ ] Update the prioritization and scheduled-job sections in `docs/PRD.md`: stored floor, computed score, firm and soft knots, lock, and `card.priority_escalated` as an opt-in event that agents do not emit.
- [ ] Record any gate failure that came from a read-back of the floor, a second scanner event, or a recurring reset that kept the lock.
- [ ] Mark the phase checkboxes in this file and set **Status** to `Complete`. Move this file's row in `docs/IMPLEMENTATION_PLAN.md` from Upcoming to Completed.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test`
- Expected result: exit code `0`. The feature link points at this file, and the PRD names the floor, the firm and soft ramps, and `card.priority_escalated`.
- If it fails: `pnpm hygiene:check` means a fixture picked up a real name, email, or secret-shaped string. Keep the worked example as a floor and a day count. Do not add a household task title or a real due date.

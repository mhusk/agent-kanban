# Implementation Plan: Weekly Factory-Line Analytics

- **Date:** 2026-12-04
- **Status:** Draft
- **Scope:** Shared analytics schemas & pure calculation utilities (`packages/shared`), shared REST (`GET /api/analytics/weekly`) + MCP (`get_weekly_analytics`) handler (`apps/api`), and in-app Analytics dashboard (`AnalyticsPage` + desktop `AnalyticsDialog`, mobile header icon, `Cmd+K` / `g y` navigation) with inline stale-card triage (`apps/web`). No new Firestore composite indexes, no new cron jobs or webhooks, no inline board-card badges, and no new third-party charting libraries. Building waits for explicit go-ahead.

## Goal

Give household humans and AI agents (such as Chief of Staff) a factory-line view of the Kanban board: how many items were completed this week and over the last 8 weeks (split between one-off and recurring work), whether inflow is outpacing outflow, current WIP and column age across `To-Do`, `Doing`, `Blocked`, and `Snoozed`, a drill-down list of cards completed in any selected week, and a prioritized queue of stale/stuck cards with inline Snooze, Move, and Archive triage.

## Locked Design Decisions

1. **Surfaces & Shared Handler:**
   - Expose both an in-app Analytics UI (`apps/web`) and a shared REST endpoint (`GET /api/analytics/weekly`) + MCP tool (`get_weekly_analytics`, increasing MCP tool count from 25 to 26).
   - REST and MCP call the exact same `weeklyAnalyticsHandler` in `apps/api/src/handlers/analytics.ts`, enforcing `visibleToUserIds` contains `auth.ownerUserId` on every card and activity record.

2. **v1 Core Factory-Line Scope:**
   - **Weekly Throughput & Trend:** 8-week stacked bar chart (`oneOffCompleted` + `recurringCompleted`).
   - **Inflow vs. Outflow:** `created` vs. `completed` per week plus net backlog delta (`created - completed`).
   - **Current WIP & Line Health:** Live counts, average age (days), and oldest age (days) for `todo`, `doing`, and `blocked`, plus `snoozed` count and open `overdue` / `dueSoon` counts.
   - **Stale / Stuck Cards Queue:** Ranked bottleneck list with click-to-open and inline **Snooze**, **Move**, and **Archive** triage actions.
   - **Selected-Week Completed Cards:** Drill-down list of cards completed in the selected week (click-to-open).
   - **Deferred from v1:** Lead/cycle time charts, tag/person breakdown charts, inline stale badges on board cards, and scheduled weekly digest webhooks/push notifications.

3. **Calendar Weeks & History:**
   - Weeks use **Monday–Sunday** ISO calendar weeks evaluated in `HOUSEHOLD_TIMEZONE` (DST-aware via Luxon `DateTime`).
   - Default window is `weeks=8` (current week + 7 prior weeks; bounded `1..26`).
   - Optional `weekStart` (`YYYY-MM-DD`, Monday in `HOUSEHOLD_TIMEZONE`) selects which week's completed cards and summary KPIs are inspected; defaults to the current week.

4. **Done & Recurring Accounting:**
   - Count both one-off and recurring completions in total throughput (`totalCompleted = oneOffCompleted + recurringCompleted`), returned split so the UI renders stacked bars and `"N done · X one-off · Y recurring"` with a toggle to hide recurring completions.
   - Completions and creations are derived from the `activity` collection (retained permanently, unlike `events` which prune after 30 days):
     - **Recurring cards:** Every `action === 'card.completed'` entry counts (each completion is preserved even though recurring cards reset in place to `todo`).
     - **Non-recurring cards:** `action === 'card.completed'` OR `(action === 'card.status_changed' || action === 'card.updated')` where `diff.status?.to === 'done' && diff.status?.from !== 'done'`, deduplicated per `(cardId, weekStart)` so accidental `done -> todo -> done` toggles within the same week do not double-count.
     - **Archived cards:** Cards completed within the window that were later archived are resolved by fetching any missing `cardId` documents via batched `db.getAll(...)`, verifying `visibleToUserIds` contains `auth.ownerUserId`.
     - **Inflow (`created`):** Counts `action === 'card.created'` entries within each week bucket.

5. **Stale / Stuck Card Rules (Smart Per-Column Defaults):**
   - Excludes `archived === true`, `status === 'done'`, snoozed cards (`isCardDeferred(card, now)`), and `blocked` cards with a future `followUpAt > now`.
   - `doing`: `enteredStatusAt` older than `doingStaleDays` (default `3` days) -> `staleReason: 'doing_aged'`.
   - `blocked`: when `followUpAt === null` and `enteredStatusAt` older than `blockedNoFollowUpStaleDays` (default `3` days) -> `staleReason: 'blocked_no_follow_up'`; otherwise (no future `followUpAt`) when `enteredStatusAt` older than `blockedStaleDays` (default `5` days) -> `staleReason: 'blocked_aged'`.
   - `todo`: both `enteredStatusAt` and `lastTouchedAt` older than `todoStaleDays` (default `14` days) -> `staleReason: 'todo_untouched'` (AI priority rescoring does not bump `lastTouchedAt`, so nightly scoring does not mask stale `todo` cards).
   - API/MCP accepts optional threshold overrides (`doingStaleDays`, `blockedNoFollowUpStaleDays`, `blockedStaleDays`, `todoStaleDays`), each bounded `1..365`.
   - Sorted by urgency: `doing` stale first, then `blocked` stale, then `todo` stale; within each bucket, oldest `enteredStatusAt` ASC, then `id` ASC.

6. **Scope & Filters:**
   - Default scope: **All visible (Household)**.
   - Filters: `assignedTo` (optional `userId` or `'me'`, resolved to `auth.ownerUserId`) and `tag` (optional case-insensitive normalized tag filter). UI offers a Person selector (`Everyone` / `Me` / household member) and `TagPicker` filter.
   - Person filter semantics:
     - For open WIP and stale cards: `card.assignedUserIds.includes(targetUserId)`.
     - For activity completions and creations: `card.assignedUserIds.includes(targetUserId) || (card.assignedUserIds.length === 0 && activity.actorId === targetUserId)`.

7. **UI Placement, Navigation & Interactivity:**
   - **Desktop (`>= 1024px`, Board view):** `Analytics` button next to `Schedule` in the top header opening a wide `AnalyticsDialog` (`max-w-4xl`, route `/analytics`, preserving board scroll & URL query filters, `Esc` closes).
   - **Mobile (`view === 'list'` or `< 1024px`):** Compact `BarChart3` icon button in the top header bar (min 44×44 touch target) navigating to `/analytics`, keeping the 5 bottom tabs uncrowded.
   - **Keyboard & Command Palette:** `g` then `y` navigation shortcut, `Cmd+K` / `Ctrl+K` `"Go to Analytics"` command, and entry in `ShortcutsHelpModal`.
   - **Inline Stale Triage:** Clicking any stale or completed card opens Card Detail (drawer on desktop board, `/cards/:id` page on mobile/list). Stale cards also provide inline **Snooze**, **Move**, and **Archive** (with Undo toast) buttons reusing `QuickActionPopover` / `bulkUpdateCards`, invalidating `['analytics', 'weekly']` alongside `invalidateCardsAndTags`.
   - **Charts:** Lightweight accessible SVG/Tailwind charts with zero new npm dependencies.

8. **Firestore Indexes & Privacy:**
   - Uses existing composite indexes (`activity`: `visibleToUserIds ARRAY_CONTAINS, createdAt DESC`; `cards`: `visibleToUserIds ARRAY_CONTAINS, archived ASC`). No new index deployment required.
   - All tests, docs, and fixtures use strictly fictional data (`Alex Rivera`, `Sam Rivera`, `America/New_York` / `UTC`).

## Phases & Validation Gates

### Phase 1: Shared schemas & pure analytics calculation helpers (`packages/shared`)

**Changes:**

- [ ] Add `packages/shared/src/schemas/analytics.ts` with Zod schemas and exported types:
  - `WeeklyAnalyticsQuerySchema` (`weeks`, `weekStart`, `assignedTo`, `tag`, `doingStaleDays`, `blockedNoFollowUpStaleDays`, `blockedStaleDays`, `todoStaleDays`).
  - `StaleReasonSchema` (`'doing_aged' | 'blocked_no_follow_up' | 'blocked_aged' | 'todo_untouched'`).
  - `WeeklyTrendBucketSchema` (`weekStart`, `weekEnd`, `label`, `created`, `oneOffCompleted`, `recurringCompleted`, `totalCompleted`, `netDelta`).
  - `WipColumnSummarySchema` (`count`, `avgAgeDays`, `oldestAgeDays`), `WipSummarySchema` (`todo`, `doing`, `blocked`, `snoozed`, `overdue`, `dueSoon`).
  - `StaleCardSummarySchema` & `CompletedCardSummarySchema`, plus `WeeklyAnalyticsResponseSchema`.
- [ ] Add `packages/shared/src/utils/analytics.ts` with pure calculation helpers:
  - `buildMondayWeekBuckets(now, tz, weeks)`: builds ordered Monday–Sunday week ranges using Luxon `DateTime` in `HOUSEHOLD_TIMEZONE`.
  - `resolveAnalyticsWeekKey(isoTimestamp, tz)`: maps any ISO timestamp to its Monday `YYYY-MM-DD` key in `tz`.
  - `classifyStaleCard(card, now, thresholds)`: evaluates per-column stale rules and excludes snoozed and future-`followUpAt` cards.
  - `computeWeeklyAnalytics(...)`: aggregates weekly trend buckets (with `(cardId, weekStart)` deduplication for non-recurring completions), WIP column stats, selected-week completed cards, and sorted stale cards.
- [ ] Export new schemas, types, and utilities from `packages/shared/src/index.ts`.
- [ ] Add `packages/shared/src/__tests__/analytics.test.ts` covering Monday–Sunday boundaries across DST spring-forward/fall-back in `America/New_York`, one-off vs. recurring completion counting and deduplication, `blocked` with/without `followUpAt`, `todo` untouched vs. `lastTouchedAt`, snoozed exclusions, person/tag filtering, and stale sorting order.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm -r typecheck`
- Expected result: exit code `0`.
- If it fails: check Luxon week-boundary math (`weekday` 1 = Monday) or schema optional/default alignment across `packages/shared`.

### Phase 2: Shared API handler, REST route & MCP tool (`apps/api`)

**Changes:**

- [ ] Add `apps/api/src/handlers/analytics.ts` implementing `weeklyAnalyticsHandler(auth, rawInput, deps)`:
  - Queries visible non-archived cards (`visibleToUserIds` array-contains `auth.ownerUserId`, `archived == false`) and visible `activity` entries since `windowStartIso` (`visibleToUserIds` array-contains `auth.ownerUserId`, `createdAt >= windowStartIso`).
  - Resolves any referenced `cardId`s missing from active cards (e.g., archived cards completed during the window) via batched `db.getAll(...)`, verifying `visibleToUserIds.includes(auth.ownerUserId)`.
  - Resolves `'me'` in `assignedTo` to `auth.ownerUserId`, normalizes `tag`, and delegates aggregation to `computeWeeklyAnalytics`.
- [ ] Add `apps/api/src/routes/analytics.ts` (`GET /api/analytics/weekly` calling `weeklyAnalyticsHandler`) and mount it at `/api/analytics` in `apps/api/src/app.ts`.
- [ ] Register MCP tool `get_weekly_analytics` in `apps/api/src/mcp/server.ts` wrapping `weeklyAnalyticsHandler` with `WeeklyAnalyticsQuerySchema`.
- [ ] Add `apps/api/tests/analytics.test.ts` and `"test:analytics": "vitest run tests/analytics.test.ts"` in `apps/api/package.json`; update the MCP tool inventory test in `apps/api/tests/mcp.test.ts` from `25` to `26` tools.
  - Lock visibility isolation (hidden cards and hidden activity never leak into counts or drill-downs), archived completed cards included in week history, recurring multi-completions vs. one-off deduplication, person/tag filters, snoozed & future-`followUpAt` stale exclusions, and REST/MCP output parity.

**Validation Gate 2:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:analytics && pnpm --filter @agent-kanban/api test:mcp"`
- Expected result: exit code `0`.
- If it fails: verify Firestore query filters match existing composite indexes in `firebase/firestore.indexes.json` and ensure batched `getAll` re-checks `visibleToUserIds`.

### Phase 3: Web UI — `AnalyticsPage`, `AnalyticsDialog`, Navigation & Inline Triage (`apps/web`)

**Changes:**

- [ ] Add `fetchWeeklyAnalytics` to `apps/web/src/lib/api.ts` and invalidate `['analytics']` inside `invalidateCardsAndTags` in `apps/web/src/hooks/useFilteredCards.ts` so any card mutation refreshes Analytics automatically.
- [ ] Add `apps/web/src/pages/AnalyticsPage.tsx` (supporting both full-page mobile view and `embedded` desktop dialog mode):
  - Header controls: Person selector (`Everyone`, `Me`, household members), Tag filter (`TagPicker` / tag dropdown), `Hide recurring` toggle, and clickable Week selector.
  - KPI summary cards: Selected Week Done (`N done · X one-off · Y recurring`), Net Backlog (`+ / -`), Active WIP (`To-Do` / `Doing` / `Blocked` + `Snoozed`), and Stale Card Count.
  - Lightweight accessible SVG/Tailwind 8-week chart showing stacked One-off + Recurring completions alongside Inflow (`created`), with clickable week bars to change `weekStart`.
  - WIP & Line Health strip (column counts, average age, oldest age, overdue & due-soon counts).
  - Stale / Stuck Cards Queue grouped/badged by reason (`Doing > 3d`, `Blocked (no follow-up)`, `Blocked > 5d`, `To-Do > 14d`) with click-to-open and inline **Snooze**, **Move**, and **Archive** (with Undo toast) buttons.
  - Selected-Week Completed Cards list with click-to-open and recurring occurrence badges.
- [ ] Add `apps/web/src/components/AnalyticsDialog.tsx` (`max-w-4xl` modal matching `ScheduleDialog` / `SettingsDialog` Escape and board-scroll preservation).
- [ ] Wire navigation into `apps/web/src/components/AppShell.tsx`, `apps/web/src/lib/shortcuts.ts` (`g y` -> `/analytics`), `apps/web/src/components/CommandPalette.tsx` (`"Go to Analytics"`), and `apps/web/src/components/ShortcutsHelpModal.tsx`:
  - Desktop Board header: `Analytics` button next to `Schedule`.
  - Mobile / List header: compact `BarChart3` icon button (`min-h-11 min-w-11`), leaving the 5 bottom tabs untouched.
  - Route `/analytics` opens `AnalyticsDialog` on desktop board and `AnalyticsPage` on mobile/list.
- [ ] Add `apps/web/src/__tests__/analytics.test.tsx` testing chart/KPI rendering, `Hide recurring` toggle, week selection, person/tag filters, inline Snooze/Move/Archive triage + Undo toast, and desktop/mobile navigation.

**Validation Gate 3:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code `0`.
- Browser check: open desktop Board view -> click `Analytics` (and test `g y` and `Cmd+K`), switch weeks, toggle `Hide recurring`, filter by Person and Tag, triage a stale card via inline Snooze/Move/Archive, and verify Undo works and board scroll/filters stay intact; resize to mobile width (`< 1024px`) and verify the header icon opens `/analytics` cleanly with no horizontal overflow.

### Final Phase: Documentation & Full Regression

**Changes:**

- [ ] Update `docs/PRD.md` to document `GET /api/analytics/weekly`, MCP `get_weekly_analytics`, and the Analytics view.
- [ ] Mark all phase checkboxes complete in `docs/features/weekly-analytics.md` and set **Status** to `Complete`.
- [ ] Update the `weekly-analytics.md` entry in `docs/IMPLEMENTATION_PLAN.md` (and move it under `## Completed` -> `### Feature Plans` when finished).

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test` and `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:integration"`
- Expected result: exit code `0` across all checks.
- If it fails: verify no personal names, emails, or secret-shaped literals leaked into tests or docs (`pnpm hygiene:check`), and ensure existing tests pass without weakening assertions.

# Implementation Plan: Webhook Filter Editing & Rescore UX

- **Date:** 2026-11-30
- **Status:** Draft
- **Scope:** Inline editing of webhook filters & routing in Settings (`eventTypes`, `tags`, `statuses`, `mentionedConnectionIds`, `connectionId`), `statuses` parity on Create Webhook, server-checked rescore webhook listener detection (`matchedWebhookCount`), hover/`r` quick confirmation popover with single-card `card.rescore_requested` alignment, and amber "no active webhook" warning banners/toasts with Settings links. No new Firestore indexes, secrets, scheduled jobs, or event types. Implementation waits for explicit go-ahead.

## Goal

Make webhook configuration and AI rescore requests reliable and transparent without deleting subscriptions or guessing whether an agent heard the request:

1. Let users edit `eventTypes`, `tags`, `statuses`, `mentionedConnectionIds`, and owning `connectionId` on existing webhook subscriptions directly in Settings.
2. Add a compact confirmation popover when pressing `r` on a hovered, focused, or selected card (or triggering Rescore from the Command Palette), and route single-card `r` through `POST /api/cards/:id/rescore` so it emits `card.rescore_requested` consistently with Card Detail.
3. Show a clear amber warning with a Settings link (before confirming `r` and after clearing the score on Card Detail, `r`, or the Bulk Action Bar) whenever no active webhook subscription across the card's visible household members matches the rescore event.

## Assumptions & Open Decisions

- **Confirmed — Editable webhook fields:** Inline edit on existing webhooks covers `eventTypes`, `tags`, `statuses`, `mentionedConnectionIds`, and owning `connectionId`. `webhookUrl`, `authType`, and signing `secret` stay fixed (rotate/replace remains delete + create).
- **Confirmed — Create/Edit filter parity & preserved fields:** The Create Webhook form also adds `statuses` checkboxes so Create and Edit share one filter-fields component. Existing API/MCP-only filters (`assignedUserIds`, `mentionedUserIds`) already stored on a subscription are preserved untouched when saving from Settings.
- **Confirmed — Inline edit UX in Settings:** Fold the existing always-open `AgentConnectionOwnerChoices` + `Save connection` controls on each subscription row into an inline `Edit` mode (`Pencil` icon, `Save` / `Cancel`, `Esc` cancels via `nextSettingsEscapeAction`), matching the existing Agent Connections inline-edit pattern in `apps/web/src/pages/SettingsPage.tsx`.
- **Confirmed — `r` confirmation UX:** Compact `<dialog>` popover (matching `QuickActionPopover`) showing the target card title (or `"N selected cards"`), where `Enter` confirms and `Esc` cancels. The **Request AI Rescore** button on `CardDetailPage.tsx` stays one-click (no confirm modal).
- **Confirmed — Single-card vs. multi-select `r`:** Single-card `r` calls `POST /api/cards/:id/rescore` (emitting `card.rescore_requested`, matching Card Detail); multi-select `r` stays on `PATCH /api/cards/bulk` with `rescoreRequested: true` (emitting one visibility-grouped `cards.bulk_updated` event).
- **Confirmed — Server-checked webhook matching:** Computed across all active subscriptions owned by users in each target card's `visibleToUserIds` using `matchesSubscription` from `apps/api/src/services/webhookDispatcher.ts`. API responses return only a count (`matchedWebhookCount`)—never another household member's webhook URLs, IDs, or filter configs.
- **Confirmed — Warning banner/toast/popover surfaces:**
  - Pre-confirm amber notice inside the `r` confirmation popover (via read-only `POST /api/cards/rescore-preview` accepting `{ cardIds }`) with a Settings link when `matchedWebhookCount === 0`.
  - Post-action amber warning banner on `CardDetailPage.tsx` (instead of the green banner) with a Settings link when `matchedWebhookCount === 0`, and warning toast with an `"Open Settings"` action after `r` or `BulkActionBar` rescore.
- **Confirmed — Non-blocking behavior:** When no active matching webhook exists, confirming or clicking rescore still clears `priorityScore` and `priorityReason` while displaying the amber warning and Settings link.
- **Existing test update note:** `e2e/m6-schedule-nudges.spec.ts` currently asserts `'AI rescore requested. The priority score was cleared.'` with no webhooks configured; Phase 4 updates it to cover both the no-webhook amber warning and the matched-webhook green banner.
- **Public-safe fixtures:** Use only fictional names (`Alex Rivera`, `Sam Rivera`), `example.test` emails, and non-sensitive URLs in tests and docs.

---

## Phases & Validation Gates

### Phase 1: Backend rescore webhook listener detection

**Changes:**

- [ ] Add reusable `countMatchingEventWebhooks(db, events, config)` in `apps/api/src/services/webhookDispatcher.ts` reusing `matchesSubscription` across `visibleToUserIds` chunks (uses the existing `subscriptions` index `ownerUserId ASC, active ASC`).
- [ ] Return `matchedWebhookCount` from `rescoreCardHandler` (`POST /api/cards/:id/rescore`) and `matchedWebhookCount` (when any update sets `rescoreRequested: true`) from `bulkUpdateCardsHandler` (`PATCH /api/cards/bulk`). Agent callers receive `0` since agent writes emit no events.
- [ ] Add read-only `POST /api/cards/rescore-preview` in `apps/api/src/routes/cards.ts` and its handler in `apps/api/src/handlers/cards.ts` accepting `{ cardIds }` (`1..100` IDs), enforcing `assertCardVisible` (`404` on unauthorized IDs), building the synthetic human `card.rescore_requested` (1 card) or `cards.bulk_updated` (`>1` cards) event(s), and returning `{ matchedWebhookCount }`.
- [ ] Add unit and emulator tests in `apps/api/src/__tests__/webhooks.unit.test.ts`, `apps/api/tests/prioritization.test.ts`, and `apps/api/tests/bulk-safety.test.ts` covering: `0` webhooks, matched webhook, tag/status filter mismatch, shared card where another household member owns the webhook, private card isolation, `404` on unauthorized preview card ID, and multi-card `cards.bulk_updated` preview.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/api test && pnpm --filter @agent-kanban/api build && firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:prioritization && pnpm --filter @agent-kanban/api test:bulk && pnpm --filter @agent-kanban/api test:webhooks"`
- Expected result: Exit code `0` with all unit and emulator suites passing.
- If it fails: Unit failures in `webhooks.unit.test.ts` isolate `countMatchingEventWebhooks` / `matchesSubscription`; `404` or count mismatches in emulator tests point to `visibleToUserIds` chunking or `rescore-preview` synthetic event fields (`tags`, `status`, `statuses`, `rescoreRequested`).

---

### Phase 2: Settings — Inline webhook filter editing & Create `statuses` parity

**Changes:**

- [ ] Extract reusable `WebhookFilterFields` component in `apps/web/src/components/WebhookFilterFields.tsx` for `eventTypes`, owning `connectionId`, `tags`, `statuses`, and conditional `mentionedConnectionIds` (shown when `card.commented` is checked).
- [ ] Wire `WebhookFilterFields` into both Create Webhook and a new inline `Edit` mode (`Pencil` icon, `Save` / `Cancel`) per subscription row in `apps/web/src/pages/SettingsPage.tsx`, folding the always-open `AgentConnectionOwnerChoices` + `Save connection` block into Edit mode.
- [ ] Preserve existing `assignedUserIds` / `mentionedUserIds` filters on save, validate `eventTypes.length >= 1`, and strip `mentionedConnectionIds` when `card.commented` is unchecked.
- [ ] Extend `SettingsEscapeState` / `nextSettingsEscapeAction` in `apps/web/src/lib/settingsEscape.ts` with `editingWebhook` → `'cancel-edit-webhook'`.
- [ ] Add unit tests in `apps/web/src/__tests__/settingsEscape.test.ts` and `apps/web/src/__tests__/webhookFilters.test.ts`.

**Validation Gate 2:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: Exit code `0`.
- If it fails: Type errors or test failures in `webhookFilters.test.ts` indicate filter normalization/preservation bugs (e.g., dropping `assignedUserIds`/`mentionedUserIds` or failing to clear `mentionedConnectionIds` when `card.commented` is unchecked).

---

### Phase 3: Rescore confirmation popover, single-card `r` alignment & amber warnings

**Changes:**

- [ ] Update `apps/web/src/lib/api.ts`: return `{ card, matchedWebhookCount }` from `rescoreCard`, return `{ cards, matchedWebhookCount? }` from `bulkUpdateCards`, and add `previewRescoreWebhooks(getAccessToken, cardIds)`.
- [ ] Extend `apps/web/src/components/ToastProvider.tsx` with optional `tone?: 'default' | 'warning'` and optional `action?: { label: string; onClick: () => void }` (e.g., `"Open Settings"`).
- [ ] Add compact `<dialog>` rescore confirmation popover (`apps/web/src/components/RescoreConfirmPopover.tsx` or `kind = 'rescore'` in `QuickActionPopover.tsx`) mounted in `AppShell.tsx` and registered with `useSyncShortcutPopovers`:
  - Opened by the `r` shortcut (`useGlobalShortcuts.ts`) and Command Palette **Rescore** action.
  - Displays target card title (single card) or `"Request AI rescore for N cards?"` (multi-select), calls `previewRescoreWebhooks` on open, and shows an amber pre-confirm warning with a Settings link when `matchedWebhookCount === 0` (confirm button remains enabled).
  - `Enter` confirms, `Esc` cancels.
  - Confirming 1 card calls `rescoreCard` (`POST /api/cards/:id/rescore` → `card.rescore_requested`); confirming `>1` cards calls `bulkUpdateCards` (`PATCH /api/cards/bulk` → `cards.bulk_updated`).
  - Shows standard toast when `matchedWebhookCount > 0`, or warning toast with `"Open Settings"` action when `matchedWebhookCount === 0`.
- [ ] Update `apps/web/src/pages/CardDetailPage.tsx`: keep **Request AI Rescore** one-click; show green banner when `matchedWebhookCount > 0`, or amber warning banner (`"Priority score cleared, but no active webhook is subscribed to rescore events."`) with a Settings link when `matchedWebhookCount === 0`.
- [ ] Update `apps/web/src/components/BulkActionBar.tsx`: show warning banner/toast with Settings link when bulk rescore returns `matchedWebhookCount === 0`.
- [ ] Add unit tests in `apps/web/src/__tests__/shortcuts.test.ts` and popover/banner helper unit tests.

**Validation Gate 3:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: Exit code `0`.
- If it fails: Shortcut or popover state issues usually trace to `useSyncShortcutPopovers` open-state registration (blocking/passing `Esc`) or `rescoreCard` return-type callers expecting `Card` instead of `{ card, matchedWebhookCount }`.

---

### Phase 4: E2E tests & Human-Guided Live Walkthrough

**Changes:**

- [ ] Update `e2e/m6-schedule-nudges.spec.ts` to verify both the no-webhook amber banner (with Settings link) and the matched-webhook green banner on Card Detail.
- [ ] Add Playwright E2E coverage for editing webhook filters in Settings, hovering a card + pressing `r` (`Esc` cancels without clearing score; `Enter` confirms and emits `card.rescore_requested`), and multi-select + pressing `r`.
- [ ] Complete the `[HUMAN]` Live Walkthrough against the deployed app across three discrete areas:
  1. **Settings webhook edit:** Edit an existing webhook's `eventTypes`, `tags`/`statuses`, and owning connection; save and reload to verify persistence.
  2. **Hover + `r` confirm & live webhook delivery:** Hover a card on Board/List, press `r`, verify `Esc` cancels cleanly, press `r` again and `Enter` to confirm, and verify the live webhook endpoint receives `card.rescore_requested`.
  3. **No-webhook amber warnings:** Pause or remove the rescore filter on the webhook, confirm amber warnings + Settings links appear on Card Detail, the `r` confirm popover, and the post-action toast, then re-enable the filter.

**Validation Gate 4:**

- Command / check: `pnpm ci:verify` + live walkthrough checkoff
- Expected result: `pnpm ci:verify` exits `0` and all 3 live walkthrough areas pass against the deployed environment.
- If it fails: Inspect Playwright failures for stale banner text assertions or dialog focus handling, and verify live Cloud Functions deploy + webhook delivery logs before re-checking.

---

### Phase 5: Documentation

**Changes:**

- [ ] Update `docs/PRD.md` and `README.md` with webhook filter editing in Settings, the `r` confirmation popover, single-card `r` → `card.rescore_requested` alignment, and the no-active-webhook rescore warning.
- [ ] Check off completed items in `docs/features/webhook-filter-editing-and-rescore-ux.md` and set **Status** to `Complete`.
- [ ] Move the feature entry in `docs/IMPLEMENTATION_PLAN.md` from `## Upcoming` to `## Completed`.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/api test`
- Expected result: Exit code `0` with clean hygiene, lint, typecheck, and all unit test suites passing.

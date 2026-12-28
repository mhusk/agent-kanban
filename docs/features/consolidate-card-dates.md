# Feature: Consolidate Card Date Fields (`due` + `nextActionAt`)

**Status:** Implemented (`SHARED_VERSION` `0.4.0`)

## Summary

Replaces the four overlapping resurface date fields (`deferUntil`, `followUpAt`, `checkBackAt`, `actionableFrom`) on cards with a single canonical two-date model:

1. **External deadline:** `due` (`dueFirm`, `dueHasTime`) — when something is actually due to the outside world.
2. **Resurface / next action:** `nextActionAt` + `nextActionReason` (`'waiting_on_person' | 'deferred' | 'not_yet_actionable' | 'follow_up'`) — when the card should next come up for attention and why.

Legacy Firestore indexes and `scanDueCards` queries continue to run with zero downtime via single-active-field dual-sync on writes and deterministic legacy derivation on reads.

## Data Model & Schema (`packages/shared`)

- `NextActionReasonSchema`: `'waiting_on_person' | 'deferred' | 'not_yet_actionable' | 'follow_up'`
- **Structured `waitingOn`:** `{ person: string, reason: string | null, since: string | null } | null`
  - Inputs accept `{ person, reason?, since? }`, a plain string (parsed on `" — "` into `{ person, reason }`, empty string clears), or `null`.
  - Legacy string values stored in Firestore parse cleanly to `{ person, reason, since: null }`.
  - On write, `since` defaults to the current ISO timestamp when starting a new wait and is preserved when updating the same person without specifying `since`.
- **Canonical read fields:**
  - `CardSchema` guarantees `nextActionAt` and `nextActionReason` (deriving them deterministically if a legacy document omits `nextActionAt`).
  - `PublicCardSchema` and `CompactCardSchema` expose structured `waitingOn`, `nextActionAt`, `nextActionReason`, and derived `attention`:
    ```ts
    {
      state: 'actionable' | 'waiting' | 'deferred' | 'not_yet_actionable' | 'resurfaced' | 'done' | 'archived',
      resurfaces: string | null,
      overdue: boolean,
      dueSoon: boolean,
    }
    ```
  - `CompactCardSchema` replaces `actionableFrom`, `followUpAt`, and `checkBackAt` with `nextActionAt`, `nextActionReason`, `waitingOn`, and `attention`.

## Zero-Downtime Dual-Sync & Legacy Read Compatibility

- On every card write (`create_card`, `update_card`, `bulk_update_cards`, status changes, archive, complete, recurring reset, and scanner wake-up/release), **only the single matching legacy Firestore field is populated** and the other three are explicitly set to `null`:
  - `'deferred'` ↔ `deferUntil`
  - `'follow_up'` ↔ `followUpAt`
  - `'waiting_on_person'` ↔ `checkBackAt`
  - `'not_yet_actionable'` ↔ `actionableFrom`
  - `null` ↔ all four set to `null`
- When reading a legacy document where `nextActionAt === undefined`, `deriveNextActionFromLegacy()` picks un-notified candidates ahead of an already-notified `checkBackAt`, then tie-breaks deterministically (`deferred` > `follow_up` > `waiting_on_person` > `not_yet_actionable`).
- Existing production Firestore composite indexes (`archived ASC, deferUntil ASC`, `status ASC, followUpAt ASC`, `archived ASC, checkBackAt ASC`) require zero migration downtime.

## Relative Date Inputs & Validation Rules

- Write schemas support relative offsets alongside explicit dates:
  - `dueInDays` (`0..3650`): resolves to a `YYYY-MM-DD` calendar date in `HOUSEHOLD_TIMEZONE` (DST-safe via Luxon). Cannot be combined with `due`.
  - `nextActionInDays` (`0..3650`): resolves to `09:00` local time in `HOUSEHOLD_TIMEZONE`, stored as canonical UTC ISO. Cannot be combined with `nextActionAt` or legacy resurface aliases.
- If `nextActionReason` is omitted when setting `nextActionAt` / `nextActionInDays`, it defaults to:
  1. `'waiting_on_person'` when `waitingOn` is set,
  2. `'follow_up'` when `status === 'blocked'`,
  3. `'deferred'` otherwise.
- `'follow_up'` is rejected with HTTP `400` unless `status === 'blocked'`.
- Conflicting legacy aliases or combining `nextActionAt` with `nextActionInDays` / legacy aliases returns HTTP `400`.

## Non-Blocking Warnings

- Setting `waitingOn` (or clearing `nextActionAt` while `waitingOn` remains set) on an open, non-archived card with no `nextActionAt` **succeeds** and returns:
  ```json
  {
    "warnings": [
      {
        "code": "WAITING_ON_MISSING_NEXT_ACTION",
        "field": "nextActionAt",
        "message": "waitingOn is set without a resurface date. Consider setting nextActionAt or nextActionInDays with nextActionReason=\"waiting_on_person\" so the card comes back for review."
      }
    ]
  }
  ```

## Auto-Clearing Rules

- Transitioning `status` to `'done'` or `archived: true` clears `nextActionAt`, `nextActionReason`, all four legacy resurface fields, `waitingOn`, and `checkBackNotifiedAt`.
- Leaving `status === 'blocked'` clears a `'follow_up'` resurface (and its legacy `followUpAt`).
- Completing a one-off card clears all resurface fields, `waitingOn`, and `checkBackNotifiedAt`; completing a recurring card syncs `nextActionAt`/`nextActionReason` to the computed next `deferUntil` (or clears all if not auto-deferred).
- `scanDueCards` wakes elapsed `'deferred'` cards (`card.unsnoozed`), releases elapsed `'follow_up'` blocked cards to `'todo'` (`card.follow_up_due`), and emits `card.check_back_due` once per cycle with structured `waitingOn` and `nextActionAt`/`nextActionReason` while keeping status unchanged.

## API, MCP & Schedule Surface

- **REST:** Continues accepting deprecated legacy aliases (`deferUntil`, `followUpAt`, `checkBackAt`, `actionableFrom`) and maps them into the canonical model.
- **MCP (`SHARED_VERSION` `0.4.0`):** `create_card`, `update_card`, and `bulk_update_cards` (`McpBulkCardUpdateItemSchema`) expose **only** consolidated fields (`due`, `dueInDays`, `dueFirm`, `dueHasTime`, `nextActionAt`, `nextActionInDays`, `nextActionReason`, `waitingOn`) with fresh Zod schema instances per field (zero `$ref` aliasing) and explicit descriptions.
- **`GET /api/cards/recurring` (`list_recurring_cards`):** Adds `checkBackCards` (non-archived open cards with `nextActionReason === 'waiting_on_person'` and `nextActionAt !== null`), sorted by `nextActionAt` and paged under the existing byte budget.

## Web UI

- **`CardDetailPage`:** Replaces separate `SnoozeSection` and `FollowUpSection` with unified `NextActionSection` (reason radio group, `follow_up` disabled with helper note unless blocked, presets, custom `datetime-local`, `Wake now` / `Clear`, resurfaced badge).
- **`CardDetailsForm`:** Replaces plain-text `Waiting on` + duplicate `Check back` inputs with a structured `Waiting on` fieldset (`Person`, optional `Reason`, `Waiting since` metadata) and a non-blocking inline amber prompt with quick check-back preset buttons when no resurface date is set.
- **`PanelAddOns` / `PanelAddOnForms`:** Removes the separate `Follow-up` side button; the `Schedule` popover now contains three sections: `Due`, `Next action` (including structured `Waiting on` with IME-safe Enter handling and non-blocking inline warning), and `Repeat`.
- **`DesktopCardPanel`:** Shows a formatted `Waiting on` chip and a single resurface chip (highlighted amber when `attention.state === 'resurfaced'`), clicking opens `Schedule`.
- **`ActivePage` & `SchedulePage`:** Read and write via `nextActionAt`/`nextActionReason` and render `check_back` rows on the Upcoming timeline.

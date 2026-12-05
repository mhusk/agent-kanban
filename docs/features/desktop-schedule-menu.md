# Implementation Plan: Desktop Schedule menu

- **Date:** 2026-12-05
- **Status:** Complete
- **Scope:** The add-on column of the desktop board card panel (`PanelAddOns` and the meta chips in `DesktopCardPanel`). No API, schema, or phone-page change. Building waits until asked. This plan does not check off a milestone step.

## Goal

The desktop card side menu lists Dates, Repeat, and Snooze as three buttons. Those three timing controls belong in one **Schedule** button. Opening it shows due date, waiting on, check back, repeat, and snooze in one scrolling popover. Follow-up stays its own button and still appears only when the card is blocked.

## Assumptions & Open Decisions

- **Confirmed — label:** The button and the popover are named Schedule. Due, waiting-on, check-back, cadence, and snooze chips open that same popover.
- **Confirmed — contents:** Due date (including firm and include-time), waiting on, check back, repeat, and snooze. Follow-up stays a separate side button.
- **Confirmed — layout:** One popover with three labeled sections, in order: Due, Repeat, Snooze. The popover scrolls when the sections are taller than the screen.
- **Confirmed — where it appears:** The desktop board slide-over only. `CardDetailPage` keeps its Snooze section and repeat editor.
- **Left unchanged:** Board shortcuts `d` and `h`, the command palette Snooze action, bulk Due / Snooze, analytics inline Snooze, and a drop onto the Snoozed column. Those still open `QuickActionPopover`. Saved fields stay the same: each control still sends `ifUpdatedAt` and only its own fields.
- **Menu order:** Schedule takes the current Dates slot, after Tags and before Checklist. The later Repeat and Snooze buttons are removed. The rest of the column stays Members, Tags, Schedule, Checklist, Attachment, Follow-up (blocked only), Actions.

## Phases & Validation Gates

### Phase 1: One Schedule add-on

**Changes:**

- [x] In `apps/web/src/components/PanelAddOns.tsx`, replace the `dates`, `repeat`, and `snooze` members of `CardAddon` with `schedule`.
- [x] Render one side button, Schedule, in the Dates position. Remove the Repeat and Snooze buttons. Follow-up, Members, Tags, Checklist, Attachment, and Actions stay.
- [x] The Schedule popover title is Schedule. Inside it, stack the existing `DatesPanel`, `RepeatForm`, and `SnoozeForm` under section headings Due, Repeat, and Snooze. Keep each form's field labels and save behavior. Drop the Repeat form's extra visible "Repeat" caption so it does not repeat the section heading; the select keeps `aria-label="Repeat"`.
- [x] Give the popover `max-h-[min(32rem,70vh)] overflow-y-auto` so Due, Repeat, and Snooze stay reachable on a short window. Width stays `w-72`.
- [x] In `apps/web/src/components/DesktopCardPanel.tsx`, the due, waiting-on, check-back, cadence, and snooze chips set the open add-on to `schedule` and show pressed while that popover is open. Chip names stay "Edit due date", "Edit waiting on", "Edit check back", "Edit repeat", and "Edit snooze".
- [x] Add `apps/web/src/__tests__/scheduleMenu.test.tsx` (`@vitest-environment happy-dom`). Render `PanelAddOns` for a To-Do card and a Blocked card.
  - The Add to card nav has one button named Schedule.
  - It has no button named Dates, Repeat, or Snooze.
  - Opening Schedule shows the due-date field, the repeat select, and the snooze-until field in one region named Schedule.
  - A To-Do card has no Follow-up button. A Blocked card still has one.
  - Members, Tags, Checklist, Attachment, and Actions are still present.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0. The new test is the one that fails if a second Dates, Repeat, or Snooze button remains.
- Browser, desktop board (`>= 1024px`): open a card. The side menu shows Schedule once. Open it and confirm due date, waiting on, check back, repeat, and snooze are in that popover and the popover scrolls. Set a due date, a weekly repeat, and a snooze preset, then reload the direct card URL and confirm all three persisted. On a blocked card, Follow-up is still its own button. Open the same card on the phone and confirm the Snooze section and repeat editor are still on the page.
- If it fails: a chip still passes `dates`, `repeat`, or `snooze`, which no longer exists on `CardAddon`. Point every timing chip at `schedule`.

### Final Phase: Documentation

**Changes:**

- [x] In the desktop-board bullet of `docs/PRD.md`, name the panel's Schedule add-on: due date, waiting on, check back, repeat, and snooze live in that one control, and Follow-up stays separate on blocked cards.
- [x] Add the same sentence to the Desktop board bullet in `README.md`.
- [x] At the top of `docs/features/completed/desktop-card-panel.md`, add a one-line note that Dates, Repeat, and Snooze were later combined in [`desktop-schedule-menu.md`](../desktop-schedule-menu.md). Leave the rest of that completed plan as the record of how the panel was first built.
- [x] Mark the checkboxes in this file and set **Status** to `Complete`. Set this row in `docs/IMPLEMENTATION_PLAN.md` to Complete and move the summary into Completed feature plans.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/web test`
- Expected result: exit code 0. The PRD, README, and completed panel plan agree that the desktop side menu has one Schedule control.
- If it fails: `pnpm hygiene:check` means a fixture or doc picked up a real name, email, or secret-shaped string. Keep sample titles generic.

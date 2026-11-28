# Implementation Plan: Click to edit card fields

- **Date:** 2026-11-28
- **Status:** Draft
- **Scope:** Card Detail title, description, tags, people, due date, repeat, and the comment composer. Checklist, link, attachment, snooze, and new-card fields stay as they are. No API or schema change. Building waits until asked. This plan does not check off a milestone step. The next unchecked step remains M6.3 `[HUMAN]`.

## Goal

On Card Detail, the title at the top and the description under Details sit as text until you click them. Command+Return on a Mac, and Control+Return on other keyboards, saves the field you are typing in and returns a title or description to that text. Escape, or a click outside the editor, throws away the unsaved typing. The comment box uses the same keys to post.

## Assumptions & Open Decisions

- Confirmed: the comment composer posts the text as typed. When the @ menu is open, Command/Control+Return closes the menu and posts. Return still inserts the highlighted person. A blank or whitespace-only comment does nothing.
- Confirmed: Control+Return is the same save on Windows and Linux.
- Confirmed: while a title, description, or comment field is being edited, a short hint is visible. Mac shows `⌘↩`. Other keyboards show `Ctrl+Enter`. The title hint also mentions Return, because that field is one line.
- Confirmed: Escape and a click outside a title or description editor discard and show the last saved text.
- Confirmed: title moves to the existing heading at the top of the card. The title input inside Details goes away. Details becomes the description only.
- Tags, People, Due date, and Repeat each become their own section, in that order, after Details. Each has its own Save button and saves only its own fields. Command/Control+Return while focus is in that section saves it. Those sections stay open. They do not collapse into a paragraph.
- Checklists, links, attachments, and snooze keep their current controls. This shortcut does not submit them.
- A held key does not save twice. A save or post already in flight ignores another shortcut. An Enter that is still part of IME composition does not save.
- Shift+Return stays a new line in the description and comment box. It does not save, and it does not complete the card.
- Title cannot be saved empty. The editor stays open and shows `Title cannot be empty.` Description may be saved empty, and the display then shows `Add a description…`.
- Each save sends a partial `PATCH` with `ifUpdatedAt`. Saving the description does not write tags, people, due date, or repeat, and it does not wipe an unsaved draft in those sections.
- The resting description is plain text with line breaks preserved. Markdown rendering stays in [`docs/features/markdown-description.md`](markdown-description.md). When that plan is built, its editor keeps this save, discard, and hint behavior. Its formatting toolbar still appears only at `768px` and up. This save hint shows at every width while the editor is open.
- The shortcut is handled on the field. It does not go through the M8 global keymap. `preventDefault` stops the key from inserting a new line.

## Phases & Validation Gates

### Phase 1: Save shortcut helper

**Changes:**

- [ ] Add `apps/web/src/lib/fieldSaveShortcut.ts`.
  - `isFieldSaveShortcut` is true for Enter with Command or Control, and false when Shift, Alt, repeat, or IME composition is set.
  - `formatFieldSaveHint('save' | 'post', 'mac' | 'other')` returns `⌘↩ to save`, `⌘↩ to post`, `Ctrl+Enter to save`, or `Ctrl+Enter to post`.
  - `formatTitleSaveHint('mac' | 'other')` returns `↩ or ⌘↩ to save` or `Enter or Ctrl+Enter to save`.
- [ ] `apps/web/src/__tests__/fieldSaveShortcut.test.ts` locks those cases, including Shift+Enter, Alt+Enter, key repeat, and IME composition.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If it fails: the failing case is the shortcut sample. Fix `isFieldSaveShortcut` before wiring any field.

### Phase 2: Title at the top of the card

**Changes:**

- [ ] Remove the Details title input from `apps/web/src/pages/CardDetailPage.tsx`. The heading `#main-content` stays on a stable element so the skip link still lands.
- [ ] The heading is a button labeled with the title and `Edit title`. Clicking it opens a single-line input. Return, Command+Return, and Control+Return save. The Save button in the editor saves too. Escape and a click outside restore the last saved title.
- [ ] Saving calls `updateCard` with `title` and `ifUpdatedAt` only. An empty title does not send the request.
- [ ] The hint from `formatTitleSaveHint` shows only while the title editor is open. Put Save inside the editor group, and `preventDefault` on its `mousedown`, so the click saves instead of discarding. Safari often reports `relatedTarget` as null on that click.

**Validation Gate 2:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If it fails: the title state is still tied to the old Details form submit. The title patch must not send description, tags, people, due, or recurrence.
- Browser: open a card, click the title, change it, press Command+Return, and reload. The new title remains. Edit again, press Escape, and the last saved title returns. Clear the title and press Command+Return. The editor stays open and no empty title is stored.

### Phase 3: Details is the description

**Changes:**

- [ ] The Details section shows the description as text, with `whitespace-pre-wrap`. Empty text shows `Add a description…`. Clicking it opens the textarea.
- [ ] Command/Control+Return and the Save button save `description` and `ifUpdatedAt` only, then return to the display. Return inserts a new line. Escape and a click outside discard the draft.
- [ ] The hint `⌘↩ to save` or `Ctrl+Enter to save` shows only while the description editor is open. Save uses the same `mousedown` guard as the title.

**Validation Gate 3:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If a click on Save discards the text, Save is outside the editor group or its `mousedown` is moving focus away before the click.
- Browser: open a card, click the description, type two lines, press Command+Return, and reload. Both lines remain. Edit again, type extra text, click outside, and the extra text is gone.

### Phase 4: Tags, people, due date, and repeat

**Changes:**

- [ ] Add `reconcileSectionDraft` in `apps/web/src/lib/sectionDraft.ts`. When the draft matches the baseline, a refreshed card replaces both. When the draft differs, the draft stays. `apps/web/src/__tests__/sectionDraft.test.ts` locks both cases.
- [ ] Replace the one Details form and its Save changes button with four sections: Tags, People (assigned and aware), Due date (date, firm deadline, include time), and Repeat (the current recurrence controls and the Complete & Reset warning).
- [ ] Each section has its own Save button and submits on Command/Control+Return. The request includes `ifUpdatedAt` and only that section's fields. Enter inside the tag picker still adds a tag.
- [ ] Remove the effect that copies the whole card into every field on each refresh. Use `reconcileSectionDraft` so saving the description leaves an unsaved due-date draft in place.

**Validation Gate 4:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If an unsaved due date disappears after the description saves, the card refresh is still writing every field from the server.
- Browser: change the due date without saving, edit the description, press Command+Return, and confirm the due-date draft is still there. Save Due date and reload. Then change Repeat, save it, and confirm Complete & Reset uses the saved schedule.

### Phase 5: Comment composer

**Changes:**

- [ ] In `apps/web/src/components/MentionTextarea.tsx`, add an optional `onSaveKey`. Handle it before the @ menu keys. Command/Control+Return calls it and does not insert a mention or a new line. Return, while the menu is open, still inserts the highlighted person.
- [ ] The comment form posts on that callback, using the current trim-and-post path. The hint shows while the comment box is focused.

**Validation Gate 5:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If Command+Return inserts `@handle` instead of posting, `onSaveKey` is running after the menu's Enter handler.
- Browser: focus the comment box, type two lines and an `@` that opens the menu, press Command+Return, and reload. The comment is posted as typed, the box is empty, and Return alone still inserts a person when the menu is open.

### Final Phase: Documentation

**Changes:**

- [ ] Mark the checkboxes in this file and set **Status** to `Complete`. Record each gate result.
- [ ] In `docs/IMPLEMENTATION_PLAN.md`, change this feature's line from draft to specified, and describe the Card Detail behavior in one sentence.
- [ ] In `docs/PRD.md`, state that Card Detail edits the title at the top and the description in Details by clicking to edit, that Command/Control+Return saves, and that tags, people, due date, and repeat save from their own sections.
- [ ] Confirm [`docs/features/markdown-description.md`](markdown-description.md) still defers save and discard to this plan.
- [ ] `README.md` has no Card Detail editing section. Leave it unchanged unless a setup step changed during execution.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/web test`
- Expected result: exit code 0.
- Browser: repeat the title, description, due-date draft, and comment checks on a desktop-width window before marking this phase done.

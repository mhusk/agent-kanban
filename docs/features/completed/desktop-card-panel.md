# Implementation Plan: Desktop card panel

Dates, Repeat, and Snooze were later combined in [`desktop-schedule-menu.md`](../desktop-schedule-menu.md).

- **Date:** 2026-12-01
- **Status:** Complete
- **Scope:** The desktop Board slide-over (`CardDetailDrawer`, opened from the board with a background route, viewport `>= 1024px`). Click-to-edit title and description, the comment post shortcut, and markdown descriptions from [`card-detail-inline-edit.md`](../card-detail-inline-edit.md) and [`markdown-description.md`](../markdown-description.md) are part of this panel. `CardDetailPage` stays as it is, which keeps the phone, desktop List, Schedule, the command palette, and a direct or reloaded `/cards/:id` on the current card. No API or schema change. Building waits until asked. This plan does not check off a milestone step.

## Goal

A human opening a card from the desktop board should see the work, not a settings form. The panel reads like a Trello card: a formatted description, due date, people, and tags as compact chips, and everything else as a short add-on control. A typical card fits its useful content on the first screen.

This file is the only implementation plan for that work. The inline-edit plan's four always-open sections (tags, people, due date, and repeat, each with a Save button) are retired. Those fields are chips and add-on controls here.

## Execution rule

Implement through the next `[HUMAN]` checkpoint, run that phase's validation gate, present the checkpoint's checklist, and stop. Do not start the following phase in the same session.

## What the panel does today

`CardDetailDrawer` is a full-height dialog, `36rem` wide, docked to the right. It mounts the entire `CardDetailPage` inside a vertical scroll. Top to bottom that page is: Back and a priority badge; the title; To-Do / Doing / Blocked; Complete, Archive, Pin, and Request AI Rescore; Snooze; Follow-up when blocked; a Details form that repeats the title and then description, tags, assigned people, aware viewers, due date, waiting on, check back, and the repeat editor, with one Save changes at the bottom; Checklists, Links, and Attachments including their empty add forms; Comments; a collapsed Activity log.

Confirmed pains, all of them:

- The action buttons sit in front of the card content.
- The title appears twice.
- Description, people, due, waiting on, check back, and repeat are one long form.
- Empty checklist, link, and attachment blocks still take space.
- Comments sit below that scroll.
- Controls use the phone's tall hit area, so the desktop panel feels padded.
- `36rem` is too narrow for a main column plus compact add-ons.
- Repeat, snooze, rescore, activity, and waiting-on do not belong on every card.

## Target layout

The drawer stays a right-side dialog named `Card details`. Escape, the backdrop, and a small close control still return to the board and keep its scroll and filters. The large Back button stays on `CardDetailPage` only.

Two columns. The main column is the card. The add-on column is a Trello-style stack of controls, each opening the popover that already exists for that field where one exists (`m` members, `l` tags, `d` due date, `h` snooze, `s` status).

### Main column, first screen

Order, top to bottom:

1. **Title.** One title, as text. Click to edit. No second title field.
2. **Status and Complete.** To-Do, Doing, and Blocked, plus one primary button: Complete, Complete & Reset when the card repeats, or Reopen to To-Do when a non-repeating card is done. Archive, Pin, and Request AI Rescore are not in this row.
3. **Meta chips.** Due date, assigned people, and tags. A chip appears for a value that is set and is omitted when empty. Priority, when scored, is a chip here; the priority sentence opens from that chip. An unscored card shows no "Unscored" badge.
4. **Description.** A "Description" heading sits above the text, with a pencil icon that opens the editor. The text itself is also clickable. Formatted markdown at rest, after the markdown phase. Until that phase is approved, the resting text is plain, with line breaks kept. Empty text shows `Add a description…`.
5. **Checklist.** Rendered only when the card has at least one checklist. Checking an item still saves immediately. Adding an item stays on that checklist. The "new checklist" field is not on this column.
6. **Comments.** Existing comments, then the composer. An empty thread does not get a "No comments yet" line; the composer is the empty state.

A card with a short description, one checklist, and a few comments should not need a scroll to reach the composer. Longer descriptions and threads scroll inside the main column.

### Add-on column

These controls are always available and never expand into an inline editor on the card:

- Members (assigned and aware)
- Tags
- Dates (due date, firm, time)
- Checklist (create one)
- Attachment. A file and a link live in this one control. A Google Doc or Google Sheet link shows that product's icon. With the card open, pasting a copied `http` or `https` link adds it. Pasting into the description, a comment, or another field stays in that field. Rename sets the link title; a blank title shows the URL again.
- Repeat
- Snooze
- Follow-up, only when the card is Blocked
- Actions: Archive, Pin, Request AI Rescore, Activity

Members, tags, and dates save when the popover selection changes. There is no Save changes button in the drawer. Waiting on and check back are edited from Dates. Aware viewers are edited inside Members.

### Editing title, description, and comments

- Command+Return on a Mac, and Control+Return on other keyboards, saves the title or description and returns it to text. The same keys post a comment.
- The shortcut is handled on the field. It does not go through the M8 global keymap. `preventDefault` stops the key from inserting a new line.
- A held key does not save twice. A save or post already in flight ignores another shortcut. An Enter that is still part of IME composition does not save. Shift, Alt, and key repeat do not save.
- Shift+Return stays a new line in the description and comment box. It does not save, and it does not complete the card.
- Escape, or a click outside a title or description editor, discards and shows the last saved text.
- While a title, description, or comment field is being edited, a short hint is visible. Mac shows `⌘↩`. Other keyboards show `Ctrl+Enter`. The title hint also mentions Return, because that field is one line: `↩ or ⌘↩ to save` or `Enter or Ctrl+Enter to save`.
- Title cannot be saved empty. The editor stays open and shows `Title cannot be empty.` Description may be saved empty.
- Return in the title saves. The title editor also has a Save button. Put Save inside the editor group, and `preventDefault` on its `mousedown`, so the click saves instead of discarding. Safari often reports `relatedTarget` as null on that click.
- Each save sends a partial `PATCH` with `ifUpdatedAt` and only that field. Saving the description does not write tags, people, due date, or repeat.
- The heading stays a stable skip-link target (`#main-content` on an element that is present before and after the title editor opens). The edit control's accessible name includes the title and `Edit title`.
- The comment composer posts the text as typed. When the @ menu is open, Command/Control+Return closes the menu and posts. Return still inserts the highlighted person. A blank or whitespace-only comment does nothing. `MentionTextarea` grows an optional `onSaveKey`. `CardDetailPage` does not pass it, so the phone and the full page comment box keep posting from their button only.
- New card keeps its plain textarea. Comments stay plain text. Checklist, link, attachment, and snooze controls do not submit on this shortcut.

### Markdown description

After Checkpoint A is approved, the panel description becomes a formatted field. The stored value stays a markdown string. Agents, REST, and MCP keep reading and writing that string. Search matches the words inside the marks (`**filter**` matches `filter`). The API schema stays `description: string` with the existing 20,000 character cap. The editor refuses input that would push the serialized markdown past that cap.

- Resting view renders formatted text. A click outside a link enters edit mode. A click on a link follows the link.
- First version covers bold, italic, strikethrough, headings, bullets, numbered lists, links, inline code, and fenced code. Raw HTML is shown as text. Markdown images do not load remote URLs; the alt text shows as text. A leading `[ ]` or `[x]` stays text inside a bullet and does not become a checklist.
- The field is formatted while typing. Paste of plain text is parsed as markdown. A pasted Trello description renders as formatted text.
- Opening a card and saving without editing the description writes the original string back. Canonical markdown (`-` bullets, `**` bold) is saved after an actual edit.
- Toolbar, shown only while the description editor is focused in this panel: Bold, Italic, Strikethrough, Heading, Bulleted list, Numbered list, Link, Code. Buttons use accessible names. Link opens a URL field in the toolbar. Only an `http` or `https` URL is applied. Any other scheme is refused. Toolbar clicks keep focus in the editor, so they are not a click outside.
- Keyboard while the description is focused: Command/Control+B bold, Command/Control+I italic, Command/Control+Shift+S strikethrough, Command/Control+K link. The editor handles Command/Control+K so the command palette does not take it. The editor is a `contenteditable`, which the M8 shortcut rules already ignore.
- Line-start typing, then Space: `*`, `-`, or `+` becomes a bullet; `1.` becomes a numbered list; `#` through `###` become headings. The same marks typed mid-sentence stay characters. `**text**`, `*text*`, `_text_`, `~~text~~`, and `` `text` `` format as you close them.
- Editor library: TipTap (`@tiptap/react`, `@tiptap/pm`, `@tiptap/starter-kit`, `@tiptap/extension-link`, `@tiptap/markdown`).
- The phone never mounts this editor. The old plan's `768px` toolbar cutoff is not built here, because the component exists only inside the desktop panel.

### Values that show in the meta row only when set

Waiting on, check back, repeat (the short cadence sentence), follow-up, snooze, and attachments. A file and a link count as one attachment. Clicking a chip opens that field's add-on: due date, waiting on, and check back open Dates; a person opens Members; a tag opens Tags; repeat, snooze, follow-up, and the attachment count open those controls. Priority still opens its reason. Existing attachments list under the description. Their add form is not on the card until that add-on is used.

Activity opens under the comments and starts closed.

### Desktop density

Buttons and inputs in this drawer use a compact desktop height. `CardDetailPage` keeps its current control sizes.

### Left unchanged

- `CardDetailPage` keeps its current layout, including the Details form, the duplicate title field, the description textarea, Save changes, and the comment button. That is the phone card, and it is also what desktop List, Schedule, the command palette, and a direct or reloaded `/cards/:id` show.
- Board keyboard shortcuts still work while the drawer is open, including `c`, `p`, and `r` after their buttons move into Actions.
- Closing the drawer still restores board scroll. `e2e/m9-kanban-board.spec.ts` already locks the dialog name, the level-1 title, Escape, and the direct-URL full page.
- [`checklist-yes-no.md`](../checklist-yes-no.md) stays its own plan. Checklist rows in this panel use today's checkbox until that plan is built.

## Assumptions & Open Decisions

- **Confirmed — first screen:** title, description, due / people / tags, status and Complete, checklist when present, comment composer.
- **Confirmed — where it appears:** the board slide-over only.
- **Confirmed — mobile:** no visual or interaction change on `CardDetailPage`. A later feature can redesign the phone.
- **Confirmed — reference:** Trello. Main column for the card body. Add-ons as compact controls.
- **Confirmed — the eight pains** listed above.
- **Confirmed — retired:** tags, people, due date, and repeat do not become four always-open sections with their own Save buttons.
- **Starting width, reviewed at Checkpoint A:** widen the drawer from `36rem` (576px) to `48rem` (768px) so the two columns fit. On a 1440px-wide window the board stays visible beside the panel. Checkpoint A can change this before later phases build on it.

## Phases & Validation Gates

### Phase 1: Save shortcut helper

**Changes:**

- [x] Add `apps/web/src/lib/fieldSaveShortcut.ts`.
  - `isFieldSaveShortcut` is true for Enter with Command or Control, and false when Shift, Alt, repeat, or IME composition is set.
  - `formatFieldSaveHint('save' | 'post', 'mac' | 'other')` returns `⌘↩ to save`, `⌘↩ to post`, `Ctrl+Enter to save`, or `Ctrl+Enter to post`.
  - `formatTitleSaveHint('mac' | 'other')` returns `↩ or ⌘↩ to save` or `Enter or Ctrl+Enter to save`.
- [x] `apps/web/src/__tests__/fieldSaveShortcut.test.ts` locks those cases, including Shift+Enter, Alt+Enter, key repeat, and IME composition.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If it fails: the failing case is the shortcut sample. Fix `isFieldSaveShortcut` before wiring any field.

### Phase 2: Visible panel, plain description

**Changes:**

- [x] Add `apps/web/src/components/DesktopCardPanel.tsx` and render it from `CardDetailDrawer` instead of `CardDetailPage`.
- [x] Keep the dialog name `Card details`, Escape, backdrop close, and board-scroll restore. Set the width to the starting width in Assumptions.
- [x] Build the main column through comments, with a plain click-to-edit description. Title and description follow the editing rules above. Meta chips show real due, people, tags, and scored priority. The checklist block renders only when the card has one.
- [x] The add-on column lists its controls. They may be inactive until Phase 4. The first screen does not show the Details form, Save changes, or empty checklist, link, or attachment forms.
- [x] Add optional `onSaveKey` to `apps/web/src/components/MentionTextarea.tsx`. Handle it before the @ menu keys. The panel's comment form posts through it. `CardDetailPage` does not pass `onSaveKey`.
- [x] Do not add TipTap in this phase.

**Validation Gate 2:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- Browser, desktop board (`>= 1024px`): open a card. One title, chips, description, Complete, and the composer are visible. Edit the title, press Command+Return, reload the direct card URL, and confirm the title persisted. Escape while editing restores the previous title. An empty title does not save. A card with no checklist shows no checklist heading.
- Browser, phone width: open a card from the list. The page still has Save changes, the description textarea, and the comment button.
- If it fails: the drawer is still mounting `CardDetailPage`, or `onSaveKey` is changing the comment box when the prop is omitted.

### [HUMAN] Checkpoint A: Approve the layout

**Stop.** Do not start Phase 3 until Michael answers this checklist.

- [x] On the desktop board, the open card shows one title, status and Complete, due / people / tags, the description, a checklist only when one exists, and the comment box, without a scroll on a typical card.
- [x] Archive, Pin, Rescore, repeat, and the empty add-forms are not stacked above that content.
- [x] `48rem` is the right panel width, or name a different width.
- [x] The phone card, and a desktop card opened from List or by reloading `/cards/:id`, still look as they do today.
- [x] Reply with approval, or with the layout changes to make before any markdown work.

### Phase 3: Markdown description in the panel

**Changes:**

- [x] Add `apps/web/src/lib/descriptionMarkdown.ts` with `parseDescriptionMarkdown` and `serializeDescriptionMarkdown` for the subset in Markdown description. Parsing yields a structured document. Serializing emits canonical markdown. Raw HTML and `javascript:` URLs never become elements or links. Image syntax becomes its alt text.
- [x] `apps/web/src/__tests__/descriptionMarkdown.test.ts` covers bold, italic, strike, a heading, a `*` bullet, a `-` bullet, a numbered item, a link, inline code, a fence, pasted HTML left as text, an unsafe URL dropped, and an image reduced to alt text. A round-trip of plain text stays plain text. Serializing the loaded document is not required to equal the original source; the test locks the canonical form.
- [x] In `packages/shared/src/__tests__/search.test.ts`, lock that `buildSearchTokens` on a description of `**filter**` plus a bullet line matches `filter` and the bullet's word through `matchesSearchQuery`. The tokenizer already splits on non-alphanumeric characters, so this is a regression lock unless a sample fails.
- [x] Add the TipTap dependencies listed above. Add `happy-dom` as a web dev dependency so editor tests can use a DOM. `apps/web/vitest.config.ts` stays `environment: 'node'`; the editor test file sets `@vitest-environment happy-dom`.
- [x] Add `apps/web/src/components/DescriptionEditor.tsx` and use it only from `DesktopCardPanel`. Resting view renders the formatted description and its links. The toolbar mounts only while the editor is focused. Paste runs the markdown parser. `onChange` reports serialized markdown and does not fire for the initial load.
- [x] Saving and discarding stay as specified in Editing title, description, and comments. The plain textarea from Phase 2 is removed from the panel.
- [x] `apps/web/src/__tests__/descriptionEditor.test.ts` loads `**Replace filter**\n\n* Order the size`, expects bold text and a bullet, applies bold to a selection with the Mod-b binding, and turns a line that is `*` plus Space into a bullet.

**Validation Gate 3:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck && pnpm --filter @agent-kanban/shared test`
- Expected result: exit code 0.
- If it fails: inspect the TipTap markdown extension's parse of the fixture before changing the panel. A missing toolbar means the focus handler unmounted it.
- Browser: open a card from the desktop board, click the description, press Command+B around a word, type `*` then Space on a new line, paste a short markdown snippet, save, and reload. The formatted text remains. Open the same card on the phone and confirm the description is still the existing textarea.

### [HUMAN] Checkpoint B: Approve the description editor

**Stop.** Do not start Phase 4 until Michael answers this checklist.

- [x] A desktop board card shows formatted description text, and editing supports bold, a bullet, and pasted markdown.
- [x] Command/Control+Return saves and returns to the formatted view. Escape discards unsaved typing.
- [x] The phone description is still the current textarea.
- [x] Reply with approval, or with the editor changes to make before the add-on column is wired.

### Phase 4: Members, tags, and dates

**Changes:**

- [x] Wire Members, Tags, and Dates in the add-on column to the existing popovers and card mutations. Each request sends `ifUpdatedAt` and only that control's fields.
- [x] Chips update from the saved card. Aware viewers are inside Members. Waiting on and check back are inside Dates and show as chips only when set.

**Validation Gate 4:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- Browser: from the desktop panel, change a tag and the due date. Reload the direct card URL and confirm both persisted. Confirm the phone card was not restyled.
- If it fails: a control is still posting the old combined Details payload. Each control sends only its own fields plus `ifUpdatedAt`.

### Phase 5: Remaining add-ons

**Changes:**

- [x] Wire Checklist, Attachment, Link, Repeat, and Snooze. Follow-up shows only when `card.status === 'blocked'`.
- [x] Actions menu: Archive, Pin, Request AI Rescore, Activity. Activity expands under the comments and starts closed.
- [x] Set values for repeat, follow-up, snooze, links, and attachments appear as specified in the target layout.
- [x] `c`, `p`, and `r` still operate on the open card.

**Validation Gate 5:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- Browser: from the panel, archive a card, add a link, and post a comment with Command+Return. Reload the direct card URL and confirm each write persisted. Open Activity and confirm it was closed on arrival.

### [HUMAN] Checkpoint C: Approve the working panel

**Stop.** Do not start the regression phase until Michael answers this checklist.

- [x] From the desktop board, title, description, chips, checklist, comments, and the add-on controls behave as this plan describes.
- [x] A phone-width card, a desktop List card, and a reloaded `/cards/:id` still show the current `CardDetailPage`.
- [x] Reply with approval, or with the fixes to make before tests lock the behavior in.

### Phase 6: Regression

**Changes:**

- [x] Add a web test that the panel omits empty checklist, link, and attachment sections and still shows a checklist when the card has one.
- [x] Leave `e2e/m1-card-lifecycle.spec.ts` on the full page path (Save changes, checklist title field).
- [x] Keep `e2e/m9-kanban-board.spec.ts` green: dialog name, level-1 title, Escape, scroll restore, and direct URL opening the full page.

**Validation Gate 6:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck && pnpm exec playwright test e2e/m9-kanban-board.spec.ts e2e/m1-card-lifecycle.spec.ts`
- Expected result: exit code 0.
- If it fails: a panel-only assertion leaked into the full-page spec, or the dialog accessible name changed.

### Final Phase: Documentation

**Changes:**

- [x] In `docs/PRD.md`, state that the desktop board opens this panel, that its description is markdown, and that the direct card URL and the phone keep the current card page.
- [x] Mark the phase checkboxes in this file and set **Status** to `Complete`.
- [x] Leave `README.md` unchanged unless a setup step changed during execution.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/shared test`
- Expected result: exit code 0.

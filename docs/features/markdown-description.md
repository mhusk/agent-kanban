# Implementation Plan: Markdown card descriptions

- **Date:** 2026-11-28
- **Status:** Draft
- **Scope:** Card Detail description in the Details section. The stored `description` string, search tokens, and the rendered field. New card, comments, and the board stay as they are. Building waits until asked. This plan does not check off M5.2 or the M6.3 `[HUMAN]` gate.

## Goal

The Details description works like a Trello description. You see formatted text. Pasting markdown turns into that formatting. On a desktop keyboard, Command+B (Control+B on other keyboards) bolds the selection. Typing `*` at the start of a line and then Space starts a bullet. The card still stores markdown, so agents, REST, and MCP keep reading and writing the same string.

## Assumptions & Open Decisions

- Confirmed: the field is formatted while typing. The saved value is markdown. A pasted Trello description renders as formatted text.
- Confirmed: this lives on the description in the Details section. The formatting toolbar appears when that field is clicked and has focus. Title is edited at the top of the card, as defined in [`docs/features/card-detail-inline-edit.md`](card-detail-inline-edit.md).
- Confirmed: first version covers bold, italic, strikethrough, headings, bullets, numbered lists, links, inline code, and fenced code. Raw HTML is shown as text. Markdown images do not load remote URLs; the alt text shows as text. A leading `[ ]` or `[x]` stays text inside a bullet and does not become a checklist.
- Confirmed: phones do not get a formatting toolbar or formatting shortcut hints. The formatted field still renders there, and typing shortcuts such as `*` then Space still apply, because they add no chrome. Viewport cutoff for the toolbar is `768px` and up. The save hint is defined by the inline-edit plan and shows while the editor is open.
- Confirmed: search matches the words inside the markdown. `**filter**` matches a search for `filter`.
- New card keeps its plain textarea. Markdown typed or pasted there is stored as-is and renders after the card is opened.
- Comments stay plain text.
- The API schema stays `description: string` with the existing 20,000 character cap. The editor enforces that cap on the serialized markdown.
- Opening a card and saving without editing the description writes the original string back. Canonical markdown (`-` bullets, `**` bold) is saved after an actual edit.
- Desktop toolbar, shown only while the description is focused: Bold, Italic, Strikethrough, Heading, Bulleted list, Numbered list, Link, Code. Buttons use accessible names. Link asks for an `http` or `https` URL. Any other scheme is dropped.
- Keyboard while the description is focused: Command/Control+B bold, Command/Control+I italic, Command/Control+Shift+S strikethrough, Command/Control+K link. Command/Control+K is handled by the editor so a later command palette does not take it. The editor is a `contenteditable`, which the M8 shortcut rules already ignore.
- Line-start typing, then Space: `*`, `-`, or `+` becomes a bullet; `1.` becomes a numbered list; `#` through `###` become headings. The same marks typed mid-sentence stay characters. `**text**`, `*text*`, `_text_`, `~~text~~`, and `` `text` `` format as you close them.
- A click on the formatted description enters edit mode. A click on a link in the resting view follows the link. Saving and discarding follow [`docs/features/card-detail-inline-edit.md`](card-detail-inline-edit.md): Command/Control+Return saves and returns to the display, and Escape or a click outside discards. The save hint from that plan stays visible while editing at every width. Toolbar clicks keep focus in the editor, so they are not a click outside.
- Empty description shows the placeholder `Add a description…`.
- Editor library: TipTap (`@tiptap/react`, `@tiptap/pm`, `@tiptap/starter-kit`, `@tiptap/extension-link`, `@tiptap/markdown`). Paste of plain text is parsed as markdown. StarterKit input rules and Mod-key bindings cover the shortcuts above. Link is limited to `http` and `https`.

## Phases & Validation Gates

### Phase 1: Markdown parse, serialize, and search words

**Changes:**

- [ ] Add `apps/web/src/lib/descriptionMarkdown.ts` with `parseDescriptionMarkdown` and `serializeDescriptionMarkdown` for the subset above. Parsing yields a structured document. Serializing emits canonical markdown. Raw HTML and `javascript:` URLs never become elements or links. Image syntax becomes its alt text.
- [ ] `apps/web/src/__tests__/descriptionMarkdown.test.ts` covers bold, italic, strike, a heading, a `*` bullet, a `-` bullet, a numbered item, a link, inline code, a fence, pasted HTML left as text, an unsafe URL dropped, and an image reduced to alt text. A round-trip of plain text stays plain text. Serializing the loaded document is not required to equal the original source; the test locks the canonical form.
- [ ] In `packages/shared/src/__tests__/search.test.ts`, lock that `buildSearchTokens` on a description of `**filter**` plus a bullet line matches `filter` and the bullet's word through `matchesSearchQuery`. The tokenizer already splits on non-alphanumeric characters, so this is a regression lock unless a sample fails.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck && pnpm --filter @agent-kanban/shared test`
- Expected result: exit code 0.
- If it fails: the markdown sample in the test is the failing case. Fix the parser or, for the search sample only, `extractNormalizedWords` in `packages/shared/src/utils/search.ts`.

### Phase 2: Details description editor

**Changes:**

- [ ] Add the TipTap dependencies listed above. Add `happy-dom` as a web dev dependency so editor tests can use a DOM. `apps/web/vitest.config.ts` stays `environment: 'node'`; the editor test file sets `@vitest-environment happy-dom`.
- [ ] Add `apps/web/src/components/DescriptionEditor.tsx`. Resting view renders the formatted description and its links. Clicking the description (outside a link) focuses the editor. The toolbar mounts only when the editor is focused and the viewport is at least `768px` wide. Paste runs the markdown parser. `onChange` reports serialized markdown and does not fire for the initial load. Input that would push the serialized string past 20,000 characters is refused.
- [ ] Replace the Details `<textarea id="detail-description">` in `apps/web/src/pages/CardDetailPage.tsx` with `DescriptionEditor`. The label stays. Save still sends `description` on the existing update.
- [ ] `apps/web/src/__tests__/descriptionEditor.test.ts` loads `**Replace filter**\n\n* Order the size`, expects bold text and a bullet, applies bold to a selection with the Mod-b binding, turns a line that is `*` plus Space into a bullet, and leaves the toolbar out of the document when the viewport is set below `768px`.

**Validation Gate 2:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- If it fails: inspect the TipTap markdown extension's parse of the fixture before changing Card Detail. A toolbar assertion that fails at a wide viewport means the focus handler unmounted it.
- Browser, after the unit gate: open a card, click Description, press Command+B around a word, type `*` then Space on a new line, paste a short markdown snippet, save, and reload. The formatted text remains. Narrow the viewport below `768px` and confirm the toolbar is absent while the formatted text remains.

### Final Phase: Documentation

**Changes:**

- [ ] Mark the checkboxes in this file and set **Status** to `Complete`. Record the gate results, including anything the editor normalized on save.
- [ ] `docs/IMPLEMENTATION_PLAN.md` Feature ideas already links here. Update that line from draft to specified, and describe the Details behavior in one sentence.
- [ ] In `docs/PRD.md`, state that `description` is markdown rendered on Card Detail, that the formatting toolbar appears on focus at `768px` and up, that narrower viewports render the same markdown with no toolbar, and that search matches the words inside the marks. The field stays a string capped at 20,000 characters.
- [ ] `README.md` has no description section. Leave it unchanged unless a setup step changed during execution.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/shared test`
- Expected result: exit code 0.
- Browser: repeat the Phase 2 card edit on a desktop-width window and a narrow window before marking this phase done.

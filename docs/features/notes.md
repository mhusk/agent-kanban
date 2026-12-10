# Implementation Plan: Household Notes

- **Date:** 2026-12-04
- **Status:** Complete
- **Scope:** A `notes` collection plus shared Zod schemas and token search (`packages/shared`); shared REST (`/api/notes`) and MCP handlers (`apps/api`); bidirectional note/card links; tag counts that include notes; one Firestore composite index. No folders, no note webhook event types, and no new cloud secrets, triggers, or scheduled jobs. v1 has no general human note editor. A desktop follow-up lists notes already linked to the open card and edits that note's title and body through `PATCH /api/notes/:id`.

## Goal

Agents hooked up to the existing MCP server can store and retrieve durable markdown notes next to cards. Cards stay the aim; notes are the memory. A later agent can find a fact through the index tag, other tags, links, or keyword search. A human corrects a note by telling the bot in chat, or by editing a note already linked to the open card in the desktop card panel. There is no editor for notes that are not linked to that card.

## Locked Design Decisions

1. **New `notes` collection, tagged pool, no folders:**
   - Do not store note bodies on cards. No folders and no vault tree. Nothing in the data model requires a path; tags, links, and an ordinary index note are enough.
   - Document id format is `note-<uuid>`.

2. **Type name `HouseholdNote`:**
   - `packages/shared/src/schemas/common.ts` already exports `NoteSchema` as the activity "why" string (max 1,000 characters). Leave that alone.
   - The new Zod type is `HouseholdNote` so the two cannot be imported as the same thing.

3. **Note document fields:**
   - `title` (1–300 characters).
   - `body` (markdown, max 20,000 characters, the same cap as card `description`).
   - `tags` (`NormalizedTagsSchema`).
   - `linkedNoteIds` and `linkedCardIds` (each max 50).
   - `assignedUserIds`, `awareUserIds`, and `visibleToUserIds` (min 1).
   - `archived`, `createdAt`, and `updatedAt`. `updatedAt` is the brief's last-updated time.
   - `createdBy` and `updatedBy`, each an `EventActor` (`actorType`, `actorId`, `agentName`, `platform`).
   - `searchTokens` are stored and never returned on public responses.

4. **Cards point back:**
   - Add `linkedNoteIds` (default `[]`, max 50) on `CardSchema` in `packages/shared/src/schemas/card.ts`.
   - Existing card documents parse because of the default.
   - Compact card rows and the workspace snapshot do not grow a new field. Full card reads include the filtered id list.

5. **Visibility matches cards:**
   - Reads and writes require `auth.ownerUserId` in `visibleToUserIds`.
   - Missing and hidden ids return `404` (`NOTE_NOT_FOUND`, or the existing `CARD_NOT_FOUND` for cards), never `403`.
   - Create defaults `assignedUserIds` to `[auth.userId]` when omitted, then `visibleToUserIds` is the union of assigned and aware, same as `createCardHandler`.
   - Handles and `@handles` resolve through the existing user resolver.

6. **Link privacy:**
   - Both sides store ids. A link write requires the caller to see both ends; otherwise the hidden end is `404`.
   - The write updates both documents in one transaction.
   - On read, drop link ids the caller cannot see, and still return the parent.
   - On replace, keep stored ids the caller cannot see, and replace only the visible set.
   - Archiving does not strip links.
   - A card change that only updates `linkedNoteIds` bumps `updatedAt`, writes card activity, and does not bump `lastTouchedAt`, so stale-card age stays about real work.
   - `manage_link` stays the HTTP attachment tool. There is no `manage_note_link` tool. Link arrays are fields on `create_note`, `update_note`, and `update_card` (`linkedNoteIds`).
   - Put the shared link helper in `apps/api/src/services/noteLinks.ts` so `handlers/cards.ts` and the note handlers do not import each other.

7. **Index is a normal note:**
   - Agents start with `list_notes` and `tag=index`.
   - The tag is a documented convention in the tool description, not a schema type, not a singleton, and not seeded.
   - Several notes may carry it.

8. **Search matches cards:**
   - Reuse `tokenizeQuery` and `matchesSearchQuery` from `packages/shared/src/utils/search.ts`.
   - Add `buildNoteSearchTokens({ title, body })` with the same 500-token cap, title first, then body, plus prefixes.
   - Tags stay a filter, not tokens.
   - Search reads at most 200 visible notes per request, ordered by `updatedAt`, and filters tokens in memory. `hasMore` and `nextCursor` continue a larger scan. A smaller set returns the same pages as a full read.
   - Compact hits include a short excerpt around the first match (cap about 200 characters).
   - `q` and `query` both work.

9. **Reads stay small:**
   - MCP max response is 18,000 bytes (`DEFAULT_MCP_MAX_RESPONSE_BYTES`).
   - `list_notes` and `search_notes` default to compact rows (`id`, `title`, `tags`, `updatedAt`, `archived`, link counts, `excerpt`) with `returned`, `limit`, `hasMore`, `nextCursor`, `totalCount`, and the existing byte paginator (`maxPageBytes: 15000`, default limit 25). A search hit that still cannot fit, for example a very long tag list, drops fields until it fits and sets `textTrimmed: true`. `get_note` returns the full note.
   - List, search, and export each read at most 200 notes per request. When more notes remain, `hasMore` is true and `nextCursor` continues the scan. `totalCount` is exact when the visible set fits in that scan.
   - `get_note` returns the full body. A body at the 20,000 cap can still trip `RESPONSE_TOO_LARGE`. Tool text tells agents to keep the index short and split long notes.

10. **Archive, not delete:**
    - `archive_note` mirrors `archive_card` (`archived` defaults to true; pass `false` to unarchive).
    - Lists default to non-archived notes.

11. **No note events in v1:**
    - Note creates, updates, archives, and link edits write no `events` row for human or agent actors, so no note webhook can fire.
    - Agent card activity from a back-link still goes through `writeEventInTransaction`, which already returns null when `actorType === 'agent'`. A human who changes a card's `linkedNoteIds` still emits the existing card event.
    - Subscriptions require an explicit `eventTypes` list, so omitting `note.*` types leaves current webhooks unchanged.
    - Actor metadata on the note is the history. Export is the current documents, not diffs.
    - Alternative, if changed before build: emit `note.created`, `note.updated`, and `note.archived` for `actorType === 'human'` only, suppress agents, and leave those types off existing subscriptions until someone opts in. That adds an event-type and dispatcher phase. v1 does not do this.

12. **Shared tags:**
    - `list_tags` keeps card `openCount` and `totalCount` as they are, and adds `noteCount` (visible non-archived notes).
    - `POST /api/tags/rename` rewrites matching visible notes in the same transaction as cards, still with no note event.
    - Settings and the tag picker append ` · N notes` only when `noteCount > 0`, so a note-only tag is not shown as an unused card tag. That is a label, not a note editor.

13. **Daily summary:**
    - Not a job and not a tool. The bot calls `create_note` or `update_note`.

14. **Firestore index, no new cloud primitive:**
    - No secret, trigger, scheduler, or webhook receiver.
    - Composite indexes in `firebase/firestore.indexes.json`: collection `notes`, `visibleToUserIds` ARRAY_CONTAINS, `archived` ASC, `updatedAt` DESC, plus `visibleToUserIds` ARRAY_CONTAINS, `updatedAt` DESC for scans that include both archived and active notes.
    - Existing CD already deploys indexes. Production list/search returns `FAILED_PRECONDITION` until that index is Enabled.
    - `firebase/firestore.rules` and `firebase/storage.rules` stay `allow read, write: if false`.

15. **MCP tool count:**
    - REST and MCP call the same handlers. MCP stamps `actorType: 'agent'` via `toMcpAgentAuth`, including `agentName` and `platform`.
    - Current inventory is 26 tools in `apps/api/tests/mcp.test.ts` and `README.md` (`get_weekly_analytics` is already shipped). This feature adds 7 (33).
    - If another feature changes the tool inventory first, re-read the assertion and add only these seven tools.

## Review defaults (change these before a build go-ahead if they are wrong)

- No `note.created` / `note.updated` / `note.archived` events in v1, including human REST calls. See decision 11 for the alternative.
- Index discovery is the tag `index`, not a household pointer document.
- No `manage_note_link` tool. Link ids travel on create and update.

## MCP tools

- `list_notes` — filters `tag`, `assignedTo`, `awareOf`, `archived` (`true` | `false` | `all`), `updatedSince`; compact paging. Description tells the agent to start at tag `index`.
- `get_note` — `noteId` or `id`.
- `search_notes` — `q` or `query`, `archived`, compact paged hits with excerpt.
- `create_note` — title, optional body, tags, visibility, initial link ids, `idempotencyKey`, `agentName`. Returns `{ id, note }`.
- `update_note` — partial, `.strict()` unknown keys rejected, optional `ifUpdatedAt`.
- `archive_note` — archive or unarchive, optional `ifUpdatedAt`.
- `export_notes` — current visible notes with bodies, paged, optional `archived`. No history.

## REST

Register static paths before `/:id`, the same way `apps/api/src/routes/cards.ts` registers `/cards/search`:

- `GET /api/notes`
- `GET /api/notes/search`
- `GET /api/notes/export`
- `GET /api/notes/:id`
- `POST /api/notes`
- `PATCH /api/notes/:id`
- `POST /api/notes/:id/archive`

`update_card` accepts optional `linkedNoteIds` and calls the same link helper as note updates.

## Out of scope

A general human note editor, folders, graph or mindmap, version history or rollback, semantic search, import, meeting or video ingestion, a scheduled summarizer, LLM calls inside the app, and multi-tenant SaaS. The desktop card detail is the exception: it lists `linkedNoteIds` the viewer can read and edits that note's title and body. It does not create notes, edit unlinked notes, or add a collection or webhook.

## Desktop linked-note editor

The desktop card panel keeps links and files as they are. Under that attachments list it renders the notes whose ids are on the card and whose `GET /api/notes/:id` succeeds for the signed-in viewer. A hidden or missing id is left off the list. The title is the control that opens an editor for that note's title and body. Save sends `title`, `body`, and `ifUpdatedAt` to `PATCH /api/notes/:id`. Cancel discards the draft. An empty `linkedNoteIds` leaves the attachments list unchanged and shows an empty notes list. Mobile card detail and board card faces do not use this list.

## Phases & Validation Gates

### Phase 1: Shared schema and search (`packages/shared`)

**Changes:**

- [x] Add `packages/shared/src/schemas/note.ts` (`HouseholdNote`, public and compact schemas, create/update/list/search/archive/export inputs) and export it from `packages/shared/src/index.ts`.
- [x] Add `linkedNoteIds` to `CardSchema` and to the card create/update inputs that must accept it.
- [x] Add `buildNoteSearchTokens` and a match excerpt helper next to the card tokenizer, with unit tests for accent folding, the 500-token cap, title-before-body priority, and excerpts.
- [x] Fix `Card` object literals that fail typecheck once `linkedNoteIds` is required on the output type. Parsed documents with the field missing still validate via `.default([])`.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm -r typecheck`
- Expected result: exit code `0`.
- If it fails: a `Card` fixture is missing `linkedNoteIds`. Parsed stored documents should still accept a missing field through the Zod default.

### Phase 2: Handlers, REST, links, and tags (`apps/api`, small tag label in `apps/web`)

**Changes:**

- [x] Add note handlers and `apps/api/src/routes/notes.ts`, mounted from `apps/api/src/app.ts`.
- [x] Enforce visibility 404s, archive default, idempotent create, `ifUpdatedAt` conflicts, search, export paging, and bidirectional link merge including hidden-id preservation.
- [x] Extend `listTagsHandler` and `renameTagHandler` for `noteCount` and note tag rewrites.
- [x] Add the `notes` composite index to `firebase/firestore.indexes.json`.
- [x] Add `apps/api/tests/notes.test.ts` and `"test:notes"` in `apps/api/package.json`. Cover a durable-fact round trip with fictional users (`Alex Rivera`, `Sam Rivera`): an agent creates an `index` note and a tagged note containing a public-place fact, links them to each other and to a visible card, a caller outside `visibleToUserIds` gets 404 and does not see the note id on the card, keyword search finds the fact, a later update corrects the body, and neither create nor update inserts an `events` document.
- [x] Settings and the tag picker show `noteCount` when it is greater than zero. `isTagSummary` in `apps/web/src/lib/api.ts` already allows extra JSON fields. Extend the displayed label and the empty-state sentence so tags can come from a card or a note. Card-only tags stay `open · total` with no note suffix.

**Validation Gate 2:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:notes && pnpm --filter @agent-kanban/api test:tags && pnpm --filter @agent-kanban/api test:cards"` then `pnpm --filter @agent-kanban/web test`
- Expected result: exit code `0`.
- If it fails: an emulator `FAILED_PRECONDITION` means the new composite index does not match the query.
- Browser check: open Settings tags. A note-only tag shows a note count. A card-only tag still reads `open · total` with no note suffix.

### Phase 3: MCP tools (`apps/api`)

**Changes:**

- [x] Register the seven tools in `apps/api/src/mcp/server.ts` against the same handlers. Descriptions cover the index tag, `q` / `query`, compact paging, and `agentName`.
- [x] Update the tool-count assertion and the expected-name list in `apps/api/tests/mcp.test.ts`. Add an MCP case that a note write by an agent creates no event and that `search_notes` stays inside the response budget.

**Validation Gate 3:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:mcp && pnpm --filter @agent-kanban/api test:notes"`
- Expected result: exit code `0`.
- If it fails: the tool inventory test still expects the previous count. Re-read the assertion and add only the seven note tools.

### Final Phase: Documentation & Full Regression

**Changes:**

- [x] Update `docs/PRD.md` data model, indexes, and the API/MCP list. Record that production note list/search waits until the `notes` composite index is Enabled.
- [x] Update the MCP count and tool names in `README.md`.
- [x] Mark all phase checkboxes complete in `docs/features/notes.md` and set **Status** to `Complete`.
- [x] Move the `notes.md` row in `docs/IMPLEMENTATION_PLAN.md` from Upcoming to Completed.
- [x] Do not add a human editor, folders, or note event types unless the review defaults above were changed before this phase.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test` and `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:integration"`
- Expected result: exit code `0` across all checks.
- If it fails: fixtures must stay fictional (`Alex Rivera`, `Sam Rivera`, `example.test`). `pnpm hygiene:check` fails if personal names, emails, or secret-shaped literals leaked into tests or docs.

# Implementation Plan: Agent API feedback

- **Date:** 2026-11-29
- **Status:** In Progress (Phases 1, 2, 4–9 complete; Phase 3 stopped per stop rule; Phase 10 `[HUMAN]` live check pending deploy)
- **Scope:** Agent-Kanban MCP tools and the card API they call. Household web UI is out of scope except where a card field (due date, waiting on) has to stay consistent.

## Goal

Make agent create, list, and update calls safe to use in a morning brief. A new card should arrive scored, a Trello card should not be created twice, list and snapshot calls should return complete parseable JSON, and a date-only due date should mean that calendar day in the household timezone.

## Assumptions & Open Decisions

Decided 2026-11-29:

- One phased feature doc. Existing drafts (comment-at-agent, checklist yes/no, and the others) stay separate.
- If `create_card` omits `priorityScore`, the API fills a score and reason in that same call and returns them. An explicit score and reason are kept.
- A create whose `trelloShortLink` already belongs to a card is rejected and the response includes the existing card id. Agents should still search and call `get_card_by_trello` first.
- Compact list fields, paging, and stripping index fields ship together.
- `waitingOn` and `checkBackAt` are their own phase after the high-severity fixes, including a webhook when the check-back time arrives.

Defaults, not yet confirmed:

- `update_card` accepts `links` and checklist changes the same way `create_card` does. Any other unknown field is rejected, not dropped.
- Add `list_users` (id, handle, display name) and also let `assignedUserIds` accept handles.
- `get_card_by_trello` accepts `trelloUrl` and `trelloShortLink` as aliases of `url` and `shortLink`. `search_cards` accepts both `q` and `query`.
- Auto-score uses the scoring path the app already has. If that path only asks the Chief of Staff to rescore and does not itself compute a score, stop and say so. Do not invent a new scorer.
- Date-only dues are stored as plain dates. Webhook payloads include the workspace timezone. Do not convert existing timestamp dues until the storage shape is confirmed in code.

## Phases & Validation Gates

Work one phase at a time. Run that phase's gate before starting the next. The repo gate is `pnpm ci:verify` from the repo root. Push to `main`. Do not open a pull request.

### Phase 1: Tool responses stay complete and omit index data

**Changes:**

- [x] Remove `searchTokens` and any other internal index fields from every MCP and REST card response, including `create_card`.
- [x] Never cut a tool response mid-object. If a payload cannot fit, return a structured too-large error with a cursor or a smaller default, not truncated JSON.
- [x] Return `id`, the card URL, and the fields that were set from `create_card`, plus the score and reason once Phase 3 lands.

**Validation Gate 1:**

- Command / check: unit or emulator test that creates a card and lists cards, then asserts the JSON has no `searchTokens` and parses as one complete object.
- Expected result: `pnpm ci:verify` passes. A response over the old 20 KB case is either complete or an explicit paged/too-large result.
- If it fails: check the MCP serializer and the host tool size limit separately. A host cap is not fixed by dropping fields inside a truncated string.

### Phase 2: Compact, paged lists and snapshots

**Changes:**

- [x] `list_cards` and `get_workspace_snapshot` default to compact rows: id, title, status, priority, due, `trelloShortLink`.
- [x] Add paging (cursor or page size plus next cursor) so a full board is not one response.
- [x] Keep a way to fetch the full card by id.

**Validation Gate 2:**

- Command / check: emulator test with more cards than one page. Assert page 1 is valid JSON, omits `searchTokens`, and page 2 returns the rest with no duplicates.
- Expected result: a board the size of the Nov 29 cutoff (about 32 KB unpaged) is readable in pages.
- If it fails: inspect the page size and the snapshot builder before changing search.

### Phase 3: Score on agent create

**Changes:**

- [ ] When `priorityScore` is missing, compute and store `priorityScore` and `priorityReason` before the create response returns.
- [ ] Do not use `request_card_rescore` for this. That tool does not emit `card.rescore_requested` for agent callers.
- [ ] Leave an explicit score and reason unchanged.

**Validation Gate 3:**

- Command / check: emulator test creates a card with a due date and no score, and one with an explicit score.
- Expected result: the first response has a non-null score and reason. The second keeps the caller's score. `pnpm ci:verify` passes.
- If it fails: if the only scoring path is the Chief of Staff webhook, stop. Do not add a made-up formula.
  - **Stopped per rule:** `request_card_rescore` only clears scores and emits `card.rescore_requested` for external Chief of Staff webhooks; no built-in server scoring path exists in `apps/api` (`rescoreCardHandler` or `apps/api/src/jobs/`). Stopped without inventing a formula. Live review confirmed keeping `priorityScore`/`priorityReason` optional on `create_card` with tool-description guidance for agents to pass them when needed.

### Phase 4: One card per Trello link

**Changes:**

- [x] Before insert, look up `trelloShortLink`. If a card already has it, reject the create and return that card's id.
- [x] Document the agent order: search Agent-Kanban, call `get_card_by_trello`, then update or link. Do not add a second card.
- [x] Do not delete or merge the air-sensor pair already on the board. That is a data cleanup for Michael.

**Validation Gate 4:**

- Command / check: emulator test creates a card with a short link, then creates again with the same link.
- Expected result: the second call fails, names the existing id, and the board still has one card.
- If it fails: check short-link normalization (`trelloUrl` versus `trelloShortLink`) before the uniqueness query.

### Phase 5: Date-only dues and webhook timezone

**Changes:**

- [x] Store a date-only due as a calendar date, not midnight UTC.
- [x] Include the workspace timezone on webhook payloads that mention a due date.
- [x] Confirm how existing timestamp dues (for example Blood Pressure Reading at `2026-11-29T00:00Z`) are read so Eastern time no longer treats them as the previous evening.

**Validation Gate 5:**

- Command / check: emulator test writes a date-only due and renders it in `America/Detroit`. Assert the calendar day matches the input. Assert a webhook fixture includes the timezone and the same day.
- Expected result: "due Nov 29" stays Nov 29 in Eastern time. `pnpm ci:verify` passes.
- If it fails: compare the stored value with the webhook formatter. A timezone on the payload does not fix a timestamp that is already the wrong instant.

### Phase 6: Update accepts links, rejects unknown fields

**Changes:**

- [x] `update_card` applies `links` the same way `create_card` does.
- [x] Reject unknown fields with a clear error instead of ignoring them.
- [x] Keep `manage_link` working for one-at-a-time edits.

**Validation Gate 6:**

- Command / check: emulator test updates a card with a link and with a misspelled field.
- Expected result: the link is stored. The typo is a 4xx and the card is unchanged.
- If it fails: check the update schema's strip-unknown setting before the link writer.

### Phase 7: Look up people by handle

**Changes:**

- [x] Add `list_users` returning id, handle, and display name.
- [x] Accept handles in `assignedUserIds` on create and update, and store the real ids.

**Validation Gate 7:**

- Command / check: emulator test assigns `mhusk` without a raw id.
- Expected result: the card's assignee id matches that member. An unknown handle is rejected.
- If it fails: confirm household member handles in the auth/user store before changing the card writer.

### Phase 8: Matching field names

**Changes:**

- [x] `get_card_by_trello` accepts `trelloUrl` and `trelloShortLink` in addition to `url` and `shortLink`.
- [x] `search_cards` accepts `q` and `query`, and the published schema lists both.

**Validation Gate 8:**

- Command / check: tool-schema test plus an emulator call with each alias.
- Expected result: both names hit the same lookup. The schema no longer requires only `q` while the server also reads `query`.
- If it fails: compare the MCP schema file with the handler's parsed keys.

### Phase 9: Waiting on and check-back

**Changes:**

- [x] Add `waitingOn` and `checkBackAt` to the card model, MCP create/update, and the card detail UI.
- [x] Fire the existing webhook channel when `checkBackAt` arrives, with a distinct event name recorded in the webhook docs.
- [x] Leave each checklist item as one step. Do not overload a checklist line to mean both the wait and the next action.

**Validation Gate 9:**

- Command / check: emulator test sets a check-back in the past and runs the due/snooze job path. Assert one webhook and that status does not change unless the caller changes it.
- Expected result: the card can say who it is waiting on and when to look again. `pnpm ci:verify` passes.
- If it fails: inspect the scheduled job's query and index before the webhook sender. A new range field may need a composite index, which is a live Firebase step for Michael.

### Phase 10: Human walkthrough

**Changes:**

- [ ] [HUMAN] Against production, one area at a time: create an unscored agent card, retry a Trello short link, page a full list, read a date-only due in Eastern time, update links, assign by handle, and set a check-back.
- [ ] Fix any bug with a regression test, run `pnpm ci:verify`, deploy, and confirm live before checking the area off.

**Validation Gate 10:**

- Command / check: Michael's notes per area, plus a green Deploy run for each fix.
- Expected result: each area is confirmed live before the next area is checked off.
- If it fails: stay on that area. Do not start the next one.

### Final Phase: Documentation

**Changes:**

- [x] Update `README.md`, the MCP tool list, and `docs/` webhook and card-model notes for compact responses, paging, auto-score, duplicate rejection, date-only dues, aliases, `list_users`, and `waitingOn`.
- [x] Link this plan from `docs/IMPLEMENTATION_PLAN.md` by path. Do not copy it in.
- [x] Record any index or timezone pitfall found during execution.
  - **Index pitfall:** `scanDueCards` queries `cards` by `where('archived', '==', false).where('checkBackAt', '<=', nowIso)` and requires the new composite index `(archived ASC, checkBackAt ASC)` in `firebase/firestore.indexes.json` (must deploy indexes alongside the API).
  - **Timezone pitfall:** Legacy date-only dues saved as `T00:00:00.000Z` (or other UTC timestamps with `dueHasTime: false`) shift backward a calendar day in Americas timezones if formatted directly in `HOUSEHOLD_TIMEZONE`; compact responses normalize `dueHasTime: false` legacy timestamps to plain `YYYY-MM-DD` on read, calendar-date helpers extract the UTC date for legacy `dueHasTime === false` strings while storing new writes as plain `YYYY-MM-DD`, and `scripts/backfill-date-only-dues.ts` supports dry-run/`--apply` backfill in Firestore. Also confirm the `HOUSEHOLD_TIMEZONE` deployment secret matches the household's desired IANA zone.
- [ ] Mark these checkboxes done and set **Status** to `Complete` (pending Phase 3 decision and Phase 10 live verification).

**Final Validation Gate:**

- Command / check: `pnpm ci:verify`
- Expected result: clean pass, and the README tool list matches the shipped tools.

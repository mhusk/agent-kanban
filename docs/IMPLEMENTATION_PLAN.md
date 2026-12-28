# Implementation Plan: `agent-kanban`

Reference specification: [`docs/PRD.md`](PRD.md) · Agent rules: [`AGENTS.md`](../AGENTS.md) · Full historical v1/v1.1 step log: [`docs/archive/v1-v1.1-implementation-plan.md`](archive/v1-v1.1-implementation-plan.md)

All v1 (`M0`–`M4`) and v1.1 (`M5`–`M10`) milestones are complete. New work is tracked as individual feature plans in `docs/features/` and linked below without duplicating phase details here.

---

## Upcoming

All upcoming items live in `docs/features/` and wait for explicit go-ahead before implementation (following the phases and validation gates in each linked file).

| Feature | Status | Summary |
| :--- | :--- | :--- |
| [`card-detail-inline-edit.md`](features/card-detail-inline-edit.md) | Superseded | Folded into [`desktop-card-panel.md`](features/completed/desktop-card-panel.md). The four always-open metadata sections are retired. |
| [`markdown-description.md`](features/markdown-description.md) | Superseded | Folded into [`desktop-card-panel.md`](features/completed/desktop-card-panel.md). Formatted description is desktop-panel only. |
| [`trello-json-card-import.md`](features/trello-json-card-import.md) | Draft | Paste a Trello Export JSON card into New card to populate title, description, tags, due date, Trello link, checklists, and status. |
| [`webhook-filter-editing-and-rescore-ux.md`](features/webhook-filter-editing-and-rescore-ux.md) | Draft | Inline editing of webhook filters and routing in Settings, compact confirmation popover for the `r` rescore shortcut (single-card `card.rescore_requested`), and server-checked amber warnings when no active webhook listens for rescores. |
| [`recurring-card-end.md`](features/recurring-card-end.md) | Draft | Optional `endDate` and `maxOccurrences` on recurrence. The completion that would pass either limit marks the card done, keeps the rule for analytics, and stops schedule projection. |
| [`priority-escalation.md`](features/priority-escalation.md) | Phases 1–3 | Stored priority floor plus a computed score that rises as the due date nears, including while overdue. Firm dues climb faster than soft ones. The opt-in webhook is not built yet. |
| [`maintainability-refactor.md`](features/maintainability-refactor.md) | Implemented | No-behavior-change refactor for agent maintainability: shared route wrapper, visibility helpers, split large API/web files, modular MCP tools, and an agent code map. |
---

## Completed

### Feature Plans

- [`consolidate-card-dates.md`](features/consolidate-card-dates.md) — **Implemented.** Consolidates `deferUntil`, `followUpAt`, `checkBackAt`, and `actionableFrom` into canonical `nextActionAt` + `nextActionReason` alongside `due` (`dueFirm`, `dueHasTime`), adds `dueInDays` / `nextActionInDays`, structured `waitingOn` with non-blocking `WAITING_ON_MISSING_NEXT_ACTION` warnings, derived `attention` summaries, `checkBackCards` on `GET /api/cards/recurring`, zero-downtime single-field Firestore dual-sync, MCP consolidated inputs (`SHARED_VERSION` `0.4.0`), and unified Web UI.
- [`workos-mcp-oauth.md`](features/workos-mcp-oauth.md) — **Implemented.** WorkOS AuthKit / Connect OAuth 2.1 (`WORKOS_AUTHKIT_DOMAIN`) for multi-harness MCP connections (CIMD + DCR), metadata proxy at `/.well-known/oauth-authorization-server`, strict `/mcp`-only agent-stamped Connect JWT verification, auto-onboarded personal OAuth rows in Settings → Agent Connections, per-harness comment/activity attribution, Disconnect with optional `WORKOS_API_KEY` upstream revocation, local Re-enable, and fresh-consent auto-reactivation. Supersedes [`gemini-mcp-connector.md`](features/gemini-mcp-connector.md).
- [`gemini-mcp-connector.md`](features/gemini-mcp-connector.md) — **Superseded.** Replaced by [`workos-mcp-oauth.md`](features/workos-mcp-oauth.md); the in-app `/oauth/*` broker and `MCP_OAUTH_*` env vars have been removed.
- [`shipment-tracking.md`](features/shipment-tracking.md) — **Implemented.** Optional `shipments` on a card, carrier detection, `manage_card_shipment`, and Ship24 tracker create, webhook, and daily poll.
- [`checklist-yes-no.md`](features/checklist-yes-no.md) — **Implemented.** Checklist items are unanswered, yes, or no. The board chip stays yes/total. A repeating completion clears both marks and keeps each item due date.
- [`todo-column-priority-sort.md`](features/completed/todo-column-priority-sort.md) — **Complete.** To-Do ranks pinned cards, then priority score, due date, and created time. Saved drag positions are ignored in that column. Doing and Blocked keep a dragged position, including `Shift+↑` / `Shift+↓`.
- [`actionable-from.md`](features/completed/actionable-from.md) — **Complete.** Nullable card datetime `actionableFrom`. Null means actionable now. A future value stays on the board and in `snapshot.cards` so focus picks can skip it until that time. Date-only values resolve to 09:00 in `HOUSEHOLD_TIMEZONE`. No backfill, scanner, webhook, or new index.
- [`REQUEST_LOGS.md`](REQUEST_LOGS.md) — **Complete.** One structured Cloud Logging line per HTTP request (`surface`, credential `actorType`, route, status, latency). MCP `tools/call` adds tool name, outcome, and duration. No new Firestore writes.
- [`notes.md`](features/notes.md) — **Complete.** Household notes for agents: a `notes` collection, REST `/api/notes`, and seven MCP tools. Markdown body, shared tags, bidirectional note and card links, token search, an ordinary `index` tag, archive, and current-state export. No note webhooks. The desktop card detail lists linked notes the viewer can read and edits that note's title and body. Production list and search wait until the `notes` composite index is Enabled.
- [`weekly-analytics.md`](features/weekly-analytics.md) — **Complete.** Monday–Sunday factory-line analytics for visible cards: 8-week throughput split into one-off and recurring work, inflow versus outflow, WIP age, a completed-week drill-down, and a stale-card queue with inline Snooze, Move, and Archive. Shared by `GET /api/analytics/weekly` and MCP `get_weekly_analytics`. Desktop board opens it in a dialog; Mobile opens `/analytics`.
- [`checklist-item-due-dates.md`](features/completed/checklist-item-due-dates.md) — **Complete.** Optional calendar due date on each checklist item. An empty card due becomes the earliest open item date and clears when none remain. A firm due stays put, and a hand-set due stays put unless it already matches that earliest item date. A repeating completion shifts every item date forward by the card's step.
- [`desktop-url-filters.md`](features/completed/desktop-url-filters.md) — **Complete.** Desktop board filters are a compact `f` popover for one person and multiple tags, stored in `?person=` and `?tag=`. `x` clears them with Undo. Card selection is `Shift+X`.
- [`desktop-card-panel.md`](features/completed/desktop-card-panel.md) — **Complete.** Desktop board slide-over is a Trello-style card with click-to-edit title, markdown description, meta chips, and compact add-ons. Phone, List, and direct card URLs stay on the current page.
- [`desktop-schedule-menu.md`](features/desktop-schedule-menu.md) — **Complete.** Desktop card panel replaces the Dates, Repeat, and Snooze side buttons with one Schedule popover. Follow-up stays its own button.
- [`blocked-follow-up.md`](features/completed/blocked-follow-up.md) — **Complete.** Optional `followUpAt` datetime on blocked cards; `scanDueCards` returns the card to To-Do and emits `card.follow_up_due` when due.
- [`card-drag-reordering.md`](features/completed/card-drag-reordering.md) — **Complete.** Animated desktop Kanban drag-and-drop (`@dnd-kit` lifted hover preview and live card-parting), persisted manual `sortOrder` in To-Do, Doing, and Blocked, and `Shift+↑/↓` keyboard reordering.
- [`ios-home-screen-push.md`](features/completed/ios-home-screen-push.md) — **Complete.** Home Screen web push notifications and unread-count icon badge for due, overdue, unsnooze, follow-up, check-back, and @mention alerts.
- [`comment-at-agent.md`](features/completed/comment-at-agent.md) — **Complete.** `@handle` addresses the caller's own agent connection, stores `mentionedAgentConnectionIds` on the comment and the human `card.commented` webhook, and wakes each active subscription that connection owns.
- [`agent-api-feedback.md`](features/completed/agent-api-feedback.md) — **Complete.** Agent MCP/API reliability improvements: stripped `searchTokens`, `create_card` `{ id, cardUrl, card }`, compact/paged `list_cards` & `get_workspace_snapshot` (`compact`, `returned`, `limit`, `nextCursor`), duplicate `trelloShortLink` guard, plain `YYYY-MM-DD` date-only dues + webhook timezone metadata + backfill script, strict `update_card` (`links` + unknown-key rejection), `list_users` & `@handle` resolution, schema aliases (`query`, `trelloUrl`, `trelloShortLink`, `id`), `waitingOn` (string or `{ person, reason? }`) + `checkBackAt` (`card.check_back_due`), and MCP `0.2.0` + `no-store` headers (Phase 3 scoring kept optional per external-scorer rule and confirmed live).
- [`readable-schedule-cadence.md`](features/completed/readable-schedule-cadence.md) — **Complete.** Schedule tab (`Upcoming` and `All Recurring`) displays human-readable cadence sentences matching the card editor while keeping API `cadence` raw.

### v1.1 Milestones (M5–M10)

| Milestone | Steps | Summary | Status |
| :--- | :--- | :--- | :--- |
| **M5** | M5.1–M5.2 | Shared lowercase tag vocabulary (`GET /api/tags`, MCP `list_tags`, rename/merge), `TagPicker` autocomplete, case-insensitive filters & Settings Tag Manager | Done |
| **M6** | M6.1–M6.4 | Snooze (`deferUntil`), recurring auto-defer & `leadDays`, `Schedule` 5th tab (`Upcoming` + `All Recurring`), Pin & Request AI Rescore nudges, Firestore index & `scanDueCards` deploy gate | Done |
| **M7** | M7.1–M7.2 | Hardened bulk API & MCP (`bulk/complete`, visibility-grouped `cards.bulk_updated` batch events), multi-select (`Shift+Click` / mobile `Select`) & sticky Bulk Action Bar | Done |
| **M8** | M8.1–M8.2 | Trello-inspired desktop keyboard shortcuts (`j`/`k`/`x`/`c`/`m`/`l`/`d`/`s`/`h`/`p`/`r`/`g`+tab), Undo toast, inline quick-edit popovers, `Cmd+K` Command Palette & `?` cheatsheet | Done |
| **M9** | M9.1–M9.2 | Desktop horizontally scrollable Kanban Board (`>= 1024px`, `Board \| List` toggle), inline column Quick-Add, Card Detail slide-over drawer, cross-column drag-and-drop & 2D keyboard nav | Done |
| **M10** | M10.1–M10.2 | Full v1.1 E2E regression (`pnpm ci:verify`), updated repo docs (`README.md`, `docs/PRD.md`, `docs/DEPLOYMENT_SETUP.md`) & live production walkthrough | Done |

### v1.0 Milestones (M0–M4)

| Milestone | Steps | Summary | Status |
| :--- | :--- | :--- | :--- |
| **M0** | M0.1–M0.8 | Monorepo, shared Zod schemas, deny-all Firestore/Storage rules, Express Cloud Functions v2, WorkOS AuthKit + emulator RSA auth, PWA shell, CI/CD & prod provisioning | Done |
| **M1** | M1.1–M1.6 | Core Card CRUD, visibility isolation, checklists, link attachments, full-text token search, `@mention` comments, recurring resets, mobile PWA views, Quick-Add & Card Detail | Done |
| **M2** | M2.1–M2.3 | User-owned Agent Connections, hashed `ak_` API keys, `X-Agent-Name` attribution, bulk priority updates, smart queries, workspace snapshot & Settings management | Done |
| **M3** | M3.1–M3.4 | Shared REST/MCP handlers, Streamable HTTP `/mcp` + RFC 9728 metadata, agent loop suppression, `GET /api/events`, encrypted filtered webhooks with retries & scheduled jobs | Done |
| **M4** | M4.1–M4.6 | GCS signed-URL photo/PDF attachments, client-side image compression, PWA installability/offline/a11y polish, self-hosting docs, smoke script & v1 production launch | Done |

For the full historical deliverables, locked decision tables, and validation gates for `M0`–`M10`, see [`docs/archive/v1-v1.1-implementation-plan.md`](archive/v1-v1.1-implementation-plan.md).

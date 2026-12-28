# PRD: `agent-kanban` (v2.0 — Implementation Ready)

*v2.0, Public Open-Source Spec. Repo: `mhusk/agent-kanban` (MIT License).*

## 1. Project Brief & Product Thesis

Paying ~$120/yr for Trello Standard (2 users) comes with an API that is awkward for AI agents (dual ID formats, no server-side due-date queries, no native recurring-card resets, and polling instead of event triggers). More fundamentally, Trello relies on manual list-shuffling, which leads to card bloat and clutter.

**`agent-kanban`** replaces Trello with a small, private, **agent-first task system** on **Firebase, Node.js, and WorkOS**, built for a single household and any AI agent harness each user plugs in (Claude, ChatGPT, custom API/webhook bots, etc.). Instead of multiple boards and manual lists, `agent-kanban` uses **one unified pool of cards** sliced by tags, fixed execution states (`todo`, `doing`, `blocked`, `done`), and **continuous AI reprioritization** (Bring Your Own Agent). Agents reprioritize open cards daily—and on new card creation—so humans only focus on the top few concrete actions.

- **Timeline:** Iterative, non-deadline-driven build-in-public project.
- **Cutover:** Run in parallel with Trello until proven; cancel Trello prior to the next annual renewal.
- **Open Source:** Public building-in-public monorepo designed for easy single-household self-hosting, with all configuration, timezone, secrets, and user data kept strictly outside the repository.

### Success Metrics

- Household runs on `agent-kanban` daily and retires Trello prior to renewal.
- Existing household automation bots migrated (e.g., Chief of Staff, Meal & Grocery, Email Triage).
- Hosting cost on Firebase Blaze well under $120/yr (budget alert at $5/mo).
- Daily `To-Do` view stays uncluttered by surfacing the top ~5 AI-ranked cards by default.

### Non-Goals

Multi-tenant SaaS, billing, marketplaces, native iOS/Android apps, email notifications, built-in LLM orchestration, or Trello feature parity.

---

## 2. Locked Architectural Decisions (v1.1 -> v2.0)

| Area | Decision | Rationale |
| :--- | :--- | :--- |
| **Data Structure** | **Single unified card pool** sliced by tags/views (no boards or custom lists). | Eliminates board-switching on mobile and simplifies cross-cutting agent queries. |
| **Workflow & Clutter** | Fixed states (`todo`, `doing`, `blocked`, `done`) + **`0–100` `priorityScore`** and `priorityReason`. UI shows top 5 `todo` cards by default. | Replaces manual `Back-Log`/`To-Do` shuffling and WIP-limit overrides with continuous AI ranking; `0–100` avoids renumbering writes on mid-day inserts. |
| **Prioritization Engine** | **Bring Your Own Agent (BYOA).** | Keeps `agent-kanban` a fast, cheap, LLM-agnostic data and event layer. |
| **People & Visibility** | Configurable household roster; card-level **`assignedUserIds[]`** (drivers) and **`awareUserIds[]`** (viewers). | Scales cleanly from 2 adults to an entire household; replaces per-board ACLs cleanly. |
| **API-First Layer** | **All reads and writes** (human UI and agents) go through the Cloud Functions API. | Single source of truth for permissions, validation, activity logs, and webhooks; Firestore client SDK locked down. |
| **Auth** | **WorkOS AuthKit** for human login and MCP OAuth 2.1; revocable **API keys** for non-OAuth harnesses. | One identity and JWT verification pipeline (JWKS) on the backend. |
| **Agent Permissions** | **User-Owned (Delegated):** every agent connection and webhook belongs to an `ownerUserId` and inherits their card visibility. | Aligns 1:1 with MCP OAuth; zero extra ACL logic; scales as each user adds their own agents. |
| **Due Dates** | **Optional** (no 14-day default), with `dueFirm` (`true` = real consequences if missed) and `dueHasTime`. | Prevents artificial defaults from firing false `due_soon`/`overdue` webhooks and misleading agents. |
| **Recurring Cards** | **In-place reset** via a `recurrence` rule on the card itself. | Preserves one permanent URL and full comment history while resetting checklists and advancing the due date on completion. |
| **Events & Loops** | Webhooks fire on **human actions** and **scheduled time events** only; agent writes suppress webhooks. Per-subscription filtering (`eventTypes`, `tags`, `status`, `assigned`). | Prevents infinite agent loops and avoids wasting automated agent runs / token budgets. |
| **Repo & CI/CD** | Public **monorepo** (`mhusk/agent-kanban`) deployed via **GitHub Actions**. | Keeps web UI, API, MCP server, and shared types in sync. |

---

## 3. Users & Agents

- **Household Humans (expandable family roster):** Full v1 users from day one via a mobile-friendly PWA. Can view, create, edit, comment (`@mention`), change state, complete, and upload files. Any user may connect their own AI agents.
- **Chief of Staff Bot:** Primary daily reprioritization engine, morning briefs, calendar-to-card linking, and mid-day triage.
- **Meal & Grocery Bot:** Weekly meal plan and recurring grocery checklist management.
- **Email Triage Bot & Future Harnesses:** Creates/updates cards from external workflows. All agents operate via their owner's platform connection and sign every write with their `agentName` (e.g., `"Chief of Staff via Automation Bot (agent)"`).

---

## 4. Scope

| Phase | Features |
| :--- | :--- |
| **MVP (v1)** | Monorepo + GitHub Actions CI/CD; WorkOS AuthKit login + household user allowlist; unified card pool with fixed states (`todo`, `doing`, `blocked`, `done`), tags, `assignedUserIds` / `awareUserIds`; `priorityScore` (`0–100`) + `priorityReason` with bulk priority update; optional due dates (`dueFirm`, `dueHasTime`); comments with `@mentions`; checklists with toggling; in-place recurring card resets; link attachments + real file uploads (photos/PDFs, 10 MB limit) via GCS signed URLs; full-text token search (titles, descriptions, checklists); activity log with `lastTouchedAt` and `enteredStatusAt`; REST API + MCP server over shared handlers; user-owned agent connections (MCP OAuth + API keys); filtered webhooks (`Bearer` or `HMAC`) + 30-day polling fallback; minimal mobile-friendly PWA (Top 5 `To-Do` default view, tag/person filters). |
| **Later** | One-time Trello import; mobile drag-and-drop; comment search; per-person priority scores (if shared-card ranking conflicts arise); household-wide auto-visibility tags; additional UI polish. |
| **Out of Scope** | Native mobile apps; email notifications; multi-board/custom-list hierarchies; hard WIP caps; built-in LLM calls; multi-tenant SaaS / billing. |

---

## 5. Functional Requirements

### Cards, States & Views

- **States:** Every card has one `status`: `todo`, `doing`, `blocked`, or `done`.
- **Visibility:** A user can read/write a card if their `userId` is in `assignedUserIds` (one or more drivers) or `awareUserIds` (viewers).
- **Prioritization:** Single `priorityScore` (`0–100`, nullable when newly created/unscored) and `priorityReason` (short string). Default `To-Do` sort: pinned, then `priorityScore DESC` (nulls last), `due ASC` (nulls last), `createdAt ASC`. A stored `sortOrder` does not change that order. UI displays the top 5 `To-Do` cards with remaining cards collapsed beneath.
- **Checklists:** Each item is unanswered, yes (`checked: true`), or no (`declined: true`). Both marks cannot be true. An item stored without `declined` reads as `declined: false`. Only a yes counts as done. The board chip stays yes/total.
- **Due Dates:** Optional. Stored in UTC ISO 8601 with `dueFirm` (boolean—indicates real consequences if missed) and `dueHasTime` (boolean). Date-only dues evaluate to end-of-day in the configured household IANA timezone (`HOUSEHOLD_TIMEZONE`, DST-aware). A checklist item may store its own calendar date (`YYYY-MM-DD`). When the card has no due date, the card due becomes the earliest open item date and `dueHasTime` is false. Later checklist edits keep moving that derived date, and checking, deleting, or clearing the last open dated item clears it. A firm due (`dueFirm: true`) stays in place. A due set on the card also stays in place, except a date-only due whose calendar day already matches the earliest open item date: later checklist edits keep treating that one as derived, because the card stores no flag for who set the due. A repeating completion still shifts dated items and then sets the card due from the earliest open item.
- **Stable Identity:** One permanent card ID and human URL (used in calendar events). Optional `trelloUrl` and `trelloShortLink` fields allow resolving legacy links during parallel run.
- **Auto-Archive:** Non-recurring `done` cards auto-archive after `N` days (default: 30).

### Recurring Cards (In-Place Reset)

- Any card may carry a `recurrence` rule (cron/calendar schedule like *"Saturday 7:00 AM"* or interval-after-completion like *"30 days after done"*, evaluated in the card's or household's configured IANA timezone).
- **On completion (`status -> done`):**
  1. Log a `card.completed` entry in `activity` (preserving the completion record).
  2. Clear every checklist item back to unanswered (`checked` and `declined` both false). Item due dates stay on the item. When any item has a calendar date, shift every dated item forward by the card's recurrence step first, then set the card due date to the earliest of those dates.
  3. When no checklist item has a date, compute and set the next `due` date from the recurrence rule.
  4. Reset `status` to `todo` and clear `priorityScore` / `priorityReason` so the next agent pass rescores it.
  5. Keep all comments, attachments, and the permanent card URL intact.

### Comments, Attachments & Activity

- **Comments:** Humans and agents read/write comments; each shows its author (e.g., `"Sam Rivera"` or `"Chief of Staff via Automation Bot (agent)"`). `@mentions` of household users are parsed into `mentions[]`. `@mentions` of the commenter's own agent connections are parsed into `mentionedAgentConnectionIds`. A human mention wakes each active webhook subscription that connection owns, using the existing `card.commented` delivery (card fields, `commentId`, and `text`). Agent-authored comments store the ids and emit no webhook.
- **Attachments:** Link attachments stored directly on the card (`links[]`). File uploads (images and PDFs, max 10 MB) stored in Cloud Storage via short-lived signed upload/download URLs minted by the API after verifying card visibility.
- **Activity Log:** Records actor (`human` or `agent` + `agentName` + `platform`), action, field diff (`from`/`to`), optional `note` ("why"), and timestamp.

---

## 6. API, MCP & Agent Events

### Auth & Identity

- **Humans:** WorkOS AuthKit JWT in `Authorization: Bearer <jwt>`.
- **Agents:**
  - **MCP OAuth 2.1:** WorkOS AuthKit JWT for the web app client (mapped to `ownerUserId`). Gemini’s custom connector uses the confidential client in [`docs/features/gemini-mcp-connector.md`](features/gemini-mcp-connector.md). That client’s access tokens are accepted in addition to the web app JWT.
  - **API Keys:** Platform-level revocable, hashed key bound to an `ownerUserId` (e.g., an owner's `"Automation Bot"` connection with an optional editable `defaultAgentName`).
  - Every agent request resolves `agentName` from HTTP header `X-Agent-Name`, MCP `agentName` argument, or the connection's `defaultAgentName` so actions are logged as `"<agentName> via <platform> (agent)"` (or `"<platform> (agent)"` when both match).
- **Visibility Enforcement:** Every API/MCP query automatically filters to cards where `ownerUserId` is in `assignedUserIds` or `awareUserIds`.

### Core Endpoints & MCP Tools

*(MCP server wraps the exact same handler functions as the Express REST API.)*

- **Read:** List cards (filters: `status`, `tag`, `assignedTo`, `awareOf`, `dueBefore`, `dueAfter`, `updatedSince`, `archived`); get card by ID or legacy Trello URL; search (tokenized title/description/checklists); activity log (card or global); **smart queries** (`overdue_or_due_within_days`, `stale_in_todo_days`); **workspace snapshot** (all open cards with scores, dues, and last activity in one call); **weekly analytics** (`GET /api/analytics/weekly`, MCP `get_weekly_analytics`) for Monday–Sunday throughput, inflow versus outflow, WIP age, the selected week's completed cards, and a stale-card queue. Weeks use `HOUSEHOLD_TIMEZONE`. **Household notes** (`GET /api/notes`, `GET /api/notes/search`, `GET /api/notes/export`, `GET /api/notes/:id`, MCP `list_notes`, `search_notes`, `export_notes`, `get_note`): markdown title and body, shared tags, and bidirectional links to notes and cards. Agents start at tag `index`. Every card, note, and activity read is limited to rows whose `visibleToUserIds` contains the caller.
- **Write:** Create, update, change status, complete, archive; add comment; checklist CRUD + item toggle; attach link; request signed URL for file upload/download; **bulk priority update** (`PATCH /cards/priorities` taking `[{ cardId, priorityScore, priorityReason }]`) and bulk status/field updates. Note create, update, and archive (`POST /api/notes`, `PATCH /api/notes/:id`, `POST /api/notes/:id/archive`, MCP `create_note`, `update_note`, `archive_note`) share those handlers. `update_card` accepts `linkedNoteIds`. Note writes do not emit events.
- **Reliability:** Idempotency keys on create and bulk endpoints; optional `ifUpdatedAt` precondition on updates; optional `note` ("why") on every write.

### Agent Events & Webhooks

- **Trigger Policy:** Events publish **only on human actions** (all household users treated equally) and **scheduled time checks** (`card.due_soon`, `card.overdue`). Agent-initiated writes do **not** emit webhooks, preventing loops. Household note creates, updates, archives, and link edits emit no events for human or agent actors. A human change to a card's `linkedNoteIds` still emits `card.updated`.
- **Event Types:** `card.created` (triggers mid-day AI scoring), `card.updated`, `card.status_changed`, `card.commented` (includes `mentions[]`, `mentionedAgentConnectionIds`, `commentId`, and `text`, plus the usual card fields), `card.completed`, `card.due_soon` (default 2 days in `HOUSEHOLD_TIMEZONE`), `card.overdue` (fires once when past due, or configurable daily), `card.follow_up_due` (`scanDueCards` releases an elapsed blocked follow-up to `todo`).
- **Subscriptions (User-Owned):** Managed via API/MCP (listed in UI). Each subscription specifies:
  - `ownerUserId`, `webhookUrl` (HTTPS to a public internet host; emulator and test may use `http://127.0.0.1` or `http://localhost`)
  - `authType`: `standard_webhooks` (Standard Webhooks `whsec_` signing for Grok/standard receivers), `bearer` (for routine/bearer-authenticated triggers), or `hmac` (signed body + timestamp for custom harnesses)
  - Encrypted secret (envelope-encrypted via a master key in Secret Manager)
  - **Filters:** `eventTypes[]`, plus optional `tags[]`, `statuses[]`, `assignedUserIds[]`, `mentionedUserIds[]`, or `mentionedConnectionIds[]`. A `card.commented` event is also delivered to each active subscription whose `connectionId` is in `mentionedAgentConnectionIds`. Settings and `PATCH /api/subscriptions/:id` can set that `connectionId` without changing the URL or filters. `card.created` stays a valid filter.
- **Delivery & Fallback:** Delivery resolves the webhook host and records a failed attempt when any address is not a public internet address. Redirects are not followed. Retries with exponential backoff (`1m`, `5m`, `15m`, `60m`, max 5 attempts) using the same `eventId` for receiver idempotency. `scanDueCards` sweeps due deliveries every 15 minutes, so a retry waits at most 15 minutes past its `nextAttemptAt`. Polling fallback `GET /events?since=<cursor>` retained for 30 days.

---

## 7. Architecture & Monorepo Layout

### Stack

- **Firebase Hosting** (React/TypeScript mobile-first PWA)
- **Cloud Functions v2 (Node.js / Express)** — REST API, MCP server, scheduled jobs, and webhook dispatcher
- **Cloud Firestore** — locked down via security rules (`allow read, write: if false;`); accessed exclusively by the API using Admin SDK
- **Cloud Storage** — accessed exclusively via API-minted signed URLs
- **WorkOS AuthKit** — human SSO + MCP OAuth 2.1
- **Google Secret Manager** — master webhook encryption key, WorkOS configuration/secrets

### Monorepo Structure (`mhusk/agent-kanban`)

```text
agent-kanban/
├── apps/
│   ├── web/              # Mobile-first PWA (WorkOS AuthKit client, REST client)
│   └── api/              # Cloud Functions v2 (Express REST, MCP server, cron, webhooks)
├── packages/
│   └── shared/           # Zod schemas, TypeScript types, recurrence & search helpers
├── firebase/             # firestore.rules, storage.rules, firestore.indexes.json
└── .github/workflows/    # CI (lint, typecheck, emulator tests) + CD (Firebase deploy)
```

### Firestore Data Model

- `users/{userId}`: `workosUserId`, `email`, `displayName`, `handle` (for `@mentions`), `role` (`admin` | `member`), `createdAt`
- `cards/{cardId}`: `title`, `description`, `status` (`todo`|`doing`|`blocked`|`done`), `tags[]`, `assignedUserIds[]`, `awareUserIds[]`, `visibleToUserIds[]`, `priorityScore` (0–100 | null), `priorityReason`, `due`, `dueFirm`, `dueHasTime`, `nextActionAt` (canonical nullable ISO datetime; legacy documents derive it from `deferUntil`/`followUpAt`/`checkBackAt`/`actionableFrom`), `nextActionReason` (`waiting_on_person`|`deferred`|`not_yet_actionable`|`follow_up` | null), `waitingOn` (`{ person, reason, since }` | null; legacy strings parse cleanly), `actionableFrom`/`deferUntil`/`followUpAt`/`checkBackAt` (dual-synced single active legacy fields for zero-downtime indexes and scanner queries), `recurrence` (`cron` or `interval_after_completion`, optional `timezone`, `autoDefer`, `leadDays` | null), `pinned`, `lastCompletedAt`, `links[]`, `shipments[]` (up to 10 packages; omitted documents read as `[]`; Ship24 fills tracker id, status, ETA, and last event — see `docs/features/shipment-tracking.md`), `linkedNoteIds[]`, `checklists[]` (each item has `checked` and `declined`; omitted `declined` reads as false; each item may include `due` as `YYYY-MM-DD` or null), `archived`, `enteredStatusAt`, `lastTouchedAt`, `createdBy`, `updatedAt`, `searchTokens[]`, `trelloUrl`, `trelloShortLink`, `dueSoonNotifiedAt`, `overdueNotifiedAt`. Read responses (`PublicCard` / `CompactCard`) also include derived `attention` (`{ state, resurfaces, overdue, dueSoon }`). See [`docs/features/consolidate-card-dates.md`](features/consolidate-card-dates.md).
- `shipmentIndex/{id}`: lookup from a Ship24 tracker id or tracking number to `{ cardId, trackingNumber, trackerId, active, lastSyncedAt }`
- `ship24Usage/{YYYY-MM}`: UTC monthly count of Ship24 trackers created (cap 10)
- `notes/{noteId}`: `title`, `body` (markdown, max 20,000 characters), `tags[]`, `linkedNoteIds[]`, `linkedCardIds[]`, `assignedUserIds[]`, `awareUserIds[]`, `visibleToUserIds[]`, `archived`, `createdAt`, `updatedAt`, `createdBy`, `updatedBy`, `searchTokens[]`. Id format is `note-<uuid>`. The index is an ordinary note tagged `index`, not a separate document type.
- `cards/{cardId}/comments/{commentId}`: `actorType`, `actorId`, `agentName`, `platform`, `text`, `mentions[]`, `mentionedAgentConnectionIds[]`, `createdAt`
- `cards/{cardId}/attachments/{attachmentId}`: `storagePath`, `fileName`, `contentType`, `size`, `uploadedBy`, `createdAt`
- `activity/{activityId}`: `cardId`, `visibleToUserIds[]`, `actorType`, `actorId`, `agentName`, `platform`, `action`, `diff`, `note`, `createdAt`
- `agentConnections/{connectionId}`: `ownerUserId`, `platform`, `defaultAgentName`, `handle`, `authType` (`oauth`|`api_key`), `keyPrefix`, `hashedKey`, `revoked`, `rotatedAt`, `createdAt`
- `subscriptions/{subscriptionId}`: `ownerUserId`, `connectionId`, `webhookUrl`, `authType` (`bearer`|`hmac`|`standard_webhooks`), `encryptedSecret`, `filters` (`eventTypes`, `tags`, `statuses`, `assignedUserIds`, `mentionedUserIds`, `mentionedConnectionIds`), `active`, `lastDelivery`
- `events/{eventId}`: `type`, `cardId`, `visibleToUserIds[]`, `actor`, `note`, `payload`, `createdAt`, `deliveries`

### Firestore indexes

Composite indexes live in `firebase/firestore.indexes.json` and deploy with `firestore:indexes`. v1.1 adds `cards` (`archived ASC`, `deferUntil ASC`) for the snooze wake-up query. Household notes add `notes` (`visibleToUserIds` CONTAINS, `archived ASC`, `updatedAt DESC`). Production note list and search return `FAILED_PRECONDITION` until that index is **Enabled**. The earlier composites stay: visible-card list and priority ordering, visible cards by `updatedAt`, status plus `enteredStatusAt`, archived cards by `due`, activity, events, subscriptions, and webhook delivery retries. A missing `deferUntil` index makes `scanDueCards` fail with `FAILED_PRECONDITION` until the index is **Enabled**. Type-filtered event polls add `events` (`visibleToUserIds` CONTAINS, `type` ASC, `createdAt` ASC). Note and card scans that include both archived and active rows add `notes` and `cards` (`visibleToUserIds` CONTAINS, `updatedAt` DESC). Those queries return `FAILED_PRECONDITION` until the new composites are **Enabled**. `.github/workflows/deploy.yml` deploys `firestore:indexes` with the rest of the app.

### Scheduled Jobs (Cloud Functions)

- **Every 15 minutes:** Wake elapsed snoozes first (`archived == false`, `deferUntil <= now`): clear `deferUntil` and emit `card.unsnoozed` once per snooze cycle. Then check `card.due_soon` and `card.overdue` (idempotent flags on the card so events don't duplicate). Skip `card.due_soon` while `deferUntil` is still in the future.
- **Daily:** Auto-archive non-recurring `done` cards older than 30 days; clean up `events` older than 30 days; daily Firestore export backup.

---

## 8. Milestones & Parallel Migration

| Milestone | Target Size | Done When |
| :--- | :--- | :--- |
| **M0: Monorepo, CI/CD & Auth** | 2–3 days | Public `mhusk/agent-kanban` repo (MIT), GitHub Actions deploy pipeline, Firebase project with locked Firestore rules, WorkOS AuthKit login working for household members, fake seed data. |
| **M1: Core API & Minimal PWA** | 1–1.5 weeks | Full card CRUD via API (`status`, `tags`, `assigned`/`aware`, `dueFirm`, checklists, comments with `@mentions`, token search, in-place recurring resets); mobile PWA shows Top 5 `To-Do` + filters. |
| **M2: Agent Connections & Prioritization API** | 1 week | User-owned API keys + `X-Agent-Name` logging, bulk `PATCH /cards/priorities`, smart queries, workspace snapshot. Chief of Staff agent can run daily reprioritization and briefs. |
| **M3: MCP Server & Filtered Webhooks** | 1.5–2 weeks | MCP server (WorkOS OAuth + API key) over REST handlers; `Bearer`/`HMAC` webhook dispatcher with tag/status filters + polling fallback; `card.created` triggers mid-day scoring; `due_soon`/`overdue` cron active. |
| **M4: File Uploads, Onboarding & Polish** | 1 week | GCS signed-URL photo/PDF uploads (10 MB limit, client-side photo resize); PWA installability polish; household users + Chief of Staff running daily. |
| **M5: Parallel Run** | 4+ weeks | Run alongside Trello; recreate active cards organically (storing `trelloUrl` where helpful); migrate Meal & Grocery and Email Triage bots. |
| **M6: Cutover** | Before renewal | Turn off Trello auto-renew and cancel subscription once proven. |

---

## 9. Key Risks & Mitigations

- **Shared-card visibility gap:** Under user-owned connections, if one household member creates a `#groceries` card without adding the other adult(s) to `awareUserIds`, a bot owned by another member won't see it. *Mitigation:* Default new cards in the UI with a "Share with household" toggle (**default ON**) that adds other household members to `awareUserIds`.
- **Public repo secret & PII leaks:** No `.env` files, keys, project IDs, personal names, home location/timezone, or real household data in git; automated hygiene check in CI; GitHub secret scanning enabled; all secrets in Secret Manager; fake seed data only.
- **Blaze / Storage cost spikes:** $5/month budget alert; 10 MB per-file cap with client-side image compression; event-driven webhooks eliminate heavy bot polling.
- **Webhook security & replay:** HTTPS only; `Bearer` or timestamped `HMAC` signatures; unique `eventId` on retries; revocable secrets.
- **Scope creep toward Trello parity:** Keep `agent-kanban` opinionated—add features only when daily use demands them.

---

## 10. v1.1 Addendum: Agent-First Triage, Schedules & Desktop Speed

Building on the v1 foundation (`M0`–`M4`), v1.1 removes daily friction for human triage on desktop and mobile while tightening the shared data contract for BYOA agents:

- **Shared Tag Vocabulary & Hygiene:**
  - Normalize tags to trimmed lowercase on write (`normalizeTag` / `normalizeTags`) while keeping case-insensitive matching in API filters, UI filters, and webhook `filters.tags[]` for backwards compatibility with pre-v1.1 cards.
  - Expose visibility-scoped, frequency-sorted tags via `GET /api/tags`, MCP `list_tags`, and `tags[]` inside `GET /api/workspace/snapshot`.
  - Provide a reusable `TagPicker` autocomplete component across Quick-Add, Card Detail, bulk tagging, and quick popovers, plus a Settings Tag Manager (`POST /api/tags/rename`) to rename, merge, or delete tags across visible cards.
- **Snooze (`deferUntil`), Recurring Auto-Defer & `Schedule` View:**
  - Historically stored via `deferUntil`, `followUpAt`, `checkBackAt`, and `actionableFrom`; now consolidated onto canonical `nextActionAt` + `nextActionReason` (`'waiting_on_person' | 'deferred' | 'not_yet_actionable' | 'follow_up'`) alongside `due`, with single-active-field dual-sync for zero-downtime indexes and `scanDueCards` queries (see [`docs/features/consolidate-card-dates.md`](features/consolidate-card-dates.md)).
  - Add `lastCompletedAt` on cards, plus optional `autoDefer` (default `true`) and `leadDays` on recurrence rules.
  - On recurring card completion (`autoDefer !== false`), automatically compute the next deferred resurface using explicit `leadDays` or a cadence smart default (`0` days for daily / `< 7` days, `1` day before for weekly / `7–13` days, `3` days before for monthly / `>= 14` days).
  - Hide cards with `nextActionReason: 'deferred'` and `nextActionAt > now` from the default `To-Do` view and separate them into `deferredCards[]` in `workspaceSnapshot`. The 15-minute `scanDueCards` cron clears elapsed deferred timestamps and emits `card.unsnoozed` so agents score cards right as they resurface.
  - Add a 5th `Schedule` (`/schedule`) tab with two modes: **Upcoming** (grouped into *Due / Active Now*, *Next 7 Days*, *Next 30 Days*, and *Later*, including snoozed cards, follow-ups, check-backs from `checkBackCards`, and projected recurring occurrences) and **All Recurring** (master cadence list with `lastCompletedAt`, next due, wake-up date, and quick actions). Both modes show the same cadence sentences as the card editor (for example `Every Sunday at 5:00 AM`). The API `cadence` field remains the raw rule. On the desktop board, Schedule opens in that same panel as a dialog instead of replacing the board.
- **Blocked follow-up (`nextActionReason: 'follow_up'` / legacy `followUpAt`):**
  - Available on blocked cards, separate from `due`. `scanDueCards` releases an elapsed follow-up to `todo`, clears the date, and emits `card.follow_up_due`.
- **Actionable from (`nextActionReason: 'not_yet_actionable'` / legacy `actionableFrom`):**
  - Separate from `due` and `deferred`. Null means the card is actionable now and `due` is only the deadline. A future value tells focus picks to skip the card until that time while staying in `snapshot.cards` and on the board. A `YYYY-MM-DD` value resolves to 09:00 in `HOUSEHOLD_TIMEZONE`.
- **Human Priority Nudges (BYOA-Respecting):**
  - Keep agents as sole owners of numeric `priorityScore` (`0–100`). Humans steer priority via `pinned: boolean` (sorts pinned cards at the top of `To-Do`, survives nightly `bulk_update_priorities`, auto-clears on completion/archive) and **Request AI Rescore** (`POST /api/cards/:id/rescore`, clearing score/reason and emitting `card.rescore_requested`).
- **Multi-Select & Hardened Bulk Safety:**
  - Expand `PATCH /api/cards/bulk` with assignee/aware deltas, `nextActionAt` / `nextActionInDays` / `nextActionReason` (REST keeps legacy `deferUntil` / `followUpAt` / `checkBackAt`), `pinned`, and `rescoreRequested`; reject `status: 'done'` on recurring cards in `PATCH /api/cards/bulk` in favor of recurring-safe `POST /api/cards/bulk/complete` (and MCP `bulk_complete_cards`).
  - Emit a single visibility-grouped `cards.bulk_updated` batch event per distinct `visibleToUserIds` set instead of `N` individual `card.updated` events, preventing webhook storms while preserving strict visibility isolation and agent loop suppression.
  - Add desktop hover / `Shift+Click` / `Shift+X` multi-select, mobile `Select` mode, and a sticky Bulk Action Bar.
- **Trello-Inspired Desktop Shortcuts & `Cmd+K` Command Palette:**
  - Keep the focused `max-w-xl` single-column layout in Mobile mode and add keyboard-first triage (`j`/`k` cursor, `Shift+X` select, `Enter`/`o` open, `Esc` clear/close, `n` new card, `/` search, `Cmd+K`/`Ctrl+K` command palette, `?` cheatsheet, `g` + `t`/`a`/`r`/`d`/`s` navigation). On the desktop board, `f` opens people and tag filters and `x` clears them.
  - Support instant single-key actions and inline quick-edit popovers (`c` archive with Undo toast, `m` members, `Space` assign-to-me, `l` tags, `d` due date, `s` status, `h` snooze, `p` pin, `r` rescore, `Shift+Enter`/`v` complete with Undo toast) consistently across multi-selected cards, the focused/hovered list card, and Card Detail.
- **Desktop Horizontally Scrollable Kanban Board (`>= 1024px`):**
  - Provide a desktop-only view menu beside the wordmark (hotkey `b` toggles Board and Mobile, persisted in `localStorage`). The options are Board, Mobile, and disabled List and Calendar items marked coming soon. Mobile is the phone layout. The menu defaults to Board at `>= 1024px` and stays hidden below that width.
  - Render 4 fixed status columns (**To-Do** with a crisp visual divider after Pinned + Top 5 and collapsible rest, **Doing**, **Blocked**, and **Done** with an archived toggle) plus an optional toggleable **Snoozed** column in a full-width `overflow-x-auto` layout (`w-80` independently scrollable columns).
  - Support cross-column drag-and-drop (multi-select aware; dropping onto `Done` runs recurring-safe `complete`/`bulk/complete`; dragging out of `Snoozed` wakes the card; dropping onto `Snoozed` opens Snooze presets; To-Do order of pinned, then `priorityScore` descending, `due` ascending, and `createdAt` ascending (a stored `sortOrder` does not change that order), and within-column drag and `Shift+↑` / `Shift+↓` for Doing and Blocked), inline `+ Add a card` column composers (defaulting "Share with household" ON + the active people and tag filters, plus `"More options…"` -> `QuickAddModal`), a slide-over card panel that preserves board scroll and filters (click-to-edit title, markdown description, meta chips, compact add-ons, and linked notes in the attachments list whose titles open a title-and-body editor saved with `PATCH /api/notes/:id`; the phone, desktop List, and a direct or reloaded `/cards/:id` keep the current card page), and 2D keyboard navigation (`ArrowLeft`/`ArrowRight` across columns, `[` / `]` or `Shift+ArrowLeft`/`Shift+ArrowRight` to move cards across columns). Due date, next action / resurface reason, structured waiting on, and repeat all live in one Schedule add-on (`Due`, `Next action`, `Repeat`).
  - On the desktop board, hide the always-visible filter bar. `f` opens a people and multi-tag filter (tags combine with AND) and writes `?person=` (handle or `me`) and `?tag=` (sorted, comma-separated). `x` clears those params, shows an Undo toast, and leaves search, Show Snoozed, and Include archived alone. Active filters show removable chips, expand To-Do past the Top 5, and a zero-match banner. Opening the card panel, Schedule, or Settings keeps the query. Phone and Mobile list views keep their in-memory filter bar and ignore those params.
- **Home Screen Web Push & Icon Badges:**
  - Declarative Web Push (`web_push: 8030`) with a custom Workbox `injectManifest` service worker fallback for iPhone Home Screen PWAs (as well as desktop and Android browsers).
  - Narrow 6-event scope: `card.due_soon`, `card.overdue`, `card.unsnoozed`, `card.follow_up_due`, and `card.check_back_due` deliver to `assignedUserIds ∩ visibleToUserIds` (aware-only viewers stay silent), and human `card.commented` `@mentions` deliver to `payload.mentions ∩ visibleToUserIds` excluding the author. Payloads show a short label title plus the card title (keeping comment text off the lock screen).
  - Shared per-user `unreadCount` icon badge (`app_badge`) resets via `POST /api/push/ack` and `clearAppBadge()` whenever any granted client becomes visible. Agent writes remain completely silent, and email notifications stay out of scope.

### v1.1 rollout

A production deploy of current `main` publishes Firestore rules and indexes, Storage rules, Cloud Functions, and Hosting together. The PWA and API then include shared tags, Schedule, snooze and recurring auto-defer, pin and rescore, bulk complete, and the desktop board. Wake-up is not live until the `cards` (`archived ASC`, `deferUntil ASC`) index shows **Enabled** and `scanDueCards` runs without a missing-index error. Confirm that in production before relying on `card.unsnoozed`. This document does not record a production index build time.

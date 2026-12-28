# agent-kanban

An **agent-first, mobile-first Kanban board** built to be operated jointly by people and AI agents. Human household members capture and prioritize tasks from an installable PWA, while AI assistants interact natively over a **Streamable HTTP MCP server**, **REST API**, **filtered Standard Webhooks/Bearer/HMAC webhooks**, and an **incremental event polling API**.

Built cleanly for public self-hosting on Firebase (Cloud Functions v2, Firestore, Cloud Storage, Hosting) and WorkOS AuthKit.

---

## v1.1

v1.1 adds human triage on top of the v1 card, agent, and webhook contract. The shared handlers are the same for REST and MCP.

- **Shared tags.** Writes normalize tags to trimmed lowercase. `TagPicker` autocompletes them in Quick-Add, Card Detail, bulk tagging, and quick popovers. **Settings** can rename, merge, or delete a tag across visible cards.
- **Snooze and recurring auto-defer.** `deferUntil` hides a card from the default To-Do until that time. Completing a recurring card can set `deferUntil` from `leadDays` or the cadence default (`autoDefer` defaults on). The 15-minute scanner clears an elapsed `deferUntil` and emits `card.unsnoozed`.
- **Schedule.** The phone Schedule tab (`/schedule`) has **Upcoming** (due now, next 7 days, next 30 days, later) and **All Recurring** (cadence, `lastCompletedAt`, next due, wake-up). On the desktop board, Schedule opens in a dialog and leaves the board in place.
- **Analytics.** `GET /api/analytics/weekly` and MCP `get_weekly_analytics` share one handler. The view shows eight Monday–Sunday weeks in `HOUSEHOLD_TIMEZONE`: one-off and recurring completions, cards created, WIP age, the selected week's completed cards, and stale cards with inline Snooze, Move, and Archive. On the desktop board, Analytics opens in a dialog beside Schedule (`g` then `y`, or **Go to Analytics** in the command palette). Mobile uses the header chart icon and the `/analytics` page.
- **Pin and rescore.** `pinned` stays at the top of To-Do through agent priority writes and clears on complete or archive. **Request AI Rescore** clears `priorityScore` and `priorityReason` and emits `card.rescore_requested`. Agents do not emit that event.
- **Multi-select.** Desktop hover, `Shift+Click`, and `Shift+X`, plus mobile **Select**, feed one sticky bulk bar. `PATCH /api/cards/bulk` can change assignees, `deferUntil`, `pinned`, and request rescore. Recurring cards cannot be set to `done` that way; use `POST /api/cards/bulk/complete`. One human bulk update emits `cards.bulk_updated` per visibility set instead of one event per card.
- **Desktop shortcuts and command palette.** List and board share `j`/`k`, quick actions, and `Cmd+K` / `Ctrl+K`. The cheatsheet is `?`.
- **Desktop board.** At `>= 1024px` the home view defaults to a horizontal board (To-Do, Doing, Blocked, Done, and optional Snoozed). The view menu next to the wordmark offers Board, Mobile, and disabled List and Calendar items marked coming soon. `b` switches Board and Mobile and is stored in `localStorage`. Mobile is the phone layout. Phones stay on that layout. The top bar, including search, stays fixed while the columns scroll. Drag between columns is multi-select aware. A drop on Done completes (recurring cards reset and defer). A drop on Snoozed opens the snooze presets. A drag out of Snoozed clears `deferUntil`. To-Do stays in priority order. Doing and Blocked keep a dragged position. On the desktop board, `f` opens people and tag filters (multiple tags match together) and writes them to `?person=` and `?tag=` so the view can be bookmarked. `x` clears those filters and can be undone. Search, Show Snoozed, and Include archived stay in memory. Phone and Mobile list filters stay on the page and ignore those query params. Quick-add on a filtered board copies the selected tags and the filtered person. Due date, waiting on, check back, repeat, and snooze live in one Schedule add-on, and Follow-up stays separate on blocked cards.

---

## Architecture

```mermaid
flowchart LR
  PWA["React 19 PWA (Vite + Tailwind)"] -->|WorkOS JWT| Hosting["Firebase Hosting"]
  Agent["AI Agent / MCP Client"] -->|WorkOS OAuth / API Key| Hosting
  Hosting -->|"/api/**, /mcp, /.well-known/**"| API["Cloud Functions v2 Express API"]
  API --> Shared["@agent-kanban/shared (Zod Schemas & Rules)"]
  API --> Firestore["Cloud Firestore (Deny-All Client Rules)"]
  API --> Storage["Cloud Storage (Signed URLs Only)"]
  Firestore -->|"onDocumentCreated events/{id}"| Dispatcher["Webhook Dispatcher (AES-256-GCM + Retries)"]
  Scheduler["Cloud Scheduler"] -->|"15m due scan / daily archive & export"| API
```

### Core Security & Design Invariants

- **Strict API-Only Storage & Database Access:** Both `firebase/firestore.rules` and `firebase/storage.rules` deny all direct client SDK reads/writes (`allow read, write: if false`). Every human request and agent request flows through `apps/api`.
- **Per-User Visibility Isolation:** Cards are visible strictly to `visibleToUserIds` (`assignedUserIds ∪ awareUserIds`). Unauthorized card IDs always return `404 Not Found`.
- **Agent Loop Suppression:** Writes with `actorType === 'agent'` (API keys and `/mcp` calls) are attributed in `activity` (`"<agentName> via <platform> (agent)"`, or `"<platform> (agent)"` when both match) and **never** emit events to `events/{eventId}` or trigger webhooks.
- **No Plaintext Secrets:** Agent API keys are stored only as SHA-256 hashes; webhook secrets are envelope-encrypted with AES-256-GCM using `WEBHOOK_ENCRYPTION_KEY`.
- **Fail-Closed Emulator Guard:** `AUTH_MODE=emulator` is strictly refused at boot outside `FUNCTIONS_EMULATOR=true` or `NODE_ENV=test`.
- **Request logs:** Every API request writes one structured Cloud Logging line (`message=request`) with surface (`web_ui`, `mobile_ui`, `mcp`, `api`, `system`), credential actor, route, status, and latency. MCP `tools/call` also records the tool name, outcome, and duration. Field list: [`docs/REQUEST_LOGS.md`](docs/REQUEST_LOGS.md). Weekly automated Stitch Loop telemetry & index sync: [`docs/stitch-context-sync.md`](docs/stitch-context-sync.md).

---

## 5-Minute Local Development (Firebase Emulators)

### Prerequisites

- Node.js `>= 22` and `pnpm`
- Firebase CLI (`firebase-tools`) installed globally (`npm install -g firebase-tools`)
- Java runtime (required by the local Firestore Emulator)

### Quickstart

```bash
# 1. Install workspace dependencies & install Chromium for Playwright if needed
pnpm install

# 2. Build shared package, API bundle, and PWA assets
pnpm build

# 3. Start Firebase Emulators (Firestore, Functions, Storage, Hosting)
firebase emulators:start --only firestore,storage,functions,hosting

# 4. In another terminal, seed fictional household users & sample cards
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 pnpm exec tsx scripts/seed-emulator.ts --reset
```

Open **`http://127.0.0.1:5050`** and sign in with the **Emulator User Switcher** as **Alex Rivera (`@alex`)** or **Sam Rivera (`@sam`)**.

### Full Verification Suite

Run the entire CI verification pipeline locally (hygiene scanner, ESLint, Prettier, TypeScript typechecks, Vitest unit tests, Firestore/Storage Security Rules tests, API emulator integration tests, and Playwright E2E tests):

```bash
pnpm ci:verify
```

---

## Self-Hosting Deployment Guide

Detailed step-by-step cloud provisioning and WorkOS AuthKit gotchas live in [`docs/DEPLOYMENT_SETUP.md`](docs/DEPLOYMENT_SETUP.md) and [`docs/PRD.md`](docs/PRD.md). Summary:

1. **Firebase Project (Blaze Plan):**
   - Enable Firestore (Native mode), Cloud Storage, Hosting, and Cloud Functions v2.
   - Set a GCP Billing Budget Alert (e.g., `$5/month`).
   - Enable required GCP APIs (`Cloud Functions`, `Cloud Build`, `Cloud Run`, `Artifact Registry`, `Eventarc`, `Secret Manager`).
2. **WorkOS AuthKit:**
   - Configure Redirect URIs (`https://<FIREBASE_PROJECT_ID>.web.app/callback`), Sign-out URIs, and CORS origins.
   - Add `"email"` and boolean `"email_verified"` to your WorkOS JWT Template so `/api/me` can match allowlisted household accounts on first sign-in. A missing `email_verified` claim is not treated as verified.
3. **Environment Variables & Secrets:**
   - Generate a 32-byte key (`openssl rand -base64 32`) and save it in Google Secret Manager as `WEBHOOK_ENCRYPTION_KEY`.
   - _(Optional — for Home Screen web push)_ Generate a VAPID key pair (`npx web-push generate-vapid-keys`), save the private key in Google Secret Manager as `VAPID_PRIVATE_KEY`, and add `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`, and `PUBLIC_APP_ORIGIN` to GitHub Actions Secrets.
   - Configure GitHub Actions Secrets (`FIREBASE_PROJECT_ID`, `FIREBASE_SERVICE_ACCOUNT`, `VITE_WORKOS_CLIENT_ID`, `WORKOS_JWKS_URL`, `WORKOS_ISSUER`, `HOUSEHOLD_TIMEZONE`, optional `AUTO_ARCHIVE_DAYS`, optional `BACKUP_BUCKET`).
4. **Bootstrap Initial Users:**
   ```bash
   GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json \
   pnpm exec tsx scripts/bootstrap-user.ts \
     --project <FIREBASE_PROJECT_ID> \
     --email alex@example.test \
     --display-name "Alex Rivera" \
     --handle alex \
     --role admin
   ```
5. **Deploy & Verify:**
   - Run **Actions → Deploy → Run workflow** on `main` (`.github/workflows/deploy.yml`).
   - Run the non-destructive production smoke check:
     ```bash
     PROD_URL=https://<FIREBASE_PROJECT_ID>.web.app \
     SMOKE_API_KEY=<OPTIONAL_API_KEY> \
     pnpm exec tsx scripts/smoke-prod.ts
     ```

---

## API & MCP Quick Reference

### 1. Hosted MCP Clients (Claude, ChatGPT, Cursor, Grok / GrokBot)

- **Endpoint:** `https://<your-domain>/mcp` (Stateless Streamable HTTP)
- **Discovery Metadata:** `https://<your-domain>/.well-known/oauth-protected-resource` (RFC 9728)
- **Authentication:** WorkOS OAuth 2.1 Bearer JWT, the Gemini confidential-client access token, or a personal API key (`Authorization: Bearer <token>`), plus optional `X-Agent-Name` header for activity attribution.
  - **Gemini custom connector:** Pre-registered client id and client secret. Setup is [`docs/features/gemini-mcp-connector.md`](docs/features/gemini-mcp-connector.md). Dynamic client registration is not offered.
  - **Static API key setup (e.g., Grok `Connect Apps → Add MCP Server`):** Point to `https://<your-domain>/mcp` and set custom HTTP headers `Authorization: Bearer <API_KEY>` (and optional `X-Agent-Name: Chief of Staff`) so clients don't attempt OAuth Dynamic Client Registration against WorkOS.

#### After changing MCP tools

Grok Bot custom connectors cache `tools/list` and do not re-list after a deploy. `serverInfo.version` is `SHARED_VERSION`.

1. Bump `SHARED_VERSION` in `packages/shared/src/index.ts` and update the tools fixture: `pnpm mcp:tools-fixture`.
2. After deploy, refresh the Grok Bot connector by adding or changing a dummy header such as `X-Mcp-Rev: <n>`, or by removing the connector and adding it again.
3. Start a new chat and verify the new fields appear.

- Includes 34 shared-handler tools: `list_cards`, `list_recurring_cards`, `list_tags`, `list_users`, `get_card`, `get_card_by_trello`, `search_cards`, `smart_query_cards`, `get_workspace_snapshot`, `get_weekly_analytics`, `create_card`, `update_card`, `bulk_update_cards`, `bulk_update_priorities`, `bulk_complete_cards`, `change_card_status`, `complete_card`, `request_card_rescore`, `archive_card`, `get_activity`, `add_comment`, `manage_checklist`, `toggle_checklist_item`, `manage_link`, `manage_card_shipment`, `list_events`, `manage_subscriptions`, `list_notes`, `get_note`, `search_notes`, `create_note`, `update_note`, `archive_note`, and `export_notes`.
- **MCP & Card API highlights:**
  - `list_cards` and `get_workspace_snapshot` default to `compact` rows on `/mcp` with `compact`, `returned`, `limit`, `hasMore`, `nextCursor`, and `totalCount`/`totalOpenCount` metadata plus cursor (`cursor`) and byte-budget pagination (`maxPageBytes: 15000`); use `get_card` (`cardId` or `id`) for full card detail. `get_workspace_snapshot` keeps page 1 deferred cards, tags, and oversized cards within the 15,000-byte response budget (setting `deferredTruncated: true`, `tagsTruncated: true`, `usersTruncated: true`, or `textTrimmed: true` when trimmed). Legacy stored `dueHasTime: false` timestamps are normalized to `YYYY-MM-DD` in compact responses (use `pnpm exec tsx scripts/backfill-date-only-dues.ts [--apply]` to backfill Firestore documents). Internal `searchTokens` is stripped from all REST and MCP card responses, and oversized MCP responses return a structured `RESPONSE_TOO_LARGE` error instead of silent truncation.
  - An unexpected tool failure (anything other than an `AppError`) returns `INTERNAL_ERROR`. The message says it is a server-side problem, that one retry is reasonable, and includes the request id when the call has one (`details.requestId` too). The server log records a structured error (`tool` or route, error name, message, code, `X-Agent-Name`, and stack) with secrets redacted. Known `AppError` codes (`VALIDATION_ERROR`, `UNKNOWN_USER`, `NOT_FOUND`, `RESPONSE_TOO_LARGE`, and the rest) keep their current codes and messages and are not logged as internal failures.
  - `create_card` (`POST /api/cards`) returns `{ id, cardUrl, card }`, accepts `userId`, handle, or `@handle` in `assignedUserIds`/`awareUserIds` (see `list_users` / `GET /api/users`), accepts structured `waitingOn` (`{ person, reason?, since? }`, plain string, or `null`) and consolidated dates (`due` / `dueInDays`, `nextActionAt` / `nextActionInDays`, `nextActionReason`), returns non-blocking `warnings` if `waitingOn` is set without a resurface date, recommends passing `priorityScore` and `priorityReason` when scoring matters immediately (agent creates do not trigger human auto-score webhooks), and rejects duplicate visible `trelloShortLink` values with `409 DUPLICATE_TRELLO_CARD` including `existingCardId` (recommended workflow: `search_cards` → `get_card_by_trello` → update/link).
  - `update_card` (`PATCH /api/cards/:id`) supports replacing `links` and `linkedNoteIds`, setting structured `waitingOn` and consolidated `due` / `dueInDays` / `nextActionAt` / `nextActionInDays` / `nextActionReason` (REST still accepts deprecated `deferUntil`, `followUpAt`, `checkBackAt`, and `actionableFrom` aliases), and strictly rejects unknown input fields (`-32602` on MCP / HTTP `400 VALIDATION_ERROR` on REST). A link-only note change does not bump `lastTouchedAt`.
  - Household notes (`list_notes`, `get_note`, `search_notes`, `create_note`, `update_note`, `archive_note`, `export_notes`) store markdown next to cards. Start at tag `index`. `search_notes` accepts `q` or `query` and returns compact paged excerpts. A hit with `textTrimmed: true` shortened fields that did not fit; `get_note` returns the full note. List, search, and export each read at most 200 notes per request; follow `hasMore` and `nextCursor` when more remain. Note writes do not emit webhook events.
  - `due` accepts plain `YYYY-MM-DD` dates (`dueHasTime: false`), which stay anchored to `HOUSEHOLD_TIMEZONE`; `search_cards` accepts `q` or `query`. MCP pages every card search to the response budget (`returned`, `hasMore`, `nextCursor`), newest update first, including when the visible cards fit in one scan. A hit with `textTrimmed: true` shortened long text; `get_card` returns the full card. A search that stops after 200 scanned cards also returns `hasMore` and `nextCursor`. `get_card_by_trello` accepts `url`, `trelloUrl`, `shortLink`, or `trelloShortLink`.
  - `get_activity`, `list_events`, and `list_recurring_cards` page MCP responses the same way (`returned`, `hasMore`, `nextCursor`, default 25 rows, byte budget 15,000). Pass `nextCursor` as `cursor`. `list_events` still accepts `since` (an event id or a datetime). A row with `textTrimmed: true` shortened long text. REST list calls stay on their previous defaults unless `limit` or `cursor` is sent.
  - `nextActionAt` + `nextActionReason` (`'waiting_on_person'`, `'deferred'`, `'not_yet_actionable'`, or `'follow_up'` on blocked cards only) replace the four overlapping resurface dates on MCP writes and compact rows (`list_cards`, `get_card`, `get_workspace_snapshot`). Full and compact cards also include derived `attention` (`{ state, resurfaces, overdue, dueSoon }`) and structured `waitingOn` (`{ person, reason, since }`). `dueInDays` / `nextActionInDays` resolve relative offsets in `HOUSEHOLD_TIMEZONE`. Writes dual-sync only the single matching legacy Firestore field (`deferUntil`, `followUpAt`, `checkBackAt`, `actionableFrom`) and clear the other three. See [`docs/features/consolidate-card-dates.md`](docs/features/consolidate-card-dates.md).
  - `manage_checklist` and `toggle_checklist_item` accept an optional item `due` (`YYYY-MM-DD` or `null`) and an optional `declined` mark. An item is unanswered, yes (`checked`), or no (`declined`). Both true is rejected. An empty card due becomes the earliest open item date. A firm due stays put. A due set on the card stays put unless it is already that date-only earliest open item date. A repeating completion clears both marks and shifts every dated item forward by the card's step.
  - `manage_card_shipment` (`POST /api/cards/:id/shipments`, `DELETE /api/cards/:id/shipments/:trackingNumber`) adds or removes a package on a card. Use it when a shipping or tracking email arrives for a purchase that already has a card. Tracking numbers are stored uppercased, deduped, and capped at 10. Amazon TBA numbers are rejected. Omit `carrier` to detect USPS, UPS, or FedEx. `followEta` and `onDelivered` are stored only; this call does not move the due date or complete the card. Full card reads include `shipments`. Compact rows do not. Provider sync is a follow-up.

v1.1 REST routes and the MCP tools that call the same handlers:

| REST                            | MCP                    | What it does                                                                                                                                                                                                                                                |
| :------------------------------ | :--------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/tags`                 | `list_tags`            | Visibility-scoped tags, sorted by open-card count, then total count, then note count. `noteCount` is visible non-archived notes. Also returned on `GET /api/workspace/snapshot`.                                                                            |
| `GET /api/notes`                | `list_notes`           | Visible notes. Start with tag `index`. MCP defaults to compact paged rows. Each request reads at most 200 notes; `hasMore` continues the scan.                                                                                                              |
| `GET /api/notes/search`         | `search_notes`         | Token search of note titles and bodies (`q` or `query`) with a short excerpt. Each request reads at most 200 notes.                                                                                                                                         |
| `GET /api/notes/export`         | `export_notes`         | Current visible notes with bodies, paged. No version history. Each request reads at most 200 notes.                                                                                                                                                         |
| `GET /api/notes/:id`            | `get_note`             | One visible note, including its body. Hidden link ids are omitted.                                                                                                                                                                                          |
| `POST /api/notes`               | `create_note`          | Create a note. Returns `{ id, note }`. Does not emit an event.                                                                                                                                                                                              |
| `PATCH /api/notes/:id`          | `update_note`          | Partial note update, including link lists and optional `ifUpdatedAt`.                                                                                                                                                                                       |
| `POST /api/notes/:id/archive`   | `archive_note`         | Archive or unarchive a note without stripping links.                                                                                                                                                                                                        |
| `GET /api/users`                | `list_users`           | Household members (`{ id, handle, displayName }`) for resolving `@handle` assignments and awareness.                                                                                                                                                        |
| `POST /api/tags/rename`         | —                      | Rename, merge, or delete a tag on visible cards and notes. `updatedCount` is cards. `notesUpdated` is notes. The Settings Tag Manager calls this route.                                                                                                     |
| `GET /api/cards/recurring`      | `list_recurring_cards` | Non-archived recurring cards, currently deferred non-recurring cards, blocked cards with `follow_up` next action, and open `waiting_on_person` check-back cards (`checkBackCards`). Optional `horizonDays` (default 60). MCP pages the lists with `cursor`. |
| `GET /api/analytics/weekly`     | `get_weekly_analytics` | Monday–Sunday throughput, inflow versus outflow, WIP age, completed cards for the selected week, and stale cards. Optional `weeks` (1–26, default 8), `weekStart`, `assignedTo` (`me` or a user id), `tag`, and stale-day thresholds.                       |
| `POST /api/cards/:id/rescore`   | `request_card_rescore` | Clear score and reason. Human callers emit `card.rescore_requested`.                                                                                                                                                                                        |
| `POST /api/cards/:id/shipments` | `manage_card_shipment` | Add or remove a tracked package (`action: add` or `remove`). Writes `card.shipment_added` or `card.shipment_removed`. Does not call a tracking provider.                                                                                                    |
| `POST /api/cards/bulk/complete` | `bulk_complete_cards`  | Complete many cards. Recurring cards reset in place and auto-defer.                                                                                                                                                                                         |

### 2. Custom Agents via REST API Key

1. Open **Settings → Agent Connections (API Keys)** in the PWA and create a key (shown once), configuring its `platform` name and optional `defaultAgentName` (both editable inline anytime without rotating the key).
2. Send requests with:
   ```http
   Authorization: Bearer ak_example_placeholder
   X-Agent-Name: Chief of Staff
   ```
   _(Omitting `X-Agent-Name` uses the connection's `defaultAgentName`, or falls back to `<platform> (agent)`.)_
3. Useful endpoints:
   - `GET /api/workspace/snapshot` — single-request prioritized workspace context (`todo` top cards, `doing`, `blocked`, due soon, overdue, recent activity, household roster).
   - `PATCH /api/cards/priorities` & `PATCH /api/cards/bulk` — batch prioritization/updates with `Idempotency-Key` support.
   - `GET /api/events?since=<eventId>&limit=50` — incremental 30-day polling fallback.

### 3. Filtered Webhooks & Signature Verification

Create filtered subscriptions via `POST /api/subscriptions` (or **Settings → Webhook Subscriptions** / MCP `manage_subscriptions`) filtering by `eventTypes`, `tags`, `statuses`, `assignedUserIds`, `mentionedUserIds`, and `mentionedConnectionIds`. Settings can set the owning agent connection (`connectionId`) on an existing webhook or when adding one, without a new URL or event type. A human `@mention` of an agent connection also delivers that `card.commented` event (card fields, `commentId`, `text`, and `mentionedAgentConnectionIds`) to each active subscription that connection owns.

Event types include the v1 set (`card.created`, `card.updated`, `card.status_changed`, `card.commented`, `card.completed`, `card.due_soon`, `card.overdue`) plus:

| Event                    | When a human or the scheduler emits it                                                                                             |
| :----------------------- | :--------------------------------------------------------------------------------------------------------------------------------- |
| `card.unsnoozed`         | `scanDueCards` clears an elapsed `'deferred'` `nextActionAt` (legacy `deferUntil`).                                                |
| `card.check_back_due`    | `scanDueCards` sees a non-archived card's `'waiting_on_person'` `nextActionAt` (legacy `checkBackAt`) has elapsed (leaves status). |
| `card.follow_up_due`     | `scanDueCards` releases an elapsed blocked `'follow_up'` `nextActionAt` (legacy `followUpAt`) to `todo`.                           |
| `card.rescore_requested` | A human asks for a new `priorityScore`.                                                                                            |
| `cards.bulk_updated`     | A human bulk update, one event per distinct `visibleToUserIds` set.                                                                |

Agent writes still do not emit these events. Event and webhook `card` payloads include `timezone` (`HOUSEHOLD_TIMEZONE`), `dueHasTime`, and `dueDate` (`YYYY-MM-DD` when `due` is set).

- **`standard_webhooks` deliveries** (compatible with Grok Automations / Svix `whsec_...` secrets) strip the optional `whsec_` prefix, Base64-decode the key, and include:
  - `webhook-id`: `msg_<eventId>`
  - `webhook-timestamp`: Unix seconds
  - `webhook-signature`: `v1,<base64(hmac_sha256(key, `${webhook-id}.${t}.${rawBody}`))>`
- **`hmac` deliveries** include:
  - `X-Agent-Kanban-Event-Id`
  - `X-Agent-Kanban-Event-Type`
  - `X-Agent-Kanban-Timestamp` (Unix seconds)
  - `X-Agent-Kanban-Signature`: `t=<unixSeconds>,v1=<hex(hmac_sha256(secret, `${t}.${rawBody}`))>`
- **`bearer` deliveries** include `Authorization: Bearer <secret>` (works with GrokBot routine triggers using bearer tokens).
- Each subscription mirrors its latest delivery outcome (`lastDelivery`) in **Settings → Webhook Subscriptions** (with a manual **Refresh** button), and failed deliveries (`non-2xx` or 5s timeout) automatically retry at `1m`, `5m`, `15m`, and `60m` (up to 5 attempts) preserving the exact same `eventId`.

### 4. Desktop keyboard shortcuts

Shortcuts are ignored while typing in a field, except `Cmd+K` / `Ctrl+K`. `b`, `←` / `→`, and `[` / `]` act on the desktop board (`>= 1024px`). On the board, `j` / `k` move inside the current column. `h` is still snooze and `l` is still tags.

| Keys                                       | Action                                                   |
| :----------------------------------------- | :------------------------------------------------------- |
| `j` or `↓`                                 | Next card                                                |
| `k` or `↑`                                 | Previous card                                            |
| `←` / `→`                                  | Previous / next column                                   |
| `[` or `Shift+←`                           | Move card left                                           |
| `]` or `Shift+→`                           | Move card right                                          |
| `b`                                        | Board or Mobile                                          |
| `Enter` or `o`                             | Open card                                                |
| `g` then `t` / `a` / `r` / `y` / `d` / `s` | Go to To-Do, Active, Schedule, Analytics, Done, Settings |
| `/`                                        | Search cards                                             |
| `n`                                        | New card                                                 |
| `Cmd/Ctrl+Enter`                           | Submit new card                                          |
| `Cmd/Ctrl+K`                               | Command palette                                          |
| `Esc`                                      | Close, then clear selection, then clear focus            |
| `?`                                        | Shortcuts help                                           |
| `f`                                        | Filter the desktop board                                 |
| `x`                                        | Clear desktop board filters                              |
| `Shift+X`                                  | Toggle selection                                         |
| `c`                                        | Archive or unarchive                                     |
| `Space`                                    | Assign to me                                             |
| `p`                                        | Pin or unpin                                             |
| `r`                                        | Request rescore                                          |
| `v` or `Shift+Enter`                       | Complete                                                 |
| `s`                                        | Status                                                   |
| `m`                                        | Members                                                  |
| `l`                                        | Tags                                                     |
| `d`                                        | Due date                                                 |
| `h`                                        | Snooze                                                   |

---

## Home Screen Notifications (iPhone & Desktop)

- **Install on iPhone:** Open your deployed URL in Safari, tap **Share → Add to Home Screen** (leave **Open as Web App** turned on), and launch **Agent Kanban** from the Home Screen icon.
- **Enable:** Open **Settings → Notifications** and tap **Enable notifications** to subscribe and receive an immediate test alert.
- **Alerts & Badges:** Alerts fire for due soon, overdue, unsnoozed, blocked follow-up, check-back due, and human `@mentions` (never for AI agent writes). The Home Screen icon badge displays your shared unread count and clears automatically when you open or focus the app.

---

## License

[MIT](LICENSE)

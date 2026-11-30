# Implementation Plan: iPhone Home Screen push and icon badges

- **Date:** 2026-11-30
- **Status:** Complete
- **Scope:** Home Screen web push and the Badging API for the existing PWA. Covers `apps/web` (manifest, service worker, Settings), `apps/api` (subscription storage and sending), one new Secret Manager value (`VAPID_PRIVATE_KEY`), and `.github/workflows/deploy.yml` env wiring (`VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`, `PUBLIC_APP_ORIGIN`). Building waits until asked. V1 (`M0`–`M4`) and v1.1 (`M5`–`M10`) milestones are complete; upcoming work is tracked in `docs/features/` and linked from `docs/IMPLEMENTATION_PLAN.md`. `docs/PRD.md` still lists push notifications as out of scope until this feature ships.

## Goal

A person who adds agent-kanban to the iPhone Home Screen and opens it from that icon can turn on notifications with one tap. The server then delivers due, overdue, unsnooze, follow-up, check-back, and `@mention` alerts while the app is closed, and the Home Screen icon shows an unread count. The same subscription path also works in desktop browsers and on Android.

## Assumptions and open decisions

Confirmed on 2026-11-30:

- **6 triggering events:** `card.due_soon`, `card.overdue`, `card.unsnoozed`, `card.follow_up_due`, and `card.check_back_due` go to `assignedUserIds` who are also in `visibleToUserIds`. `card.commented` goes to `payload.mentions` who are in `visibleToUserIds`, excluding the comment's actor. No other event type sends a human push. Aware-only viewers do not get scheduled alerts.
- **Agent writes stay silent in v1:** All pushes flow through `onEventCreated` (plus `POST /api/push/test`). Agent writes emit no `events/{eventId}` document and trigger no push (including agent `@mentions`).
- **Lock-screen text and privacy:** Short label as `title` (`"Due soon"`, `"Overdue"`, `"Back on your list"`, `"Follow-up due"`, `"Check-back due"`, `"Mentioned you"`), card title as `body` (truncated so the JSON stays under 3993 bytes), and no comment text (relies on iOS "Show Previews: When Unlocked").
- **Unread badge and ack:** Shared `pushState/{userId}.unreadCount` across every device the user subscribed. Any signed-in client with `Notification.permission === 'granted'` (standalone Home Screen PWA or desktop browser) calls `POST /api/push/ack` and `navigator.clearAppBadge?.()` when the app becomes visible.
- **Test push:** `POST /api/push/test` increments `pushState.unreadCount` by 1 and sends that new count in `app_badge`, proving the real-event + ack-on-reopen badge lifecycle.
- **Multi-device Settings UX:** `GET /api/push/config` returns `{ configured, publicKey, subscriptionCount, unreadCount }` (never raw endpoints or keys; degrades gracefully if VAPID is unconfigured). **Turn off** unsubscribes **this device only** (`subscription.unsubscribe()` + `DELETE /api/push/subscriptions`); Settings shows `"Notifications on"`, active device count (`"1 device"` / `"2 devices"`), unread count, and **Send test notification**.
- **Delivery and cloud deploy gate:** Best-effort inside `onEventCreated`. A `404` or `410` deletes that subscription. There is no retry queue. `scanDueCards` still fires scheduled alerts once per cycle, so a failed send is not repeated by the scanner. Provision `VAPID_PRIVATE_KEY` (Secret Manager) and `VAPID_PUBLIC_KEY` / `VAPID_SUBJECT` / `PUBLIC_APP_ORIGIN` (GitHub Secrets) in a `[HUMAN]` gate right before Phase 3b (so `.github/workflows/deploy.yml` auto-deploy does not fail on `defineSecret`), then deploy and verify the secret binding immediately after Phase 3b before Phase 4 UI.
- **Wire format and prompt discipline:** Declarative Web Push JSON (`web_push: 8030`) so Safari 18.4+ displays it without running the service worker, while a service worker `push` handler still parses the same JSON so Chrome, Firefox, and iOS 16.4–18.3 show a notification too. VAPID keys and `VAPID_SUBJECT` come from the environment (public key is not a secret; private key is Secret Manager; nothing personal is committed). One prompt, on purpose, from Settings — never on page load.

## Current state

The PWA install shell from M0.6 and M4.3 is already enough for iOS to treat a Home Screen icon as a web app. Push itself is absent.

| Piece | Where | What it does today |
| :--- | :--- | :--- |
| Manifest | `apps/web/vite.config.ts` (`VitePWA`, `display: 'standalone'`, `start_url: '/'`, `name: 'agent-kanban'`, `short_name: 'Kanban'`) | Icons: `/pwa-192x192.png`, `/pwa-512x512.png`, maskable 512, `/icon.svg`. No `id`. No `scope`. |
| Apple install tags | `apps/web/index.html` | `apple-mobile-web-app-capable=yes`, `mobile-web-app-capable=yes`, status bar `default`, title `Agent Kanban`, `apple-touch-icon` 180×180. |
| Icons on disk | `apps/web/public/` | `apple-touch-icon.png` is 180×180. The 192 and both 512 PNGs match their names. |
| Service worker | Generated at build time as `/sw.js` | `vite-plugin-pwa` `registerType: 'autoUpdate'` injects registration into the built HTML. `apps/web/src/main.tsx` does not import a register helper. Workbox precaches the app and falls back to `index.html` except `/api/`, `/mcp`, and `/.well-known/`. No `push` or `notificationclick` listener. |
| Hosting | `firebase.json` | Static files win over the `**` → `/index.html` rewrite. `e2e/m0-auth.spec.ts` already requires `/manifest.webmanifest` and `/sw.js` to return 200. No `Cache-Control` header on `sw.js`. |
| Events | `apps/api/src/services/events.ts`, `apps/api/src/index.ts` `onEventCreated` | Human and system writes emit `events/{eventId}` with `visibleToUserIds`. Agent writes emit nothing. The trigger only calls `dispatchEventWebhooks`. |
| Event types | `packages/shared/src/schemas/agent.ts` `EventTypeSchema` | `card.created`, `card.updated`, `card.status_changed`, `card.commented` (payload includes `mentions` and `text`), `card.completed`, `card.due_soon`, `card.overdue`, `card.unsnoozed`, `card.check_back_due`, `card.follow_up_due`, `card.rescore_requested`, `cards.bulk_updated`. |
| Scheduled alerts | `scanDueCards` every 15 minutes | `card.due_soon` and `card.overdue` each fire once per due cycle (`dueSoonNotifiedAt`, `overdueNotifiedAt`). Also wakes `card.unsnoozed`, releases `card.follow_up_due`, and emits `card.check_back_due` once per cycle. |
| Settings | `apps/web/src/pages/SettingsPage.tsx` | Webhook subscriptions for agents. The copy there says "push notifications" and means outbound webhooks. |
| Product scope | `docs/PRD.md` | Push and email are listed as out of scope. |

`theme-color` in `index.html` is `#ffffff`. The manifest `theme_color` is `#0f172a`. That does not block push.

## Gap analysis

iOS will only offer Web Push to a Home Screen web app (iOS 16.4 and later). A Safari tab on iPhone leaves `Notification` undefined. From iOS 26, Add to Home Screen opens as a web app by default when "Open as Web App" stays on. This app already qualifies: `display: 'standalone'` plus the Apple capable meta tags.

What still has to be built:

1. **Stable install identity.** Set manifest `id` and `scope` to `/` so they match today's `start_url`. WebKit keys each Home Screen copy by manifest `id` plus the name the person typed. Changing `id` or `start_url` later creates a different app and drops the old push subscription.
2. **A service worker that can show a notification.** `/sw.js` is a Workbox cache worker. It needs a `push` listener that always calls `showNotification`, and a `notificationclick` listener that opens the card. Switch `vite-plugin-pwa` from `generateSW` to `injectManifest` so the handler is compiled into `sw.js`. A separate `importScripts` file would not update when only that file changes.
3. **Subscribe from a tap.** `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })` has to run in the click handler while permission is `default`. After permission is `granted`, later launches may resubscribe with no gesture. Call `navigator.serviceWorker.ready` first. iOS throws `InvalidStateError` if the worker is not active yet.
4. **VAPID and storage.** The browser returns an endpoint on `*.push.apple.com` plus `p256dh` and `auth` keys. The API must store them for the signed-in user and send RFC 8030 messages with an `aes128gcm` body. Apple's `aud` is the endpoint origin (`https://web.push.apple.com`), not a Google or Mozilla origin. Payload plaintext must stay under 3993 bytes. `VAPID_SUBJECT` must be an `https:` URL or `mailto:` URL, and Apple rejects a `localhost` subject.
5. **Permission UX that matches the four states.** `default` shows an Enable button. `granted` shows on and resyncs. `denied` explains iOS Settings, because the prompt will not appear again. Missing `Notification` (iPhone Safari tab, or a Home Screen bookmark with "Open as Web App" off) shows Add to Home Screen steps and no button.
6. **Show the notification.** Every message uses the declarative JSON below. Safari 18.4+ displays it even when the worker is slow or gone, so it does not count as a silent push. Other browsers only show it if the worker calls `showNotification`.
7. **Badge.** `navigator.setAppBadge(count)` and `clearAppBadge()` exist on iOS 16.4+ only inside the Home Screen web app, and the number appears only after notification permission is granted. A closed app cannot run that call. The number on the icon while the app is closed has to arrive in the push as declarative `app_badge`. The badge option on `showNotification` is an icon URL on some browsers. It is not the count. iOS Settings has a separate Badges toggle. Alerts can be on while the badge stays blank. The app cannot read that toggle.
8. **Declarative Web Push (iOS 18.4+, macOS Safari 18.5+).** `window.pushManager` can subscribe with no service worker. A declarative subscription survives WebKit deleting the service worker. This app should keep subscribing through the service worker, because iOS 16.4–18.3 and Chromium require it, and the worker is already required for offline. The simplification we do take is the message format: Safari shows the JSON itself, and `app_badge` sets the icon number without a worker. Do not send a silent data push and render it only in JavaScript. On iOS a few silent pushes revoke the subscription (WebKit's own limit is short: the third silent push removes it).

Declarative body, sent to every browser:

```json
{
  "web_push": 8030,
  "notification": {
    "title": "Due soon",
    "body": "Library books",
    "navigate": "https://app.example.test/cards/card-123",
    "tag": "due-card-123",
    "lang": "en"
  },
  "app_badge": 2
}
```

`notification.navigate` must be an absolute URL on this origin. Leave `mutable` off so Safari displays the declared notification and does not wait on the worker.

## Requirements

### Manifest

In `apps/web/vite.config.ts`:

- Add `id: '/'` and `scope: '/'`.
- Keep `display: 'standalone'`, `start_url: '/'`, and the current icons.
- Set `name` to `Agent Kanban` so it matches `apple-mobile-web-app-title`. Update the name assertions in `e2e/m0-auth.spec.ts` and `e2e/m4-pwa-polish.spec.ts`.
- Leave `short_name` as `Kanban`.

In `firebase.json` hosting headers:

- `Cache-Control: no-cache` for `/sw.js` and `/manifest.webmanifest`, so a new push handler reaches installed phones.

Do not change `start_url` after the first production subscribe. Existing Home Screen icons keep their identity only if `id` stays `/`.

### Service worker

- `strategies: 'injectManifest'` with source `apps/web/src/sw.ts`, output still `/sw.js`.
- Call `self.skipWaiting()` and `clientsClaim()` in `apps/web/src/sw.ts` to preserve `registerType: 'autoUpdate'` under `injectManifest`.
- Keep the current precache and the navigate fallback denylist (`/api/`, `/mcp`, `/.well-known/`).
- `push`: parse JSON. If `web_push === 8030` and `notification.title` is a non-empty string, `showNotification(title, { body, tag, data: { url: notification.navigate }, lang })`. On any parse failure, `showNotification('Agent Kanban', { body: 'Open the app for details' })`. Call `event.waitUntil` on that promise. Do not `await navigator.setAppBadge` before `showNotification`. Safari applies `app_badge` from the declarative message. On browsers that ignore `app_badge`, call `setAppBadge` only when it exists, and do not let a badge failure reject `waitUntil`.
- `notificationclick`: close the notification, find an open client whose URL starts with the origin — if found, navigate it to `data.url` (when same-origin) and focus it (falling back to focus if `navigate` is unsupported); otherwise `clients.openWindow(data.url)` (falling back to `/`).
- Put the JSON parser in `apps/web/src/lib/pushMessage.ts` and import it from the service worker so Vitest can cover it without a browser.

### Settings UX

New section on `apps/web/src/pages/SettingsPage.tsx`, above Webhook Subscriptions. Webhook copy stays about agent webhooks.

Detect once per visit:

- `standalone`: `matchMedia('(display-mode: standalone)').matches` or the legacy iOS `navigator.standalone === true`.
- `notificationSupported`: `typeof Notification !== 'undefined'`.
- `pushSupported`: service worker `pushManager`, or `pushManager` on `window`.

| State | What the section shows |
| :--- | :--- |
| Server unconfigured (`configured: false` from `GET /api/push/config`) | Calm message that push notifications are not configured on this server. No Enable button. |
| No `Notification` (iPhone Safari, or a bookmark) | Short steps: Share, Add to Home Screen, leave Open as Web App on, open the icon, then return to Settings. No Enable button. |
| `Notification.permission === 'default'` | Enable button. The click handler, with no `await` before it, calls `navigator.serviceWorker.ready`, then `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })`, then `POST /api/push/subscriptions`. |
| `granted` | `"Notifications on"`, active device count (`"1 device"` / `"2 devices"` from `subscriptionCount`), the current `unreadCount`, **Send test notification**, and **Turn off** (unsubscribes **this device only**). On launch, if `getSubscription()` is null, subscribe again with no prompt and POST it. If a subscription exists, POST it so the server owner matches the signed-in user. |
| `denied` | Tell them to turn notifications back on in iOS Settings for this Home Screen app. Do not call `requestPermission` again. DELETE the server subscription so the API stops sending. |

**Turn off** unsubscribes in the browser (`subscription.unsubscribe()`) and DELETEs the server row for this device's endpoint only.

Sign-out runs best-effort `DELETE /api/push/subscriptions` *before* clearing the auth token, plus local `subscription.unsubscribe()`, and never blocks sign-out on a network error. The Dev User Switcher must not leave Alex's endpoint stored for Sam. The server upserts by endpoint, and the owner is always the caller, so a reused endpoint moves to the new user.

The public VAPID key comes from `GET /api/push/config` (authenticated). Do not bake it into the Vite bundle.

`POST /api/push/test` increments `pushState.unreadCount` by 1 and sends one `"Notifications are on"` message (with `app_badge` set to that new count) to the caller's subscriptions. The Enable flow calls it after the first successful save so the person sees proof without waiting for a due date. The **Send test notification** button stays available while permission is granted.

Whenever any signed-in client with `Notification.permission === 'granted'` (standalone Home Screen PWA or desktop browser) becomes visible, call `POST /api/push/ack` and `navigator.clearAppBadge?.()`. Unsubscribed clients (such as an iPhone Safari tab without permission) do not ack. Ack sets the stored count to 0, so the next real or test push starts back at 1.

### Backend

New module `apps/api/src/services/webPush.ts` using the `web-push` package (kept external in `apps/api/esbuild.config.mjs`, same as Express). New routes in `apps/api/src/routes/push.ts`, mounted from `apps/api/src/app.ts`. Handlers are REST-only. No MCP tool. Firestore rules stay `allow read, write: if false`.

Environment, documented in `.env.example` and `docs/DEPLOYMENT_SETUP.md` (and wired into `apps/api/.env` by `.github/workflows/deploy.yml` from GitHub Actions Secrets):

- `VAPID_PUBLIC_KEY` — URL-safe base64, plain env. Returned by `GET /api/push/config`.
- `VAPID_PRIVATE_KEY` — `defineSecret`, bound to both `api` and `onEventCreated`.
- `VAPID_SUBJECT` — `https:` or `mailto:` URL. Placeholder in `.env.example` is `mailto:push@example.test`. Production value lives outside git.
- `PUBLIC_APP_ORIGIN` — absolute origin used to build `notification.navigate`, for example `https://app.example.test`. No trailing slash.

Graceful degradation when VAPID env/secret is absent (e.g., fresh local dev without VAPID keys): the API still boots cleanly; `GET /api/push/config` returns `{ configured: false, publicKey: null, subscriptionCount: 0, unreadCount }`; `onEventCreated` logs and skips push dispatch without throwing.

Collection `pushSubscriptions/{id}` where `id` is the SHA-256 hex of the endpoint:

- `ownerUserId`, `endpoint`, `p256dh`, `auth`, `expirationTime` (nullable), `createdAt`, `updatedAt`.
- Upsert replaces `ownerUserId` with the caller. Never return `endpoint`, `p256dh`, or `auth` from a read API. `GET /api/push/config` returns `{ configured: boolean, publicKey: string | null, subscriptionCount: number, unreadCount: number }`.

Collection `pushState/{userId}`: `{ unreadCount, updatedAt }`. Created on first send.

`POST /api/push/subscriptions` body: `{ endpoint, keys: { p256dh, auth }, expirationTime }`. Zod-validated. Caller must be a human session.

`DELETE /api/push/subscriptions` body: `{ endpoint }`. Deletes only when `ownerUserId` is the caller.

`POST /api/push/ack` sets `unreadCount` to 0.

Recipient selection, pure function with unit tests:

- Drop the event unless the type is `card.due_soon`, `card.overdue`, `card.unsnoozed`, `card.follow_up_due`, `card.check_back_due`, or `card.commented`.
- Scheduled alerts (`card.due_soon`, `card.overdue`, `card.unsnoozed`, `card.follow_up_due`, `card.check_back_due`): `assignedUserIds` intersect `visibleToUserIds`.
- Comment (`card.commented`): `payload.mentions` intersect `visibleToUserIds`, then remove `actor.actorId`.
- Anyone outside `visibleToUserIds` is skipped even if a mention list is wrong.
- Titles, tags, and urgency:
  - `card.due_soon` → title `"Due soon"`, prefix `due-`, urgency `normal`
  - `card.overdue` → title `"Overdue"`, prefix `overdue-`, urgency `high`
  - `card.unsnoozed` → title `"Back on your list"`, prefix `unsnooze-`, urgency `normal`
  - `card.follow_up_due` → title `"Follow-up due"`, prefix `followup-`, urgency `normal`
  - `card.check_back_due` → title `"Check-back due"`, prefix `checkback-`, urgency `normal`
  - `card.commented` → title `"Mentioned you"`, prefix `mention-`, urgency `normal`
- Body: card title from `payload.title`, truncated so the JSON stays under 3993 bytes. `tag` is the per-card prefix above plus a short hash of the card id. `formatPushTopic(tag)` hashes `tag` into a deterministic 24-character `base64url` token (18 bytes, `length % 4 === 0`) for the RFC 8030 `Topic` header, so a newer undelivered alert replaces the older one on Apple's queue without triggering `BadWebPushTopic`.
- `navigate` is `${PUBLIC_APP_ORIGIN}/cards/${cardId}` when `cardId` is present, otherwise `${PUBLIC_APP_ORIGIN}/`.
- `TTL` 86400.

Send path, called at the end of `onEventCreated` after `dispatchEventWebhooks`. A push failure must not fail the webhook dispatch.

For each recipient, in a transaction, increment `pushState.unreadCount` and read the new value. Load that user's subscription docs. Send the declarative JSON with `app_badge` set to that count. Cache the VAPID JWT per endpoint origin for hours. Apple asks senders not to mint a new JWT on every message, and `aud` has to be that origin.

| Push service status | Action |
| :--- | :--- |
| 201 | Done. Acceptance is not proof the phone showed it. |
| 404, 410 | Delete the subscription doc. |
| 429, 500, 503 | Log status, `reason`, and `apns-id`. Do not retry in v1. |
| Other 4xx | Log and keep the subscription. These are request bugs (`BadJwtToken`, `VapidPkHashMismatch`, `BadTtl`). |

`POST /api/push/test` increments `pushState.unreadCount` by 1 in a transaction (same as a real push), sends `"Notifications are on"` with a fixed tag and `app_badge` set to the new count to all of the caller's subscriptions, and writes no `events` document.

### Badge strategy

- The stored count increments once per recipient per domain event (and on `POST /api/push/test`), before the send, including when every subscription then fails. Opening the app resets it, so a failed send can leave the count one high until the next open. That is acceptable for v1.
- The icon number while the app is closed is `app_badge` on the push.
- Any visible signed-in client with `Notification.permission === 'granted'` (standalone Home Screen PWA or desktop browser) acks `unreadCount` to 0 and calls `navigator.clearAppBadge?.()`. Because iOS forbids silent badge-only pushes, a desktop ack resets the server counter for the *next* push while a closed iPhone Home Screen icon visually clears when reopened or when a newer push arrives.
- Several Home Screen copies of the same origin each have their own subscription. They share one count, so each icon shows the same number.
- Foreground: a push may still show a system notification and set the badge, then the visible-app ack clears it. That is the wanted result when the person is already in the app.

### Permission and lifecycle

- `subscribe()` while permission is `default` consumes the tap. Any `await` before it (including a fetch for the public key) can drop the gesture. Fetch the public key when the Settings section mounts, and subscribe synchronously inside the click handler.
- `Notification.requestPermission()` without a gesture resolves `"denied"` on WebKit and leaves `Notification.permission` as `"default"`. Trust the permission property after the call, and only treat the promise result as final when it is `"granted"`.
- Permission granted with zero subscriptions: resubscribe on the next Home Screen launch.
- Permission revoked in iOS Settings: the next launch sees `denied`, deletes the server row, and shows the Settings instructions. Until that launch, Apple may still return 201 and drop the notification on device.
- Home Screen icon removed: the device ignores new messages. The server finds out on 404/410, or the person adds the icon again and the new subscription replaces the endpoint hash.
- "Open as Web App" turned off: the icon is a bookmark, `Notification` is missing, and the section shows the install steps.
- Service worker update (`autoUpdate`) keeps the push subscription. Launch resync POSTs it again anyway.
- Rotating the VAPID key pair invalidates every subscription (`VapidPkHashMismatch`). Ship a key id later if rotation becomes real. v1 is one pair. After a rotation, clients resubscribe on next launch because `getSubscription()` comes back null or the next send deletes nothing until 404. Document a one-time re-enable if a rotation happens.
- Shared phone: sign-out unsubscribes. The endpoint row follows the signed-in user.

## Effort

**Medium** overall.

The installable PWA and the event pipeline already exist. The new work is a permission-gated subscription, a VAPID sender, and iOS behavior that CI cannot execute. It stays medium because there is no inbox, no per-event preference UI, no email, and no retry outbox.

| Area | Size | Why |
| :--- | :--- | :--- |
| Frontend | Medium | Manifest and cache headers are small. `injectManifest`, the push and click handlers, the four permission states, and the gesture-safe subscribe flow are the work. |
| Backend | Medium | Two collections, three routes, recipient rules, unread count, and a send call on the existing trigger. One new secret binding. No new Cloud Scheduler job and no new Firestore trigger. |
| Testing and edge cases | Medium | Recipient rules, upsert, visibility, 410 deletion, and the message parser are emulator and unit tests. A real iPhone, after the secret is deployed, is the only check that permission, APNs, and the badge work. |

## iOS limits

- Push and the Badging API exist only for a Home Screen web app, not for a Safari tab, and not for a bookmark. iOS 26 still requires "Open as Web App".
- The prompt requires a user gesture in the document. A service worker cannot prompt. A cross-origin iframe cannot prompt.
- There is no silent push. Each message has to display a notification. Declarative JSON is how Safari 18.4+ stays safe when the worker does not run. A data-only payload can revoke the subscription after a few failures.
- Apple routes the message through APNs. No Apple Developer account. A `201` means APNs accepted it. The phone drops it if the icon is gone or notifications are off, and the server is not told.
- Payload cap is about 4 KB (3993 bytes of plaintext). `TTL` is required. `aud` is the push-service origin. `exp` must be under 24 hours. `sub` must be a real URL, not `localhost`.
- Each Home Screen copy has its own storage, permission, and subscription. Two icons means two endpoints.
- Badges require notification permission, and iOS can disable badges alone.
- Notification action buttons are not part of this feature. Click opens the card.
- Localhost and an HTTP LAN address cannot subscribe from an iPhone. Emulator tests mock `web-push`. The live check uses the deployed HTTPS origin.
- Web Inspector for a Home Screen web app is attached from Safari on a Mac. That is the debug path when a message is accepted and the phone shows nothing.
- Agent comments and agent edits do not notify anyone. That is the existing loop-suppression rule, and it stays.

## Recommended approach

Send Declarative Web Push, and keep the service worker.

Subscribe with the existing service worker's `pushManager` from a Settings button. Send one JSON shape (`web_push: 8030`, absolute `navigate`, `app_badge`). Safari 18.4 and later shows it and sets the badge even if the worker is slow. The worker's `push` handler shows the same JSON everywhere else, and it always calls `showNotification` so an older iPhone does not count the push as silent.

Skip `window.pushManager` as the only subscription path. It would drop iOS 16.4–18.3 and every non-Safari browser. Also skip a classic data payload that depends on the worker to decide whether to show anything. That is the failure mode that revokes iOS subscriptions.

Do not build a notification inbox or per-type toggles in this slice. Settings is on or off. The six event types above are the product.

## Phases and validation gates

### Phase 1: Manifest identity and message parser

**Changes:**

- [x] Add `id: '/'`, `scope: '/'`, and `name: 'Agent Kanban'` in `apps/web/vite.config.ts`.
- [x] Add `Cache-Control: no-cache` for `/sw.js` and `/manifest.webmanifest` in `firebase.json`.
- [x] Add `apps/web/src/lib/pushMessage.ts` that builds and parses the declarative JSON, truncates the body to stay under 3993 bytes, and rejects a non-absolute `navigate`.
- [x] Unit tests in `apps/web/src/__tests__/pushMessage.test.ts` covering declarative JSON parsing, fallback on malformed payloads, and UTF-8 byte-length truncation under 3993 bytes.
- [x] Update the manifest name assertions in `e2e/m0-auth.spec.ts` and `e2e/m4-pwa-polish.spec.ts`. Assert `id` and `scope`.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web exec vite build`
- Expected result: exit code 0. `apps/web/dist/manifest.webmanifest` has `display` `standalone`, `id` `/`, `scope` `/`, `start_url` `/`, and `name` `Agent Kanban`. `apps/web/dist/sw.js` still exists.
- If it fails: a missing `id` usually means the VitePWA `manifest` block was not the object that got built. A missing `sw.js` means `injectManifest` was switched on in this phase. Leave `generateSW` in place until Phase 4.

### Phase 2: Subscription storage

**Changes:**

- [x] Add Zod schemas in `packages/shared` for the subscribe body, delete body, and config response (`{ configured, publicKey, subscriptionCount, unreadCount }`).
- [x] Add `pushSubscriptions` and `pushState` writes in `apps/api/src/routes/push.ts` and `apps/api/src/services/webPush.ts`.
- [x] `GET /api/push/config`, `POST /api/push/subscriptions`, `DELETE /api/push/subscriptions`, `POST /api/push/ack`.
- [x] Emulator tests: a user can save and delete only their endpoint; a second user posting the same endpoint becomes the owner; `subscriptionCount` reflects active devices for the caller; the config response contains no endpoint and no keys and degrades gracefully (`configured: false`, `publicKey: null`) when VAPID env vars are unset; ack sets `unreadCount` to 0; Firestore client SDK still cannot read the collection.

**Validation Gate 2:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:push && pnpm --filter @agent-kanban/api test:rules"`
- Expected result: exit code 0. Add `test:push` to `apps/api/package.json` the same way as `test:webhooks`.
- If it fails: a rules failure means a test used the client SDK. A cross-user read means the handler returned `p256dh` or `endpoint`.

### Phase 3a `[x] [HUMAN]`: Provision VAPID secret and GitHub Actions env vars

Cloud deploy boundary before binding `defineSecret`: `.github/workflows/deploy.yml` auto-deploys on non-markdown pushes to `main`. `VAPID_PRIVATE_KEY` must exist in Google Secret Manager before Phase 3b binds it via `defineSecret` on `api` and `onEventCreated`.

**Manual setup:**

1. [x] Generate a VAPID key pair outside the repository: `npx web-push generate-vapid-keys`.
2. [x] Create `VAPID_PRIVATE_KEY` in Google Secret Manager with the private key, and verify the Functions runtime service account has `Secret Manager Secret Accessor` (or confirm CI's `roles/secretmanager.admin` grants it on deploy).
3. [x] Add `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT` (`mailto:` or `https:`, non-localhost), and `PUBLIC_APP_ORIGIN` (absolute origin, no trailing slash) to GitHub Actions Secrets (**Settings → Secrets and variables → Actions**).

**Validation Gate 3a:**

- Command / check: confirm `VAPID_PRIVATE_KEY` has an enabled secret version in GCP Secret Manager and all three GitHub Actions Secrets are set.
- Expected result: secret and GitHub Actions configuration ready for Phase 3b.
- If it fails: re-check Secret Manager IAM or secret naming before pushing Phase 3b code.

### Phase 3b: Recipient selection, sender, `deploy.yml` wiring, and live secret deploy gate

**Changes:**

- [x] Pure recipient and payload builder for all 6 event types (`card.due_soon`, `card.overdue`, `card.unsnoozed`, `card.follow_up_due`, `card.check_back_due`, `card.commented`), covered in `apps/api/src/__tests__` without the network.
- [x] `web-push` dependency (externalized in `apps/api/esbuild.config.mjs`). Sender sets per-origin `aud`, `TTL`, `Urgency`, and `Topic`, caches the VAPID JWT per origin, maps 404 and 410 to delete, and skips cleanly when VAPID is unconfigured.
- [x] Call the sender from `onEventCreated` after webhook dispatch, with errors caught and logged.
- [x] `POST /api/push/test` incrementing `pushState.unreadCount` by 1 and sending `"Notifications are on"` with `app_badge` set to the new count.
- [x] Bind `VAPID_PRIVATE_KEY` with `defineSecret` on `api` and `onEventCreated`. Wire `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`, and `PUBLIC_APP_ORIGIN` into `.github/workflows/deploy.yml` (`apps/api/.env` generator) and document them in `.env.example`. Tests inject a generated key pair and mock the HTTP send.
- [x] Emulator tests: due, overdue, unsnooze, follow-up, and check-back reach assignees only; a mention reaches the mentioned user and not the author; an aware-only user gets nothing; an agent comment writes no push because it writes no event; `POST /api/push/test` increments `unreadCount` and sends `app_badge`; a 410 response deletes the doc; a user outside `visibleToUserIds` is never selected; webhook dispatch still runs when the push sender throws.

**Validation Gate 3b:**

- Command / check: `firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:push && pnpm --filter @agent-kanban/api test:webhooks && pnpm --filter @agent-kanban/api test:events"`
- Live deploy gate: push to `main`, confirm `.github/workflows/deploy.yml` succeeds, and verify `GET /api/push/config` on the deployed HTTPS origin returns `configured: true` with the expected `publicKey` before starting Phase 4.
- Expected result: exit code 0 locally, no test opens a socket to `push.apple.com`, and live `/api/push/config` proves the `VAPID_PRIVATE_KEY` secret binding and env vars work in Cloud Functions.
- If it fails: a webhook regression means the push call is not isolated from `dispatchEventWebhooks`. A test that hangs is a real network send (the mock was not applied). A deploy failure on `api` or `onEventCreated` is usually the `VAPID_PRIVATE_KEY` secret version or `secretAccessor` propagation delay — confirm Phase 3a and retry before changing code.

### Phase 4: Service worker and Settings

**Changes:**

- [x] Switch to `injectManifest` and add `apps/web/src/sw.ts` with `skipWaiting()`, `clientsClaim()`, `push`, and `notificationclick` (navigating an open same-origin client to `data.url` or opening a window).
- [x] Settings section (server unconfigured + 4 permission states, active device count, unread count, single-device **Turn off**, **Send test notification**), gesture-safe subscribe, launch resync, best-effort sign-out cleanup before clearing the auth token, install instructions, and visibility ack (`POST /api/push/ack` + `clearAppBadge?.()`) for any signed-in client with `Notification.permission === 'granted'`.
- [x] Vitest for the parser and for the permission-state copy helper (which sentence and which button for each state). Playwright asserts the Settings section renders the install instructions when `Notification` is missing. Chromium in CI will not grant real push permission. Do not click through a live subscribe in Playwright.

**Validation Gate 4:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web build && pnpm exec playwright test e2e/m0-auth.spec.ts e2e/m4-pwa-polish.spec.ts`
- Expected result: exit code 0. Built `sw.js` contains a `push` listener string and is served at `/sw.js` with 200 in the hosting emulator.
- If it fails: `injectManifest` compile errors are usually a DOM lib missing on `sw.ts` (`webworker` in that file's tsconfig). A Playwright manifest failure is the `name` assertion from Phase 1.

### Phase 5: Docs and `[HUMAN]` iPhone end-to-end verification

Emulators and Playwright do not prove APNs or iOS Home Screen badges. Complete the live phone check before calling the feature done.

**Changes:**

- [x] Update `docs/DEPLOYMENT_SETUP.md` with `VAPID_PRIVATE_KEY`, `VAPID_PUBLIC_KEY`, `VAPID_SUBJECT`, `PUBLIC_APP_ORIGIN`, and the phone check. Update `docs/PRD.md` so push is in scope for this Home Screen behavior and email stays out of scope.
- [x] Add a short Home Screen notifications section to `README.md`: install, open from the icon, enable in Settings, badge clears on open, agent actions do not notify.
- [x] Deploy the Phase 4 frontend and run the `[HUMAN]` iPhone smoke check over the deployed HTTPS origin: Add to Home Screen, open the icon, Settings, Enable. Confirm the test notification and a badge of 1. Open the app and confirm the badge clears. Force a mention or use the test button again after ack and confirm the count is 1 rather than climbing from a stale value. Turn notifications off in iOS Settings, reopen, and confirm the server subscription is gone (Enable path or a log that DELETE ran).
- [x] Mark the completed boxes in this file and set **Status** to `Complete`.

**Validation Gate 5:**

- Command / check: `pnpm ci:verify`, then the iPhone smoke check above.
- Expected result: `pnpm ci:verify` exits 0. The iPhone shows the test notification and the badge, and opening the app clears the badge.
- If APNs returns `BadJwtToken`: `VAPID_SUBJECT` is missing or not a URL, or `aud` was not the endpoint origin.
- If APNs returns 201 and the phone shows nothing: the icon is a bookmark, notification permission is off, or the payload was not declarative JSON. Inspect the Home Screen web app from Safari's Develop menu.

## Implementation gotchas & lessons learned

Building and verifying this against a real iPhone surfaced six pitfalls that unit tests and emulators could not catch on their own:

1. **APNs `Topic` header rejects valid-looking strings (`400 BadWebPushTopic`):** `web-push` only checks `[A-Za-z0-9_-]` up to 32 characters, and desktop Chrome/FCM accepts arbitrary strings. Apple APNs strictly parses RFC 8030 `Topic` as `base64url` and rejects strings whose `length % 4 === 1`—which hit `"push-test"` (9 chars) as well as `"unsnooze-"` + 16 hex chars (25 chars). Keeping human-readable `notification.tag` in JSON while hashing it via `formatPushTopic(tag)` (18 SHA-256 bytes → 24-character `base64url`) satisfies both browsers and APNs.
2. **Multi-device partial failures hidden by `sent > 0`:** When desktop Chrome (FCM) succeeded (`201`) and iPhone APNs rejected (`400`), `POST /api/push/test` returned `{ sent: 1, failed: 1 }`, and checking only `result.sent > 0` showed `"Test notification sent."` in the UI—hiding the failure until Cloud Functions logs were inspected. Settings now reports partial failures (`Delivered to X device(s), but Y device(s) failed.`), and the sender logs `status`, `apns-id`, and `reason` on every non-2xx push.
3. **`Notification.permission === 'granted'` does not mean "subscribed" (and Turn off vs launch resync):** Browser permission persists after `subscription.unsubscribe()` or when no server row exists. Treating `permission === 'granted'` as `"Notifications on"` produced `400 NO_PUSH_SUBSCRIPTION` on test sends, made **Turn off** appear broken in Settings, and allowed `resyncPushOnLaunch` to silently re-subscribe a turned-off device. Settings now requires all three (`permission === 'granted'`, local `getSubscription() !== null`, and server `subscriptionCount > 0`), **Turn off** stores a per-device opt-out flag (`localStorage`), `subscribeCurrentDevice` / `resyncPushOnLaunch` compare `applicationServerKey` bytes before reusing a browser subscription, and **Send test notification** auto-recovers from `NO_PUSH_SUBSCRIPTION`.
4. **Declarative Web Push (`web_push: 8030`) vs Service Worker dual path & iOS constraints:** Safari 18.4+ displays Declarative Web Push JSON and updates `app_badge` while closed without waking the worker, whereas Chrome, Firefox, and iOS 16.4–18.3 rely on the `injectManifest` worker (`apps/web/src/sw.ts`) parsing the same JSON and calling `showNotification`. iOS revokes subscriptions after repeated silent pushes, `navigator.setAppBadge()` cannot run while closed, and `pushManager.subscribe()` while `permission === 'default'` consumes the tap gesture—requiring `VAPID_PUBLIC_KEY` to be prefetched on mount with no `await` before subscribing.
5. **Shared `unreadCount`, focus-ack timing, and 15-minute scanner latency (live testing traps):** `pushState/{userId}.unreadCount` is shared across devices and cleared to `0` (`POST /api/push/ack`) whenever any granted client becomes visible—so leaving the Home Screen app open immediately resets the count and hides the badge. Creating an overdue card also waits up to 15 minutes for the next `scanDueCards` run (once per due cycle). Reliable live testing requires closing the Home Screen app and locking the iPhone, then sending a test push (or human `@mention`) from another device; desktop Chrome/macOS also ignores `app_badge` and depends on OS notification/Focus settings.
6. **Cloud deploy secret ordering & real-device boundary:** Binding `defineSecret('VAPID_PRIVATE_KEY')` fails `.github/workflows/deploy.yml` if the secret does not already exist in Google Secret Manager, requiring a `[HUMAN]` provisioning gate and live `/api/push/config` check before Phase 4. `VAPID_SUBJECT` must be a non-localhost `mailto:` or `https:` URI (`BadJwtToken`), `PUBLIC_APP_ORIGIN` must match the installed Home Screen origin without a trailing slash, `web-push@4.0.0` (pure ESM) is externalized in `esbuild.config.mjs`, and emulators/Playwright mock push delivery—so only a deployed HTTPS build plus a locked real iPhone proves APNs headers, VAPID JWTs, and Home Screen badges work end-to-end.

## Out of scope

- Email.
- A notification inbox or history screen.
- Per-event or per-card mute controls.
- Per-device management list or "remove all devices" button.
- Pushes for `card.created`, `card.updated`, `card.status_changed`, `card.completed`, `card.rescore_requested`, or `cards.bulk_updated`.
- Pushes for agent-authored writes.
- A retry outbox. Add one later if missed due alerts show up in practice. The scanner's once-only flags are the reason a missed due push stays missed.
- Native iOS or Android apps.
- Notification action buttons.

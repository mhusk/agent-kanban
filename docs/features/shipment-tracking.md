# Shipment tracking

A card can store up to 10 packages. Adding a package also creates a Ship24 tracker when the monthly cap allows it. Ship24 pushes updates to `POST /webhooks/ship24`. A daily poll refreshes trackers that have not synced in about 24 hours.

After deploy, set Ship24's Webhook URL to `https://<FIREBASE_PROJECT_ID>.web.app/webhooks/ship24`. `SHIP24_API_KEY` and `SHIP24_WEBHOOK_SECRET` must already exist in Secret Manager. The API key is bound to `api` and `dailyMaintenance`. The webhook secret is bound to `api`, which serves `POST /webhooks/ship24` via the Firebase Hosting rewrite.

## Fields

`shipments` lives on the card document. A card that omits it reads as `[]`. Each item:

| Field | Stored value |
| :--- | :--- |
| `trackingNumber` | Required. Trimmed, uppercased, and limited to letters, digits, and hyphens. Unique on the card. Amazon TBA numbers are rejected. |
| `carrier` | `usps`, `ups`, `fedex`, `other`, or `null`. Omit it on write to detect a carrier. `null` means unknown and skips detection. |
| `label` | Optional short name, such as `Monitor`. |
| `followEta` | Boolean, default `false`. When a sync changes `estimatedDelivery` to a new date, the card due becomes that date (`YYYY-MM-DD`, `dueHasTime: false`). A delivery that completes the card leaves the due date to the normal completion path. |
| `onDelivered` | `note` (default) or `complete`. On the first `delivered` update, `complete` runs the normal card completion path and `note` adds a delivered comment. |
| `status` | `pending` (default), `in_transit`, `out_for_delivery`, `delivered`, `exception`, or `unknown`. Ship24 milestones map onto this set. |
| `statusLabel` | Short milestone label, or `null` on older rows. |
| `statusMilestone` | Ship24 milestone (`pending`, `info_received`, `in_transit`, `out_for_delivery`, `failed_attempt`, `available_for_pickup`, `delivered`, `exception`) or `null`. |
| `estimatedDelivery` | `YYYY-MM-DD` or `null`. |
| `lastEvent` | A short string from an agent, or `{ description, location, time }` after a sync. `null` when unknown. |
| `lastCheckedAt` | Timestamp or `null`. Set on each sync. |
| `lastSyncedAt` | Timestamp of the last applied Ship24 update, or `null`. |
| `trackerId` | Ship24 tracker id, or `null` when the package is not tracked. |
| `trackingState` | `pending`, `tracked`, `untracked`, or `error`. Older rows read as `pending`. |
| `trackingError` | Reason the package was not tracked, or `null`. |
| `handledKeys` | Ids of delay, exception, and delivery actions already applied. |
| `addedAt` | Timestamp set when the package is added. |
| `addedBy` | Agent name when the caller is an agent (`X-Agent-Name`, or the tool `agentName` argument). `null` for a human. |

`detectShipmentCarrier` in `packages/shared` matches UPS (`1Z` plus 16 letters or digits), FedEx (12 or 15 digits, or 20 digits that do not start with 9), and USPS (21 or 22 digits, or 20 digits that start with 9). Anything else is `null`. An explicit carrier is stored as sent.

## API

MCP `manage_card_shipment` takes `action` `add` or `remove`, plus `cardId` and `trackingNumber`. The same handlers serve `POST /api/cards/:id/shipments` and `DELETE /api/cards/:id/shipments/:trackingNumber`.

Use it when a shipping or tracking email arrives for a purchase that already has a card. Adding or removing a package writes `card.shipment_added` or `card.shipment_removed` activity. Agent writes still do not emit events. The add call saves the package even when Ship24 is unavailable.

`get_card`, search hits, and list or snapshot rows with full card details include `shipments`. Compact rows do not. A search hit that does not fit the response budget can drop shipment entries. It does not shorten a tracking number.

## Ship24 sync

`POST https://api.ship24.com/public/v1/trackers` runs after a package is saved. A known carrier sends `us-post`, `ups`, or `fedex`. A Firestore counter `ship24Usage/{YYYY-MM}` (UTC) stops new trackers after 10 in that month. Over the cap, or when the call fails, the package stays on the card with `trackingState` `untracked` or `error`. Removing a package does not delete the Ship24 tracker.

The webhook checks `Authorization: Bearer <SHIP24_WEBHOOK_SECRET>` and answers `401` otherwise. Empty or test bodies answer `200`. Updates are matched through `shipmentIndex` by tracker id or tracking number. A later ETA, an exception, or a failed attempt adds one comment per event. The same event does not comment twice. Stored priority is not changed. The daily poll runs inside `dailyMaintenance` once a day (`0 8 * * *` UTC) and refreshes at most 10 active, undelivered trackers whose `lastSyncedAt` is older than 24 hours.

Firestore rules stay deny-all for client SDK access. The lookup and counter are single-document reads, so no composite index is required.

# Shipment tracking

A card can store up to 10 packages. This is the data model and the agent write API. It does not call a tracking provider. A follow-up PR will apply 17TRACK webhook updates, move a card due date when `followEta` is true, and run `onDelivered`.

## Fields

`shipments` lives on the card document. A card that omits it reads as `[]`. Each item:

| Field | Stored value |
| :--- | :--- |
| `trackingNumber` | Required. Trimmed, uppercased, and limited to letters, digits, and hyphens. Unique on the card. Amazon TBA numbers are rejected. |
| `carrier` | `usps`, `ups`, `fedex`, `other`, or `null`. Omit it on write to detect a carrier. `null` means unknown and skips detection. |
| `label` | Optional short name, such as `Monitor`. |
| `followEta` | Boolean, default `false`. Stored only. A later sync may set the card due date from the estimated delivery date. |
| `onDelivered` | `note` (default) or `complete`. Stored only. `complete` will mark the card done later. `note` will add a comment later. |
| `status` | `pending` (default), `in_transit`, `out_for_delivery`, `delivered`, `exception`, or `unknown`. |
| `estimatedDelivery` | `YYYY-MM-DD` or `null`. |
| `lastEvent` | Short string or `null`. |
| `lastCheckedAt` | Timestamp or `null`. The provider sets this later. |
| `addedAt` | Timestamp set when the package is added. |
| `addedBy` | Agent name when the caller is an agent (`X-Agent-Name`, or the tool `agentName` argument). `null` for a human. |

`detectShipmentCarrier` in `packages/shared` matches UPS (`1Z` plus 16 letters or digits), FedEx (12 or 15 digits, or 20 digits that do not start with 9), and USPS (21 or 22 digits, or 20 digits that start with 9). Anything else is `null`. An explicit carrier is stored as sent.

## API

MCP `manage_card_shipment` takes `action` `add` or `remove`, plus `cardId` and `trackingNumber`. The same handlers serve `POST /api/cards/:id/shipments` and `DELETE /api/cards/:id/shipments/:trackingNumber`.

Use it when a shipping or tracking email arrives for a purchase that already has a card. Adding or removing a package writes `card.shipment_added` or `card.shipment_removed` activity. Agent writes still do not emit events.

`get_card`, search hits, and list or snapshot rows with full card details include `shipments`. Compact rows do not. A search hit that does not fit the response budget can drop shipment entries. It does not shorten a tracking number.

Firestore rules stay deny-all for client SDK access. No new index is required, because shipments are fields on the card document.

# Actionable from

**Status:** Complete.

`actionableFrom` is a nullable datetime on a card. It tells a focus pick whether the card is ready to work, without hiding the card.

## Contract

- Null means the card is actionable now. `due` is only the deadline.
- A future value means focus picks skip the card until that time.
- The card stays in `snapshot.cards` and on the board. It is not moved to `deferredCards`.
- `YYYY-MM-DD` resolves to 09:00 in `HOUSEHOLD_TIMEZONE` on create and update, the same rule as `checkBackAt`.
- A datetime is stored as given.
- Existing documents that omit the field read as null. There is no backfill.
- `create_card` and `update_card` set and clear it. `update_card` is strict, so the field is declared there. Null clears it. Omitting it on update leaves the stored value.
- Full card reads (`get_card`) and compact rows (`list_cards`, `get_workspace_snapshot`) include it.
- `list_cards` and `get_workspace_snapshot` tell the caller to skip a card for focus when `actionableFrom` is in the future.
- The MCP input schema uses its own Zod instance so the field is not aliased to `due` with `$ref`.

`deferUntil`, `checkBackAt`, `followUpAt`, and `due` are unchanged. A future `deferUntil` still snoozes the card into `deferredCards`. There is no new Firestore index, scanner pass, or webhook.

## Left out

The board and card detail do not show or edit `actionableFrom`. Bulk update does not set it. A later UI pass can add a display and editor if a person needs to change the field without an agent.

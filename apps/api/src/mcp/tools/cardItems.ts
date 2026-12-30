import {
  EntityIdSchema,
  IsoDateOnlySchema,
  NoteSchema,
  IsoDateTimeSchema,
  ShipmentCarrierSchema,
  ShipmentOnDeliveredSchema,
  ShipmentStatusSchema,
  calendarDateSchema,
} from '@agent-kanban/shared';
import { z } from 'zod';
import {
  addCardLinkHandler,
  addChecklistItemHandler,
  createChecklistHandler,
  deleteCardLinkHandler,
  deleteChecklistHandler,
  deleteChecklistItemHandler,
  reorderChecklistItemsHandler,
  updateChecklistHandler,
  updateChecklistItemHandler,
} from '../../handlers/checklists.js';
import { createCardCommentHandler } from '../../handlers/comments.js';
import { addCardShipmentHandler, removeCardShipmentHandler } from '../../handlers/shipments.js';
import { AppError } from '../../lib/errors.js';
import { idempotencyKeyInputSchema, type McpToolContext } from './shared.js';

export function registerCardItemTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth, options } = ctx;

  // 15. add_comment
  registerTool(
    'add_comment',
    {
      description:
        "Post a comment on a card. @ handles resolve to household users and to the caller's own agent connections. Pass optional `idempotencyKey` for safe retries (`replayed: true` on replay).",
      inputSchema: {
        cardId: EntityIdSchema,
        text: z.string().trim().min(1).max(10000),
        idempotencyKey: idempotencyKeyInputSchema().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await createCardCommentHandler(agentAuth(agentName), cardId, body, {
          idempotencyKey,
          householdTimezone: options.householdTimezone,
        });
        return { ...res.body, replayed: res.replayed };
      }),
  );

  // 16. manage_checklist
  registerTool(
    'manage_checklist',
    {
      description:
        'Create, update, reorder, or delete checklists and checklist items. An item is unanswered (both false), yes (`checked: true`, which clears no), or no (`declined: true`, which clears yes). `checked: false` clears yes and leaves no. `declined: false` clears no and leaves yes. Both true is rejected. Optional `due` is YYYY-MM-DD or null. For `add_item`, optionally pass one of `position` (0-based index; 0 = top; >= length appends), `afterItemId`, or `beforeItemId` to insert in place instead of appending. For `reorder_items`, pass either `itemIds` (complete exact permutation of existing item IDs) or `itemId` with one of `position`, `afterItemId`, or `beforeItemId`. Pass optional `idempotencyKey` for safe retries (`replayed: true` on replay).',
      inputSchema: {
        action: z.enum([
          'create_checklist',
          'update_checklist',
          'delete_checklist',
          'add_item',
          'update_item',
          'delete_item',
          'reorder_items',
        ]),
        cardId: EntityIdSchema,
        checklistId: EntityIdSchema.optional(),
        itemId: EntityIdSchema.optional(),
        title: z.string().trim().min(1).max(200).optional(),
        items: z
          .array(
            z.object({
              id: EntityIdSchema.optional(),
              text: z.string().trim().min(1).max(500),
              checked: z
                .boolean()
                .optional()
                .describe('Yes when true (clears no). False clears yes and leaves no.'),
              declined: z
                .boolean()
                .optional()
                .describe('No when true (clears yes). False clears no and leaves yes.'),
              due: IsoDateOnlySchema.nullable().optional(),
            }),
          )
          .optional(),
        text: z.string().trim().min(1).max(500).optional(),
        checked: z
          .boolean()
          .optional()
          .describe('Yes when true (clears no). False clears yes and leaves no.'),
        declined: z
          .boolean()
          .optional()
          .describe('No when true (clears yes). False clears no and leaves yes.'),
        due: IsoDateOnlySchema.nullable().optional(),
        position: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            '0-based target index for add_item or single-item reorder_items (0 = top; values >= length append). Mutually exclusive with afterItemId and beforeItemId.',
          ),
        afterItemId: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .optional()
          .describe(
            'Insert or move item immediately after this checklist item ID (for add_item or single-item reorder_items). Mutually exclusive with position and beforeItemId.',
          ),
        beforeItemId: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .optional()
          .describe(
            'Insert or move item immediately before this checklist item ID (for add_item or single-item reorder_items). Mutually exclusive with position and afterItemId.',
          ),
        itemIds: z
          .array(z.string().trim().min(1).max(128))
          .optional()
          .describe(
            'Complete ordered list of all existing checklist item IDs for reorder_items (exact permutation; mutually exclusive with itemId/position/afterItemId/beforeItemId).',
          ),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        idempotencyKey: idempotencyKeyInputSchema().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ action, cardId, checklistId, itemId, idempotencyKey, agentName, ...rest }) =>
      invokeTool(async () => {
        const auth = agentAuth(agentName);
        const deps = {
          idempotencyKey,
          householdTimezone: options.householdTimezone,
        };
        let res;
        switch (action) {
          case 'create_checklist':
            res = await createChecklistHandler(auth, cardId, rest, deps);
            break;
          case 'update_checklist':
            res = await updateChecklistHandler(auth, cardId, checklistId, rest, deps);
            break;
          case 'delete_checklist':
            res = await deleteChecklistHandler(auth, cardId, checklistId, rest, deps);
            break;
          case 'add_item':
            res = await addChecklistItemHandler(auth, cardId, checklistId, rest, deps);
            break;
          case 'update_item':
            res = await updateChecklistItemHandler(auth, cardId, checklistId, itemId, rest, deps);
            break;
          case 'delete_item':
            res = await deleteChecklistItemHandler(auth, cardId, checklistId, itemId, rest, deps);
            break;
          case 'reorder_items':
            res = await reorderChecklistItemsHandler(
              auth,
              cardId,
              checklistId,
              { ...rest, ...(itemId !== undefined ? { itemId } : {}) },
              deps,
            );
            break;
        }
        return { ...res.body, replayed: res.replayed };
      }),
  );

  // 17. toggle_checklist_item
  registerTool(
    'toggle_checklist_item',
    {
      description:
        'Set a checklist item to yes (`checked`), no (`declined`), or unanswered, or update `text` or `due` (YYYY-MM-DD or null). Yes clears no. No clears yes. `checked: false` alone clears yes and leaves no. `declined: false` alone clears no and leaves yes. Both true is rejected. Pass optional `idempotencyKey` for safe retries (`replayed: true` on replay).',
      inputSchema: {
        cardId: EntityIdSchema,
        checklistId: EntityIdSchema,
        itemId: EntityIdSchema,
        checked: z
          .boolean()
          .optional()
          .describe('Yes when true (clears no). False clears yes and leaves no.'),
        declined: z
          .boolean()
          .optional()
          .describe('No when true (clears yes). False clears no and leaves yes.'),
        text: z.string().trim().min(1).max(500).optional(),
        due: IsoDateOnlySchema.nullable().optional(),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        idempotencyKey: idempotencyKeyInputSchema().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, checklistId, itemId, idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await updateChecklistItemHandler(
          agentAuth(agentName),
          cardId,
          checklistId,
          itemId,
          body,
          {
            idempotencyKey,
            householdTimezone: options.householdTimezone,
          },
        );
        return { ...res.body, replayed: res.replayed };
      }),
  );

  // 18. manage_link
  registerTool(
    'manage_link',
    {
      description:
        'Add or remove an HTTP/HTTPS link attachment on a card. Pass optional `idempotencyKey` for safe retries (`replayed: true` on replay).',
      inputSchema: {
        action: z.enum(['add', 'delete']),
        cardId: EntityIdSchema,
        linkId: EntityIdSchema.optional(),
        url: z.string().url().optional(),
        label: z.string().trim().min(1).max(200).optional(),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        idempotencyKey: idempotencyKeyInputSchema().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ action, cardId, linkId, idempotencyKey, agentName, ...rest }) =>
      invokeTool(async () => {
        const auth = agentAuth(agentName);
        const deps = {
          idempotencyKey,
          householdTimezone: options.householdTimezone,
        };
        const res =
          action === 'add'
            ? await addCardLinkHandler(auth, cardId, rest, deps)
            : await deleteCardLinkHandler(auth, cardId, linkId, rest, deps);
        return { ...res.body, replayed: res.replayed };
      }),
  );

  registerTool(
    'manage_card_shipment',
    {
      description:
        'Add or remove a package on a card. Use this when a shipping or tracking email arrives for a purchase that already has a card. `action` is `add` or `remove`. `trackingNumber` is stored trimmed and uppercased, deduped per card, with at most 10 packages. Amazon TBA numbers are not supported. Omit `carrier` to detect USPS, UPS, or FedEx; pass `usps`, `ups`, `fedex`, `other`, or `null` when you already know. Optional `label` (for example "Monitor"), `followEta` (default false), and `onDelivered` (`note` default, or `complete`) are stored only: this call does not move the due date or complete the card. Optional `status`, `estimatedDelivery` (YYYY-MM-DD), and `lastEvent` record what you already know and default to pending, null, and null. `addedBy` is the agent name from `X-Agent-Name` or `agentName` when the caller is an agent. Full card reads (`get_card`, search, and list or snapshot with `view: "full"`) include `shipments`. Compact rows do not.',
      inputSchema: {
        action: z.enum(['add', 'remove']),
        cardId: EntityIdSchema,
        trackingNumber: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe('Stored uppercased. Amazon TBA numbers are not supported.'),
        carrier: ShipmentCarrierSchema.nullable()
          .optional()
          .describe('usps, ups, fedex, other, or null. Omit to detect USPS, UPS, or FedEx.'),
        label: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe('Short package name, such as Monitor.'),
        followEta: z
          .boolean()
          .optional()
          .describe(
            'Stored only. A later sync may move the card due date to the ETA. Default false.',
          ),
        onDelivered: ShipmentOnDeliveredSchema.optional().describe(
          'Stored only. note (default) adds a comment later; complete marks the card done later. This call does neither.',
        ),
        status: ShipmentStatusSchema.optional().describe('Defaults to pending.'),
        estimatedDelivery: calendarDateSchema()
          .nullable()
          .optional()
          .describe('YYYY-MM-DD or null.'),
        lastEvent: z.string().trim().min(1).max(200).nullable().optional(),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ action, cardId, trackingNumber, agentName, ...rest }) =>
      invokeTool(() => {
        const auth = agentAuth(agentName);
        switch (action) {
          case 'add':
            return addCardShipmentHandler(auth, cardId, { ...rest, trackingNumber });
          case 'remove':
            return removeCardShipmentHandler(auth, cardId, trackingNumber, rest);
          default: {
            const unsupported: never = action;
            throw new AppError(
              400,
              'VALIDATION_ERROR',
              `Unsupported shipment action: ${String(unsupported)}`,
            );
          }
        }
      }),
  );
}

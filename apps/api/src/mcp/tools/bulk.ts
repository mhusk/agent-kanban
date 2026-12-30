import { EntityIdSchema, McpBulkCardUpdateItemSchema, NoteSchema } from '@agent-kanban/shared';
import { z } from 'zod';
import { bulkCompleteCardsHandler, bulkUpdateCardsHandler } from '../../handlers/priorities.js';
import {
  PRIORITY_SCORE_WRITE_NOTE,
  idempotencyKeyInputSchema,
  type McpToolContext,
} from './shared.js';

export function registerBulkTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth, options } = ctx;

  // bulk_update_cards
  registerTool(
    'bulk_update_cards',
    {
      description: `Atomically update status, tags, priorityScore/priorityBaseScore/priorityEscalation/priorityReason, due/dueInDays, archive, assignees, nextActionAt/nextActionInDays/nextActionReason, waitingOn, pinned, sortOrder, or rescore across visible cards. Recurring cards cannot be set to done; use bulk_complete_cards. nextActionReason="follow_up" can only be set on a blocked card. \`priorityScore\` sets the stored floor. ${PRIORITY_SCORE_WRITE_NOTE}`,
      inputSchema: {
        updates: z.array(McpBulkCardUpdateItemSchema).min(1).max(200),
        idempotencyKey: idempotencyKeyInputSchema().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await bulkUpdateCardsHandler(agentAuth(agentName), body, {
          idempotencyKey,
          householdTimezone: options.householdTimezone,
        });
        return { ...res.body, replayed: res.replayed };
      }),
  );

  registerTool(
    'bulk_complete_cards',
    {
      description:
        'Atomically complete visible cards. Non-recurring cards are marked done and clear nextActionAt/waitingOn. Recurring cards reset in place with the next due date, unchecked checklists, and auto-defer (nextActionReason="deferred").',
      inputSchema: {
        cardIds: z.array(EntityIdSchema).min(1).max(200),
        idempotencyKey: idempotencyKeyInputSchema().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await bulkCompleteCardsHandler(agentAuth(agentName), body, {
          idempotencyKey,
          householdTimezone: options.householdTimezone,
        });
        return { ...res.body, replayed: res.replayed };
      }),
  );
}

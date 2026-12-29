import {
  BulkPriorityUpdateItemSchema,
  EntityIdSchema,
  McpBulkCardUpdateItemSchema,
  NoteSchema,
} from '@agent-kanban/shared';
import { z } from 'zod';
import {
  bulkCompleteCardsHandler,
  bulkUpdateCardsHandler,
  bulkUpdatePrioritiesHandler,
} from '../../handlers/priorities.js';
import { idempotencyKeyInputSchema, type McpToolContext } from './shared.js';

export function registerBulkTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth, options } = ctx;

  // 13. bulk_update_priorities
  registerTool(
    'bulk_update_priorities',
    {
      description:
        'Atomically update the stored priority floor and priorityReason across multiple visible cards. `priorityScore` is the floor. Reads add a time bonus on top. Optional `priorityBaseScore` sets the floor and wins when both are sent. Sending the effective `priorityScore` back does not raise the floor. Optional `priorityEscalation` is `auto` or `locked` (`locked` keeps the score at the floor).',
      inputSchema: {
        updates: z.array(BulkPriorityUpdateItemSchema).min(1).max(200),
        idempotencyKey: idempotencyKeyInputSchema().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await bulkUpdatePrioritiesHandler(agentAuth(agentName), body, {
          idempotencyKey,
          householdTimezone: options.householdTimezone,
        });
        return { ...res.body, replayed: res.replayed };
      }),
  );

  // 14. bulk_update_cards
  registerTool(
    'bulk_update_cards',
    {
      description:
        'Atomically update status, tags, due/dueInDays, archive, assignees, nextActionAt/nextActionInDays/nextActionReason, waitingOn, pinned, sortOrder, or rescore across visible cards. Recurring cards cannot be set to done; use bulk_complete_cards. nextActionReason="follow_up" can only be set on a blocked card.',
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

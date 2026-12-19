import {
  EntityIdSchema,
  EventTypeSchema,
  SubscriptionFiltersSchema,
  WebhookAuthTypeSchema,
} from '@agent-kanban/shared';
import { z } from 'zod';
import { listEventsHandler } from '../../handlers/events.js';
import {
  createSubscriptionHandler,
  deleteSubscriptionHandler,
  listSubscriptionsHandler,
  updateSubscriptionHandler,
} from '../../handlers/subscriptions.js';
import type { McpToolContext } from './shared.js';

export function registerEventsAndWebhookTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth } = ctx;
  const MCP_DEFAULT_PAGE_LIMIT = ctx.defaultPageLimit;
  const MCP_PAGE_BYTE_BUDGET = ctx.pageByteBudget;

  // 19. list_events
  registerTool(
    'list_events',
    {
      description:
        'Poll visible domain events. Pass `since` or `cursor` (the previous `nextCursor`) to continue. Pages to the response budget (`returned`, `hasMore`, `nextCursor`). An event with `textTrimmed: true` shortened a long payload or note. When `hasMore` is false, `nextCursor` stays on the last event so the next poll does not replay older events.',
      inputSchema: {
        since: z.string().trim().min(1).optional(),
        cursor: z.string().trim().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        type: EventTypeSchema.optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        listEventsHandler(agentAuth(), args, {
          defaultLimit: MCP_DEFAULT_PAGE_LIMIT,
          maxPageBytes: MCP_PAGE_BYTE_BUDGET,
        }),
      ),
  );

  // 20. manage_subscriptions
  registerTool(
    'manage_subscriptions',
    {
      description:
        'List, create, update, or delete filtered webhook subscriptions. `connectionId` sets the agent connection that owns the subscription. A mention wake still delivers `card.commented` to that active subscription.',
      inputSchema: {
        action: z.enum(['list', 'create', 'update', 'delete']),
        subscriptionId: EntityIdSchema.optional(),
        connectionId: EntityIdSchema.nullable().optional(),
        webhookUrl: z.string().url().optional(),
        authType: WebhookAuthTypeSchema.optional(),
        secret: z.string().min(16).max(512).optional(),
        filters: SubscriptionFiltersSchema.optional(),
        active: z.boolean().optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ action, subscriptionId, agentName, ...rest }) =>
      invokeTool(() => {
        const auth = agentAuth(agentName);
        switch (action) {
          case 'list':
            return listSubscriptionsHandler(auth);
          case 'create':
            return createSubscriptionHandler(auth, rest);
          case 'update':
            return updateSubscriptionHandler(auth, subscriptionId, rest);
          case 'delete':
            return deleteSubscriptionHandler(auth, subscriptionId);
        }
      }),
  );
}

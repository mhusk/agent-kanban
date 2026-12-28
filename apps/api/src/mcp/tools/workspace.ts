import { EntityIdSchema, SmartQueryTypeSchema } from '@agent-kanban/shared';
import { z } from 'zod';
import { weeklyAnalyticsHandler } from '../../handlers/analytics.js';
import { listCardActivityHandler, listGlobalActivityHandler } from '../../handlers/cards.js';
import { smartQueryCardsHandler, workspaceSnapshotHandler } from '../../handlers/priorities.js';
import { listTagsHandler } from '../../handlers/tags.js';
import { listUsersHandler } from '../../handlers/users.js';
import { PRIORITY_SCORE_READ_NOTE, type McpToolContext } from './shared.js';

export function registerWorkspaceTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth, options } = ctx;
  const MCP_DEFAULT_PAGE_LIMIT = ctx.defaultPageLimit;
  const MCP_PAGE_BYTE_BUDGET = ctx.pageByteBudget;

  // 5. get_workspace_snapshot
  registerTool(
    'get_workspace_snapshot',
    {
      description: `Paged workspace snapshot of open visible cards with dues, checklist counts, and tags. Defaults to compact rows (\`compact: true\`) with \`returned\`, \`limit\`, \`hasMore\`, \`nextCursor\`, and \`totalOpenCount\`; pass \`cursor\` to page remaining open cards or call \`get_card\` for full card detail. Page 1 includes deferred cards and tags within the response budget; \`deferredTruncated: true\` means more deferred cards exist than fit (\`list_recurring_cards\` pages them), \`tagsTruncated: true\` means more tags exist (\`list_tags\` lists all), and \`textTrimmed: true\` on a card means long text was shortened. Each card includes \`nextActionAt\`, \`nextActionReason\`, structured \`waitingOn\`, and a derived \`attention\` summary (\`{ state, resurfaces, overdue, dueSoon }\`). Skip a card for focus when \`attention.state\` is \`not_yet_actionable\` or \`deferred\`. ${PRIORITY_SCORE_READ_NOTE} To-Do order uses the effective score after pins. Deferred cards stay in defer order.`,
      inputSchema: {
        view: z.enum(['compact', 'full']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().trim().min(1).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        workspaceSnapshotHandler(agentAuth(), {
          householdTimezone: options.householdTimezone,
          query: args,
          defaultView: 'compact',
          defaultLimit: MCP_DEFAULT_PAGE_LIMIT,
          maxPageBytes: MCP_PAGE_BYTE_BUDGET,
        }),
      ),
  );

  registerTool(
    'list_tags',
    {
      description:
        'List the visibility-scoped tag vocabulary with open counts, total counts, note counts, and last-used timestamps.',
      inputSchema: {
        includeArchived: z.boolean().optional(),
      },
    },
    async (args) => invokeTool(() => listTagsHandler(agentAuth(), args)),
  );

  registerTool(
    'get_weekly_analytics',
    {
      description:
        'Weekly factory-line analytics for visible cards: Monday–Sunday throughput (one-off and recurring), inflow versus outflow, WIP age, completed cards for the selected week, and a stale-card queue. Optional weeks (1–26, default 8), weekStart (Monday YYYY-MM-DD), assignedTo (userId or "me"), tag, and stale-day thresholds.',
      inputSchema: {
        weeks: z.number().int().min(1).max(26).optional(),
        weekStart: z.string().optional(),
        assignedTo: z.string().optional(),
        tag: z.string().optional(),
        doingStaleDays: z.number().int().min(1).max(365).optional(),
        blockedNoFollowUpStaleDays: z.number().int().min(1).max(365).optional(),
        blockedStaleDays: z.number().int().min(1).max(365).optional(),
        todoStaleDays: z.number().int().min(1).max(365).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        weeklyAnalyticsHandler(agentAuth(), args, {
          householdTimezone: options.householdTimezone,
        }),
      ),
  );

  registerTool(
    'list_users',
    {
      description:
        'List household members with their user id, handle, and displayName (handles can also be passed to assignedUserIds and awareUserIds).',
      inputSchema: {},
    },
    async () =>
      invokeTool(async () => {
        const { users } = await listUsersHandler();
        return {
          users: users.map((u) => ({
            id: u.id,
            handle: u.handle,
            displayName: u.displayName,
          })),
        };
      }),
  );

  // 6. smart_query_cards
  registerTool(
    'smart_query_cards',
    {
      description:
        'Run a smart query (`overdue_or_due_within_days`, `stale_in_todo_days`, or `upcoming_recurring`) on visible cards. `priorityScore` is the stored floor plus a time bonus; `priorityBaseScore` is the floor. `priorityEscalation: "locked"` keeps the score at the floor.',
      inputSchema: {
        query: SmartQueryTypeSchema,
        days: z.number().int().min(0).max(3650).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        smartQueryCardsHandler(agentAuth(), args, {
          householdTimezone: options.householdTimezone,
        }),
      ),
  );

  // 7. get_activity
  registerTool(
    'get_activity',
    {
      description:
        'List activity for one card (`cardId`) or the whole household. Pages to the response budget (`returned`, `hasMore`, `nextCursor`). Pass `nextCursor` as `cursor` for the next page. An entry with `textTrimmed: true` shortened long text.',
      inputSchema: {
        cardId: EntityIdSchema.optional(),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().trim().min(1).optional(),
      },
    },
    async ({ cardId, ...pagination }) =>
      invokeTool(() => {
        const pageDeps = {
          defaultLimit: MCP_DEFAULT_PAGE_LIMIT,
          maxPageBytes: MCP_PAGE_BYTE_BUDGET,
        };
        return cardId
          ? listCardActivityHandler(agentAuth(), cardId, pagination, pageDeps)
          : listGlobalActivityHandler(agentAuth(), pagination, pageDeps);
      }),
  );
}

import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  APP_NAME,
  BulkCardUpdateItemSchema,
  BulkPriorityUpdateItemSchema,
  CardStatusSchema,
  CreateChecklistInputSchema,
  EntityIdSchema,
  EventTypeSchema,
  IsoDateOnlySchema,
  IsoDateTimeSchema,
  actionableFromInputSchema,
  cardDueSchema,
  isoDateTimeSchema,
  NormalizedTagsSchema,
  NoteSchema,
  RecurrenceSchema,
  SHARED_VERSION,
  SmartQueryTypeSchema,
  SubscriptionFiltersSchema,
  ShipmentCarrierSchema,
  ShipmentOnDeliveredSchema,
  ShipmentStatusSchema,
  UpdateLinkAttachmentInputSchema,
  WaitingOnInputSchema,
  WebhookAuthTypeSchema,
  calendarDateSchema,
} from '@agent-kanban/shared';
import { z } from 'zod';
import {
  archiveCardHandler,
  changeCardStatusHandler,
  completeCardHandler,
  createCardHandler,
  getCardByIdHandler,
  getCardByTrelloHandler,
  listCardActivityHandler,
  listCardsHandler,
  listGlobalActivityHandler,
  listRecurringCardsHandler,
  rescoreCardHandler,
  searchCardsHandler,
  updateCardHandler,
} from '../handlers/cards.js';
import {
  addCardLinkHandler,
  addChecklistItemHandler,
  createChecklistHandler,
  deleteCardLinkHandler,
  deleteChecklistHandler,
  deleteChecklistItemHandler,
  updateChecklistHandler,
  updateChecklistItemHandler,
} from '../handlers/checklists.js';
import { addCardShipmentHandler, removeCardShipmentHandler } from '../handlers/shipments.js';
import { createCardCommentHandler } from '../handlers/comments.js';
import { listEventsHandler } from '../handlers/events.js';
import {
  archiveNoteHandler,
  createNoteHandler,
  exportNotesHandler,
  getNoteHandler,
  listNotesHandler,
  searchNotesHandler,
  updateNoteHandler,
} from '../handlers/notes.js';
import {
  bulkCompleteCardsHandler,
  bulkUpdateCardsHandler,
  bulkUpdatePrioritiesHandler,
  smartQueryCardsHandler,
  workspaceSnapshotHandler,
} from '../handlers/priorities.js';
import {
  createSubscriptionHandler,
  deleteSubscriptionHandler,
  listSubscriptionsHandler,
  updateSubscriptionHandler,
} from '../handlers/subscriptions.js';
import { weeklyAnalyticsHandler } from '../handlers/analytics.js';
import { listTagsHandler } from '../handlers/tags.js';
import { listUsersHandler } from '../handlers/users.js';
import { logCaughtError } from '../lib/errorLog.js';
import { AppError } from '../lib/errors.js';
import { MCP_PAGE_BYTE_BUDGET } from '../lib/responseBudget.js';
import type { AuthContext } from '../types/express.js';

export interface CreateMcpServerOptions {
  headerAgentName?: string;
  householdTimezone?: string;
  publicOrigin?: string;
  maxResponseBytes?: number;
  /** Already-validated `X-Request-Id` from the HTTP request, when the caller has one. */
  requestId?: string;
}

const MAX_AGENT_NAME_LENGTH = 120;
export const DEFAULT_MCP_MAX_RESPONSE_BYTES = 18_000;
const MCP_DEFAULT_PAGE_LIMIT = 25;
const activeToolName = new AsyncLocalStorage<string>();

/**
 * Stamps `actorType: 'agent'` on every `/mcp` invocation (including OAuth 2.1 JWT
 * callers) so MCP writes obey agent attribution and loop suppression.
 */
export function toMcpAgentAuth(
  baseAuth: AuthContext,
  headerAgentName?: string,
  argAgentName?: string,
): AuthContext {
  const resolvedAgentName = (
    argAgentName?.trim() ||
    headerAgentName?.trim() ||
    baseAuth.agentName?.trim() ||
    'MCP Client'
  ).slice(0, MAX_AGENT_NAME_LENGTH);
  const resolvedPlatform = (baseAuth.platform?.trim() || 'MCP').slice(0, MAX_AGENT_NAME_LENGTH);

  return {
    ...baseAuth,
    actorType: 'agent',
    agentName: resolvedAgentName,
    platform: resolvedPlatform,
  };
}

export function okToolResult(
  data: unknown,
  maxResponseBytes: number = DEFAULT_MCP_MAX_RESPONSE_BYTES,
) {
  const text = JSON.stringify(data);
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  if (sizeBytes > maxResponseBytes) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: {
              code: 'RESPONSE_TOO_LARGE',
              message:
                'Tool response exceeds maximum safe size; use pagination (limit/cursor) or compact view.',
              details: { sizeBytes, maxBytes: maxResponseBytes },
            },
          }),
        },
      ],
    };
  }

  return {
    content: [{ type: 'text' as const, text }],
  };
}

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const UNEXPECTED_TOOL_ERROR_MESSAGE =
  'The server hit an unexpected error while running this tool. Retrying once is reasonable; if the same call fails again, stop retrying and report the server-side problem.';

function safeRequestId(requestId: string | undefined): string | undefined {
  if (requestId !== undefined && SAFE_REQUEST_ID_PATTERN.test(requestId)) {
    return requestId;
  }
  return undefined;
}

function logUnexpectedToolError(
  error: unknown,
  requestId: string | undefined,
  agentName: string | undefined,
): void {
  logCaughtError('Unhandled MCP tool error', error, {
    requestId,
    tool: activeToolName.getStore(),
    method: 'POST',
    route: '/mcp',
    agentName,
  });
}

function unexpectedToolErrorMessage(requestId: string | undefined): string {
  if (requestId === undefined) {
    return UNEXPECTED_TOOL_ERROR_MESSAGE;
  }
  return `${UNEXPECTED_TOOL_ERROR_MESSAGE} Include request id ${requestId}.`;
}

function errorToolResult(error: unknown, requestId?: string, agentName?: string) {
  if (error instanceof AppError) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: {
              code: error.code,
              message: error.message,
              ...(error.details !== undefined ? { details: error.details } : {}),
            },
          }),
        },
      ],
    };
  }

  logUnexpectedToolError(error, requestId, agentName);
  const id = safeRequestId(requestId);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          error: {
            code: 'INTERNAL_ERROR',
            message: unexpectedToolErrorMessage(id),
            ...(id !== undefined ? { details: { requestId: id } } : {}),
          },
        }),
      },
    ],
  };
}

async function runTool(
  fn: () => Promise<unknown>,
  maxResponseBytes: number | undefined,
  requestId: string | undefined,
  agentName: string | undefined,
) {
  try {
    return okToolResult(await fn(), maxResponseBytes);
  } catch (error) {
    return errorToolResult(error, requestId, agentName);
  }
}

export function createMcpServer(
  baseAuth: AuthContext,
  options: CreateMcpServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: APP_NAME,
    version: SHARED_VERSION,
  });

  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MCP_MAX_RESPONSE_BYTES;
  const requestId = options.requestId;
  const headerAgentName = options.headerAgentName;
  const invokeTool = (fn: () => Promise<unknown>) =>
    runTool(fn, maxResponseBytes, requestId, headerAgentName);
  const registerToolOnServer = server.registerTool.bind(server);
  const registerTool: McpServer['registerTool'] = (name, config, cb) => {
    // The SDK callback is generic. Keep the registered name on the async context
    // so the error log can name the tool without threading it through every handler.
    const tracked = ((...callArgs: unknown[]) =>
      activeToolName.run(name, () =>
        (cb as (...args: unknown[]) => ReturnType<typeof cb>)(...callArgs),
      )) as unknown as typeof cb;
    return registerToolOnServer(name, config, tracked);
  };
  const agentAuth = (argAgentName?: string) =>
    toMcpAgentAuth(baseAuth, options.headerAgentName, argAgentName);

  // 1. list_cards
  registerTool(
    'list_cards',
    {
      description:
        'List visible cards filtered by status, tag, assignee, aware user, or due window. Defaults to compact rows (`compact: true`) and paged responses (`returned`, `limit`, `hasMore`, `nextCursor`, `totalCount`); pass `cursor` for next page or call `get_card` for full card detail. Skip a card for focus when actionableFrom is in the future. `priorityScore` is the stored floor plus a time bonus; `priorityBaseScore` is the floor. `priorityEscalationReason` explains the bonus. `priorityEscalation: "locked"` keeps the score at the floor. To-Do order uses the effective score after pins.',
      inputSchema: {
        status: z.string().optional(),
        tag: z.string().optional(),
        assignedTo: EntityIdSchema.optional(),
        awareOf: EntityIdSchema.optional(),
        dueBefore: z.string().optional(),
        dueAfter: z.string().optional(),
        updatedSince: z.string().optional(),
        archived: z.enum(['true', 'false', 'all']).optional(),
        sort: z.enum(['priority', 'updated']).optional(),
        includeDeferred: z.enum(['true', 'false']).optional(),
        hasRecurrence: z.enum(['true', 'false']).optional(),
        view: z.enum(['compact', 'full']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().trim().min(1).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        listCardsHandler(agentAuth(), args, {
          defaultView: 'compact',
          defaultLimit: 25,
          maxPageBytes: 15_000,
        }),
      ),
  );

  registerTool(
    'list_recurring_cards',
    {
      description:
        'List visible non-archived recurring cards with projected occurrences, cadence, and effective lead days, plus currently deferred non-recurring cards. Also returns followUpCards: visible blocked cards with followUpAt set, including cards that are also recurring or snoozed. Pages rows across those three lists (`returned`, `hasMore`, `nextCursor`). Pass `cursor` for the next page. A row or card with `textTrimmed: true` shortened long text; call `get_card` for the full card. `priorityScore` is the stored floor plus a time bonus; `priorityBaseScore` is the floor. `priorityEscalationReason` explains the bonus. `priorityEscalation: "locked"` keeps the score at the floor.',
      inputSchema: {
        horizonDays: z.number().int().min(1).max(366).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        cursor: z.string().trim().min(1).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        listRecurringCardsHandler(agentAuth(), args, {
          householdTimezone: options.householdTimezone,
          defaultLimit: MCP_DEFAULT_PAGE_LIMIT,
          maxPageBytes: MCP_PAGE_BYTE_BUDGET,
        }),
      ),
  );

  // 2. get_card
  registerTool(
    'get_card',
    {
      description:
        'Fetch a single visible card with full fields (description, checklists, links) by `cardId` (or alias `id`). `priorityScore` is the stored floor plus a time bonus; `priorityBaseScore` is the floor. `priorityEscalationReason` explains the bonus. `priorityEscalation: "locked"` keeps the score at the floor.',
      inputSchema: {
        cardId: EntityIdSchema.optional(),
        id: EntityIdSchema.optional(),
      },
    },
    async ({ cardId, id }) =>
      invokeTool(async () => {
        if (cardId !== undefined && id !== undefined && cardId !== id) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            '"cardId" and "id" cannot have different values',
          );
        }
        const resolvedId = cardId ?? id;
        if (!resolvedId) {
          throw new AppError(400, 'VALIDATION_ERROR', 'Either "cardId" or "id" is required');
        }
        return getCardByIdHandler(agentAuth(), resolvedId);
      }),
  );

  // 3. get_card_by_trello
  registerTool(
    'get_card_by_trello',
    {
      description:
        'Resolve a legacy Trello card URL or shortLink among visible cards (accepts `url` or `trelloUrl`, `shortLink` or `trelloShortLink`).',
      inputSchema: {
        url: z.string().optional(),
        shortLink: z.string().optional(),
        trelloUrl: z.string().optional(),
        trelloShortLink: z.string().optional(),
      },
    },
    async (args) => invokeTool(() => getCardByTrelloHandler(agentAuth(), args)),
  );

  // 4. search_cards
  registerTool(
    'search_cards',
    {
      description:
        'Full-text token search across card titles, descriptions, and checklist items (accepts `q` or `query`). Returns matches newest-update first, paged to the response budget (`returned`, `hasMore`, `nextCursor`). Pass `nextCursor` as `cursor` for the next matches. A hit with `textTrimmed: true` shortened long text; call `get_card` for the full card. `priorityScore` is the stored floor plus a time bonus; `priorityBaseScore` is the floor. `priorityEscalationReason` explains the bonus. `priorityEscalation: "locked"` keeps the score at the floor.',
      inputSchema: {
        q: z.string().trim().min(1).optional(),
        query: z.string().trim().min(1).optional(),
        archived: z.enum(['true', 'false', 'all']).optional(),
        cursor: z.string().trim().min(1).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        searchCardsHandler(agentAuth(), args, {
          defaultLimit: 25,
          maxPageBytes: 15_000,
        }),
      ),
  );

  // 5. get_workspace_snapshot
  registerTool(
    'get_workspace_snapshot',
    {
      description:
        'Paged workspace snapshot of open visible cards with dues, checklist counts, and tags. Defaults to compact rows (`compact: true`) with `returned`, `limit`, `hasMore`, `nextCursor`, and `totalOpenCount`; pass `cursor` to page remaining open cards or call `get_card` for full card detail. Skip a card for focus when actionableFrom is in the future. `priorityScore` is the stored floor plus a time bonus; `priorityBaseScore` is the floor. `priorityEscalationReason` explains the bonus. `priorityEscalation: "locked"` keeps the score at the floor. To-Do order uses the effective score after pins. Deferred cards stay in defer order.',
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
          defaultLimit: 25,
          maxPageBytes: 15_000,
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

  // 8. create_card
  registerTool(
    'create_card',
    {
      description:
        'Create a new card. `assignedUserIds`/`awareUserIds` accept canonical user IDs, handles, or `@handles` (see `list_users`). `due` accepts plain `YYYY-MM-DD` (recommended for date-only dues) or ISO datetime; `waitingOn` accepts a string, `{ person, reason? }`, or `null`; `checkBackAt` and `actionableFrom` accept `YYYY-MM-DD` (resolves to 09:00 local time) or ISO datetime. Null `actionableFrom` means the card is actionable now. `priorityScore` sets the stored floor (0-100 or null). Reads add a time bonus on top and return that effective score as `priorityScore`, with the floor in `priorityBaseScore`. Optional `priorityBaseScore` sets the floor and wins when both are sent. Sending the returned `priorityScore` back, without `priorityBaseScore`, does not raise the floor when it matches the effective score. `priorityEscalation: "locked"` keeps the score at the floor; `"auto"` lets it climb. Consider setting the floor and `priorityReason` directly when creating as an agent, since agent writes do not trigger the human auto-score webhook. When importing a Trello item, first check `search_cards` and `get_card_by_trello`; duplicate `trelloShortLink` creates fail with `DUPLICATE_TRELLO_CARD` (`details.existingCardId` & `details.cardUrl`; HTTP 409 on REST).',
      inputSchema: {
        title: z.string().trim().min(1).max(300),
        description: z.string().max(20000).optional(),
        status: CardStatusSchema.optional(),
        tags: NormalizedTagsSchema.optional(),
        assignedUserIds: z.array(EntityIdSchema).describe('User IDs or @handles').optional(),
        awareUserIds: z.array(EntityIdSchema).describe('User IDs or @handles').optional(),
        priorityScore: z
          .number()
          .min(0)
          .max(100)
          .nullable()
          .optional()
          .describe('Stored floor, 0-100 or null. Reads add a time bonus on top.'),
        priorityBaseScore: z
          .number()
          .min(0)
          .max(100)
          .nullable()
          .optional()
          .describe('Sets the stored floor and wins over priorityScore.'),
        priorityEscalation: z
          .enum(['auto', 'locked'])
          .optional()
          .describe("'auto' climbs as the due date nears. 'locked' stays at the floor."),
        priorityReason: z.string().trim().min(1).max(500).nullable().optional(),
        due: cardDueSchema().nullable().optional(),
        dueFirm: z.boolean().optional(),
        dueHasTime: z.boolean().optional(),
        actionableFrom: actionableFromInputSchema().nullable().optional(),
        recurrence: RecurrenceSchema.nullable().optional(),
        pinned: z.boolean().optional(),
        deferUntil: isoDateTimeSchema().nullable().optional(),
        followUpAt: isoDateTimeSchema().nullable().optional(),
        waitingOn: WaitingOnInputSchema.optional(),
        checkBackAt: cardDueSchema()
          .describe(
            'YYYY-MM-DD (09:00 in the household timezone) or an ISO-8601 datetime with offset',
          )
          .nullable()
          .optional(),
        links: z
          .array(z.object({ url: z.string().url(), label: z.string().optional() }))
          .optional(),
        checklists: z.array(CreateChecklistInputSchema).optional(),
        trelloUrl: z.string().url().nullable().optional(),
        trelloShortLink: z.string().nullable().optional(),
        idempotencyKey: z.string().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await createCardHandler(agentAuth(agentName), body, {
          idempotencyKey,
          publicOrigin: options.publicOrigin,
          householdTimezone: options.householdTimezone,
        });
        return { ...res.body, replayed: res.replayed };
      }),
  );

  // 9. update_card
  registerTool(
    'update_card',
    {
      description:
        'Update card fields (including `links`, `linkedNoteIds`, `waitingOn` string/`{ person, reason? }`/`null`, `checkBackAt`, `actionableFrom`, and user ID/handle/`@handle` assignments) with optional `ifUpdatedAt` precondition. Unknown fields are strictly rejected (`-32602` on MCP / HTTP 400 `VALIDATION_ERROR` on REST). `priorityScore` sets the stored floor. Reads add a time bonus on top and return that effective score as `priorityScore`, with the floor in `priorityBaseScore`. Optional `priorityBaseScore` sets the floor and wins when both are sent. Sending the returned `priorityScore` back, without `priorityBaseScore`, does not raise the floor when it matches the effective score. `priorityEscalation: "locked"` keeps the score at the floor; `"auto"` lets it climb.',
      inputSchema: z
        .object({
          cardId: EntityIdSchema,
          title: z.string().trim().min(1).max(300).optional(),
          description: z.string().max(20000).optional(),
          status: CardStatusSchema.optional(),
          tags: NormalizedTagsSchema.optional(),
          assignedUserIds: z.array(EntityIdSchema).describe('User IDs or @handles').optional(),
          awareUserIds: z.array(EntityIdSchema).describe('User IDs or @handles').optional(),
          priorityScore: z
            .number()
            .min(0)
            .max(100)
            .nullable()
            .optional()
            .describe('Stored floor, 0-100 or null. Reads add a time bonus on top.'),
          priorityBaseScore: z
            .number()
            .min(0)
            .max(100)
            .nullable()
            .optional()
            .describe('Sets the stored floor and wins over priorityScore.'),
          priorityEscalation: z
            .enum(['auto', 'locked'])
            .optional()
            .describe("'auto' climbs as the due date nears. 'locked' stays at the floor."),
          priorityReason: z.string().trim().min(1).max(500).nullable().optional(),
          due: cardDueSchema().nullable().optional(),
          dueFirm: z.boolean().optional(),
          dueHasTime: z.boolean().optional(),
          actionableFrom: actionableFromInputSchema().nullable().optional(),
          recurrence: RecurrenceSchema.nullable().optional(),
          pinned: z.boolean().optional(),
          sortOrder: z.number().finite().nullable().optional(),
          deferUntil: isoDateTimeSchema().nullable().optional(),
          followUpAt: isoDateTimeSchema().nullable().optional(),
          waitingOn: WaitingOnInputSchema.optional(),
          checkBackAt: cardDueSchema()
            .describe(
              'YYYY-MM-DD (09:00 in the household timezone) or an ISO-8601 datetime with offset',
            )
            .nullable()
            .optional(),
          archived: z.boolean().optional(),
          links: z.array(UpdateLinkAttachmentInputSchema).optional(),
          trelloUrl: z.string().url().nullable().optional(),
          trelloShortLink: z.string().nullable().optional(),
          ifUpdatedAt: isoDateTimeSchema().optional(),
          note: NoteSchema.optional(),
          agentName: z.string().trim().min(1).max(120).optional(),
        })
        .strict(),
    },
    async ({ cardId, agentName, ...body }) =>
      invokeTool(() =>
        updateCardHandler(agentAuth(agentName), cardId, body, {
          householdTimezone: options.householdTimezone,
        }),
      ),
  );

  // 10. change_card_status
  registerTool(
    'change_card_status',
    {
      description: 'Change a card status between todo, doing, blocked, and done.',
      inputSchema: {
        cardId: EntityIdSchema,
        status: CardStatusSchema,
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, agentName, ...body }) =>
      invokeTool(() => changeCardStatusHandler(agentAuth(agentName), cardId, body)),
  );

  // 11. complete_card
  registerTool(
    'complete_card',
    {
      description:
        'Complete a card (moves non-recurring cards to done, resets recurring cards in-place).',
      inputSchema: {
        cardId: EntityIdSchema,
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, agentName, ...body }) =>
      invokeTool(() =>
        completeCardHandler(agentAuth(agentName), cardId, body, {
          householdTimezone: options.householdTimezone,
        }),
      ),
  );

  registerTool(
    'request_card_rescore',
    {
      description:
        'Clear the stored priority floor, priorityReason, the lock (priorityEscalation), and priorityEscalatedNotifiedAt, and log a rescore request. Human callers emit card.rescore_requested; agent callers do not.',
      inputSchema: {
        cardId: EntityIdSchema,
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, agentName, ...body }) =>
      invokeTool(() => rescoreCardHandler(agentAuth(agentName), cardId, body)),
  );

  // 12. archive_card
  registerTool(
    'archive_card',
    {
      description: 'Archive or unarchive a card.',
      inputSchema: {
        cardId: EntityIdSchema,
        archived: z.boolean().optional(),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, agentName, ...body }) =>
      invokeTool(() => archiveCardHandler(agentAuth(agentName), cardId, body)),
  );

  // 13. bulk_update_priorities
  registerTool(
    'bulk_update_priorities',
    {
      description:
        'Atomically update the stored priority floor and priorityReason across multiple visible cards. `priorityScore` is the floor. Reads add a time bonus on top. Optional `priorityBaseScore` sets the floor and wins when both are sent. Sending the effective `priorityScore` back does not raise the floor. Optional `priorityEscalation` is `auto` or `locked` (`locked` keeps the score at the floor).',
      inputSchema: {
        updates: z.array(BulkPriorityUpdateItemSchema).min(1).max(200),
        idempotencyKey: z.string().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await bulkUpdatePrioritiesHandler(agentAuth(agentName), body, {
          idempotencyKey,
        });
        return { ...res.body, replayed: res.replayed };
      }),
  );

  // 14. bulk_update_cards
  registerTool(
    'bulk_update_cards',
    {
      description:
        'Atomically update status, tags, due, archive, assignees, deferUntil, followUpAt, pinned, sortOrder, or rescore across visible cards. Recurring cards cannot be set to done; use bulk_complete_cards. A follow-up datetime can only be set on a blocked card.',
      inputSchema: {
        updates: z.array(BulkCardUpdateItemSchema).min(1).max(200),
        idempotencyKey: z.string().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await bulkUpdateCardsHandler(agentAuth(agentName), body, { idempotencyKey });
        return { ...res.body, replayed: res.replayed };
      }),
  );

  registerTool(
    'bulk_complete_cards',
    {
      description:
        'Atomically complete visible cards. Non-recurring cards are marked done. Recurring cards reset in place with the next due date, unchecked checklists, and auto-defer.',
      inputSchema: {
        cardIds: z.array(EntityIdSchema).min(1).max(200),
        idempotencyKey: z.string().optional(),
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

  // 15. add_comment
  registerTool(
    'add_comment',
    {
      description:
        "Post a comment on a card. @ handles resolve to household users and to the caller's own agent connections.",
      inputSchema: {
        cardId: EntityIdSchema,
        text: z.string().trim().min(1).max(10000),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, agentName, ...body }) =>
      invokeTool(() => createCardCommentHandler(agentAuth(agentName), cardId, body)),
  );

  // 16. manage_checklist
  registerTool(
    'manage_checklist',
    {
      description:
        'Create, update, or delete checklists and checklist items. An item is unanswered (both false), yes (`checked: true`, which clears no), or no (`declined: true`, which clears yes). `checked: false` clears yes and leaves no. `declined: false` clears no and leaves yes. Both true is rejected. Optional `due` is YYYY-MM-DD or null.',
      inputSchema: {
        action: z.enum([
          'create_checklist',
          'update_checklist',
          'delete_checklist',
          'add_item',
          'update_item',
          'delete_item',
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
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ action, cardId, checklistId, itemId, agentName, ...rest }) =>
      invokeTool(() => {
        const auth = agentAuth(agentName);
        switch (action) {
          case 'create_checklist':
            return createChecklistHandler(auth, cardId, rest);
          case 'update_checklist':
            return updateChecklistHandler(auth, cardId, checklistId, rest);
          case 'delete_checklist':
            return deleteChecklistHandler(auth, cardId, checklistId, rest);
          case 'add_item':
            return addChecklistItemHandler(auth, cardId, checklistId, rest);
          case 'update_item':
            return updateChecklistItemHandler(auth, cardId, checklistId, itemId, rest);
          case 'delete_item':
            return deleteChecklistItemHandler(auth, cardId, checklistId, itemId, rest);
        }
      }),
  );

  // 17. toggle_checklist_item
  registerTool(
    'toggle_checklist_item',
    {
      description:
        'Set a checklist item to yes (`checked`), no (`declined`), or unanswered, or update `text` or `due` (YYYY-MM-DD or null). Yes clears no. No clears yes. `checked: false` alone clears yes and leaves no. `declined: false` alone clears no and leaves yes. Both true is rejected.',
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
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, checklistId, itemId, agentName, ...body }) =>
      invokeTool(() =>
        updateChecklistItemHandler(agentAuth(agentName), cardId, checklistId, itemId, body),
      ),
  );

  // 18. manage_link
  registerTool(
    'manage_link',
    {
      description: 'Add or remove an HTTP/HTTPS link attachment on a card.',
      inputSchema: {
        action: z.enum(['add', 'delete']),
        cardId: EntityIdSchema,
        linkId: EntityIdSchema.optional(),
        url: z.string().url().optional(),
        label: z.string().trim().min(1).max(200).optional(),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ action, cardId, linkId, agentName, ...rest }) =>
      invokeTool(() => {
        const auth = agentAuth(agentName);
        if (action === 'add') {
          return addCardLinkHandler(auth, cardId, rest);
        }
        return deleteCardLinkHandler(auth, cardId, linkId, rest);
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

  registerTool(
    'list_notes',
    {
      description:
        'List visible household notes. Start with tag `index`. Defaults to compact rows (id, title, tags, updatedAt, archived, link counts, excerpt) and paged responses (`returned`, `limit`, `hasMore`, `nextCursor`, `totalCount`). Pass `cursor` for the next page or `get_note` for the full body. Keep the index note short and split long notes.',
      inputSchema: {
        tag: z.string().optional(),
        assignedTo: EntityIdSchema.optional(),
        awareOf: EntityIdSchema.optional(),
        archived: z.enum(['true', 'false', 'all']).optional(),
        updatedSince: z.string().optional(),
        view: z.enum(['compact', 'full']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().trim().min(1).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        listNotesHandler(agentAuth(), args, {
          defaultView: 'compact',
          defaultLimit: 25,
          maxPageBytes: 15_000,
        }),
      ),
  );

  registerTool(
    'get_note',
    {
      description:
        'Read one visible note, including its markdown body. A body at the 20,000 character cap can exceed the MCP response budget; keep the index short and split long notes. Accepts `noteId` or `id`.',
      inputSchema: {
        noteId: EntityIdSchema.optional(),
        id: EntityIdSchema.optional(),
      },
    },
    async (args) =>
      invokeTool(async () => {
        const noteId = args.noteId ?? args.id;
        if (noteId === undefined) {
          throw new AppError(400, 'VALIDATION_ERROR', 'noteId or id is required');
        }
        return getNoteHandler(agentAuth(), noteId);
      }),
  );

  registerTool(
    'search_notes',
    {
      description:
        'Token search across visible note titles and bodies. Accepts `q` or `query`. Returns compact hits newest-update first, paged with an excerpt (`returned`, `hasMore`, `nextCursor`). Pass `nextCursor` as `cursor` for the next matches. A hit with `textTrimmed: true` shortened long fields; call `get_note` for the full note. Tags are a `list_notes` filter, not search tokens.',
      inputSchema: {
        q: z.string().trim().min(1).optional(),
        query: z.string().trim().min(1).optional(),
        archived: z.enum(['true', 'false', 'all']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().trim().min(1).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        searchNotesHandler(agentAuth(), args, {
          defaultLimit: 25,
          maxPageBytes: 15_000,
        }),
      ),
  );

  registerTool(
    'create_note',
    {
      description:
        'Create a household note. `assignedUserIds` and `awareUserIds` accept user IDs, handles, or `@handles`. Link ids must already be visible. Pass `agentName` to stamp the actor. Returns `{ id, note }`. Note writes do not emit webhook events.',
      inputSchema: {
        title: z.string().trim().min(1).max(300),
        body: z.string().max(20_000).optional(),
        tags: NormalizedTagsSchema.optional(),
        linkedNoteIds: z.array(EntityIdSchema).max(50).optional(),
        linkedCardIds: z.array(EntityIdSchema).max(50).optional(),
        assignedUserIds: z.array(EntityIdSchema).optional(),
        awareUserIds: z.array(EntityIdSchema).optional(),
        idempotencyKey: z.string().optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await createNoteHandler(agentAuth(agentName), body, { idempotencyKey });
        return { ...res.body, replayed: res.replayed };
      }),
  );

  registerTool(
    'update_note',
    {
      description:
        'Update a household note, including link id lists, with optional `ifUpdatedAt`. Unknown fields are rejected. Note writes do not emit webhook events. Pass `agentName` to stamp the actor.',
      inputSchema: {
        noteId: EntityIdSchema,
        title: z.string().trim().min(1).max(300).optional(),
        body: z.string().max(20_000).optional(),
        tags: NormalizedTagsSchema.optional(),
        linkedNoteIds: z.array(EntityIdSchema).max(50).optional(),
        linkedCardIds: z.array(EntityIdSchema).max(50).optional(),
        assignedUserIds: z.array(EntityIdSchema).optional(),
        awareUserIds: z.array(EntityIdSchema).optional(),
        archived: z.boolean().optional(),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ noteId, agentName, ...body }) =>
      invokeTool(() => updateNoteHandler(agentAuth(agentName), noteId, body)),
  );

  registerTool(
    'archive_note',
    {
      description:
        'Archive or unarchive a note. `archived` defaults to true; pass false to unarchive. Does not strip links and does not emit a webhook event.',
      inputSchema: {
        noteId: EntityIdSchema,
        archived: z.boolean().optional(),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ noteId, agentName, ...body }) =>
      invokeTool(() => archiveNoteHandler(agentAuth(agentName), noteId, body)),
  );

  registerTool(
    'export_notes',
    {
      description:
        'Export the current visible notes, including bodies, in pages. There is no version history. A single 20,000 character body can exceed the MCP response budget; keep long notes split.',
      inputSchema: {
        archived: z.enum(['true', 'false', 'all']).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().trim().min(1).optional(),
      },
    },
    async (args) =>
      invokeTool(() =>
        exportNotesHandler(agentAuth(), args, {
          defaultLimit: 25,
          maxPageBytes: 15_000,
        }),
      ),
  );

  return server;
}

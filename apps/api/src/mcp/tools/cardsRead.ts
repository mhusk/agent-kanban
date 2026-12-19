import { EntityIdSchema } from '@agent-kanban/shared';
import { z } from 'zod';
import {
  getCardByIdHandler,
  getCardByTrelloHandler,
  listCardsHandler,
  listRecurringCardsHandler,
  searchCardsHandler,
} from '../../handlers/cards.js';
import { PRIORITY_SCORE_READ_NOTE, resolveCardIdAlias, type McpToolContext } from './shared.js';

export function registerCardReadTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth, options } = ctx;
  const MCP_DEFAULT_PAGE_LIMIT = ctx.defaultPageLimit;
  const MCP_PAGE_BYTE_BUDGET = ctx.pageByteBudget;

  // 1. list_cards
  registerTool(
    'list_cards',
    {
      description: `List visible cards filtered by status, tag, assignee, aware user, or due window. Defaults to compact rows (\`compact: true\`) and paged responses (\`returned\`, \`limit\`, \`hasMore\`, \`nextCursor\`, \`totalCount\`); pass \`cursor\` for next page or call \`get_card\` for full card detail. Skip a card for focus when actionableFrom is in the future. ${PRIORITY_SCORE_READ_NOTE} To-Do order uses the effective score after pins.`,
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
      description: `List visible non-archived recurring cards with projected occurrences, cadence, and effective lead days, plus currently deferred non-recurring cards. Also returns followUpCards: visible blocked cards with followUpAt set, including cards that are also recurring or snoozed. Pages rows across those three lists (\`returned\`, \`hasMore\`, \`nextCursor\`). Pass \`cursor\` for the next page. A row or card with \`textTrimmed: true\` shortened long text; call \`get_card\` for the full card. ${PRIORITY_SCORE_READ_NOTE}`,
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
      description: `Fetch a single visible card with full fields (description, checklists, links) by \`cardId\` (or alias \`id\`). ${PRIORITY_SCORE_READ_NOTE}`,
      inputSchema: {
        cardId: EntityIdSchema.optional(),
        id: EntityIdSchema.optional(),
      },
    },
    async ({ cardId, id }) =>
      invokeTool(async () => {
        return getCardByIdHandler(agentAuth(), resolveCardIdAlias({ cardId, id }));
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
      description: `Full-text token search across card titles, descriptions, and checklist items (accepts \`q\` or \`query\`). Returns matches newest-update first, paged to the response budget (\`returned\`, \`hasMore\`, \`nextCursor\`). Pass \`nextCursor\` as \`cursor\` for the next matches. A hit with \`textTrimmed: true\` shortened long text; call \`get_card\` for the full card. ${PRIORITY_SCORE_READ_NOTE}`,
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
}

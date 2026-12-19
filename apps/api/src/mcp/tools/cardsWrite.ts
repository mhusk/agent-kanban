import {
  CardStatusSchema,
  CreateChecklistInputSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NormalizedTagsSchema,
  NoteSchema,
  RecurrenceSchema,
  UpdateLinkAttachmentInputSchema,
  WaitingOnInputSchema,
  actionableFromInputSchema,
  cardDueSchema,
  isoDateTimeSchema,
} from '@agent-kanban/shared';
import { z } from 'zod';
import {
  archiveCardHandler,
  changeCardStatusHandler,
  completeCardHandler,
  createCardHandler,
  rescoreCardHandler,
  updateCardHandler,
} from '../../handlers/cards.js';
import { PRIORITY_SCORE_WRITE_NOTE, type McpToolContext } from './shared.js';

export function registerCardWriteTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth, options } = ctx;

  // 8. create_card
  registerTool(
    'create_card',
    {
      description: `Create a new card. \`assignedUserIds\`/\`awareUserIds\` accept canonical user IDs, handles, or \`@handles\` (see \`list_users\`). \`due\` accepts plain \`YYYY-MM-DD\` (recommended for date-only dues) or ISO datetime; \`waitingOn\` accepts a string, \`{ person, reason? }\`, or \`null\`; \`checkBackAt\` and \`actionableFrom\` accept \`YYYY-MM-DD\` (resolves to 09:00 local time) or ISO datetime. Null \`actionableFrom\` means the card is actionable now. \`priorityScore\` sets the stored floor (0-100 or null). ${PRIORITY_SCORE_WRITE_NOTE} Consider setting the floor and \`priorityReason\` directly when creating as an agent, since agent writes do not trigger the human auto-score webhook. When importing a Trello item, first check \`search_cards\` and \`get_card_by_trello\`; duplicate \`trelloShortLink\` creates fail with \`DUPLICATE_TRELLO_CARD\` (\`details.existingCardId\` & \`details.cardUrl\`; HTTP 409 on REST).`,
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
      description: `Update card fields (including \`links\`, \`linkedNoteIds\`, \`waitingOn\` string/\`{ person, reason? }\`/\`null\`, \`checkBackAt\`, \`actionableFrom\`, and user ID/handle/\`@handle\` assignments) with optional \`ifUpdatedAt\` precondition. Unknown fields are strictly rejected (\`-32602\` on MCP / HTTP 400 \`VALIDATION_ERROR\` on REST). \`priorityScore\` sets the stored floor. ${PRIORITY_SCORE_WRITE_NOTE}`,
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
}

import {
  CardStatusSchema,
  CreateChecklistInputSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NormalizedTagsSchema,
  NoteSchema,
  RecurrenceSchema,
  UpdateLinkAttachmentInputSchema,
  dueInDaysInputSchema,
  dueInputSchema,
  isoDateTimeSchema,
  nextActionAtInputSchema,
  nextActionInDaysInputSchema,
  nextActionReasonInputSchema,
  waitingOnInputSchema,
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
import {
  PRIORITY_SCORE_WRITE_NOTE,
  idempotencyKeyInputSchema,
  type McpToolContext,
} from './shared.js';

export function registerCardWriteTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth, options } = ctx;

  // 8. create_card
  registerTool(
    'create_card',
    {
      description: `Create a new card. Cards use two dates: \`due\`/\`dueInDays\` (real deadline) and \`nextActionAt\`/\`nextActionInDays\` with \`nextActionReason\` (\`waiting_on_person\` | \`deferred\` | \`not_yet_actionable\` | \`follow_up\`) as the single resurface date. Relative day fields (\`dueInDays\`, \`nextActionInDays\`) resolve server-side in the household timezone (\`nextActionInDays\` at 09:00 local). \`waitingOn\` accepts \`{ person, reason?, since? }\`, a string, or \`null\`; setting \`waitingOn\` without a resurface date succeeds with a non-blocking \`warnings\` entry. Reads include a derived \`attention\` summary (\`{ state, resurfaces, overdue, dueSoon }\`). \`assignedUserIds\`/\`awareUserIds\` accept canonical user IDs, handles, or \`@handles\` (see \`list_users\`). \`priorityScore\` sets the stored floor (0-100 or null). ${PRIORITY_SCORE_WRITE_NOTE} Consider setting the floor and \`priorityReason\` directly when creating as an agent, since agent writes do not trigger the human auto-score webhook. Pass optional \`idempotencyKey\` for safe retries (\`replayed: true\` on replay). When importing a Trello item, first check \`search_cards\` and \`get_card_by_trello\`; duplicate \`trelloShortLink\` creates fail with \`DUPLICATE_TRELLO_CARD\` (\`details.existingCardId\` & \`details.cardUrl\`; HTTP 409 on REST).`,
      inputSchema: z
        .object({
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
          due: dueInputSchema().nullable().optional(),
          dueInDays: dueInDaysInputSchema().optional(),
          dueFirm: z
            .boolean()
            .optional()
            .describe(
              'True if missing the due date has real consequences (ramps priority faster).',
            ),
          dueHasTime: z
            .boolean()
            .optional()
            .describe(
              'True only when due includes an explicit clock time that should be enforced. Date-only YYYY-MM-DD dues always force dueHasTime=false.',
            ),
          nextActionAt: nextActionAtInputSchema().nullable().optional(),
          nextActionInDays: nextActionInDaysInputSchema().optional(),
          nextActionReason: nextActionReasonInputSchema().nullable().optional(),
          recurrence: RecurrenceSchema.nullable()
            .optional()
            .describe(
              'Optional repeat rule (cron or interval_after_completion). Completing a recurring card resets it and schedules the next deferred resurface.',
            ),
          pinned: z.boolean().optional(),
          waitingOn: waitingOnInputSchema().optional(),
          links: z
            .array(z.object({ url: z.string().url(), label: z.string().optional() }))
            .optional(),
          checklists: z.array(CreateChecklistInputSchema).optional(),
          trelloUrl: z.string().url().nullable().optional(),
          trelloShortLink: z.string().nullable().optional(),
          idempotencyKey: idempotencyKeyInputSchema().optional(),
          note: NoteSchema.optional(),
          agentName: z.string().trim().min(1).max(120).optional(),
        })
        .strict(),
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
      description: `Update card fields (including \`due\`/\`dueInDays\`, \`nextActionAt\`/\`nextActionInDays\` with \`nextActionReason\`, structured \`waitingOn\`, \`links\`, and user ID/handle/\`@handle\` assignments) with optional \`ifUpdatedAt\` precondition. Setting a new \`nextActionAt\`/\`nextActionInDays\` replaces any previous resurface date so stale dates are never left behind. Status changes auto-clear superseded resurface dates (e.g. leaving \`blocked\` clears \`follow_up\`; moving to \`done\` or archiving clears \`nextActionAt\` and \`waitingOn\`). Setting \`waitingOn\` without a resurface date succeeds with a non-blocking \`warnings\` entry. Unknown fields are strictly rejected (\`-32602\` on MCP / HTTP 400 \`VALIDATION_ERROR\` on REST). \`priorityScore\` sets the stored floor. ${PRIORITY_SCORE_WRITE_NOTE}`,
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
          due: dueInputSchema().nullable().optional(),
          dueInDays: dueInDaysInputSchema().optional(),
          dueFirm: z
            .boolean()
            .optional()
            .describe(
              'True if missing the due date has real consequences (ramps priority faster).',
            ),
          dueHasTime: z
            .boolean()
            .optional()
            .describe(
              'True only when due includes an explicit clock time that should be enforced. Date-only YYYY-MM-DD dues always force dueHasTime=false.',
            ),
          nextActionAt: nextActionAtInputSchema().nullable().optional(),
          nextActionInDays: nextActionInDaysInputSchema().optional(),
          nextActionReason: nextActionReasonInputSchema().nullable().optional(),
          recurrence: RecurrenceSchema.nullable()
            .optional()
            .describe(
              'Optional repeat rule (cron or interval_after_completion). Completing a recurring card resets it and schedules the next deferred resurface.',
            ),
          pinned: z.boolean().optional(),
          sortOrder: z.number().finite().nullable().optional(),
          waitingOn: waitingOnInputSchema().optional(),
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
      description:
        'Change a card status between todo, doing, blocked, and done. Automatically clears superseded resurface dates (e.g. leaving blocked clears follow_up; moving to done clears nextActionAt and waitingOn).',
      inputSchema: {
        cardId: EntityIdSchema,
        status: CardStatusSchema,
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, agentName, ...body }) =>
      invokeTool(() =>
        changeCardStatusHandler(agentAuth(agentName), cardId, body, {
          householdTimezone: options.householdTimezone,
        }),
      ),
  );

  // 11. complete_card
  registerTool(
    'complete_card',
    {
      description:
        'Complete a card (moves non-recurring cards to done and clears nextActionAt/waitingOn; resets recurring cards in-place and sets nextActionAt with reason "deferred"). Pass optional `idempotencyKey` for safe retries, especially on recurring cards (`replayed: true` on replay).',
      inputSchema: {
        cardId: EntityIdSchema,
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        idempotencyKey: idempotencyKeyInputSchema().optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, idempotencyKey, agentName, ...body }) =>
      invokeTool(async () => {
        const res = await completeCardHandler(agentAuth(agentName), cardId, body, {
          idempotencyKey,
          householdTimezone: options.householdTimezone,
        });
        return { ...res.body, replayed: res.replayed };
      }),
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
      invokeTool(() =>
        rescoreCardHandler(agentAuth(agentName), cardId, body, {
          householdTimezone: options.householdTimezone,
        }),
      ),
  );

  // 12. archive_card
  registerTool(
    'archive_card',
    {
      description:
        'Archive or unarchive a card. Archiving clears pinned, sortOrder, nextActionAt/nextActionReason, and waitingOn.',
      inputSchema: {
        cardId: EntityIdSchema,
        archived: z.boolean().optional(),
        ifUpdatedAt: IsoDateTimeSchema.optional(),
        note: NoteSchema.optional(),
        agentName: z.string().trim().min(1).max(120).optional(),
      },
    },
    async ({ cardId, agentName, ...body }) =>
      invokeTool(() =>
        archiveCardHandler(agentAuth(agentName), cardId, body, {
          householdTimezone: options.householdTimezone,
        }),
      ),
  );
}

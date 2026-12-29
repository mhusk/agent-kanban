import { EntityIdSchema, IsoDateTimeSchema, NormalizedTagsSchema } from '@agent-kanban/shared';
import { z } from 'zod';
import {
  archiveNoteHandler,
  createNoteHandler,
  exportNotesHandler,
  getNoteHandler,
  listNotesHandler,
  searchNotesHandler,
  updateNoteHandler,
} from '../../handlers/notes.js';
import { AppError } from '../../lib/errors.js';
import { idempotencyKeyInputSchema, type McpToolContext } from './shared.js';

export function registerNoteTools(ctx: McpToolContext): void {
  const { registerTool, invokeTool, agentAuth } = ctx;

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
        idempotencyKey: idempotencyKeyInputSchema().optional(),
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
}

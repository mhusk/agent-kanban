import { z } from 'zod';
import { EventActorSchema } from './agent.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  MAX_ENTITY_LINKS,
  NormalizedTagsSchema,
  TagSchema,
} from './common.js';

export const MAX_NOTE_BODY_LENGTH = 20_000;

const LinkIdListSchema = z.array(EntityIdSchema).max(MAX_ENTITY_LINKS);

export const HouseholdNoteSchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(300),
  body: z.string().max(MAX_NOTE_BODY_LENGTH).default(''),
  tags: z.array(TagSchema).default([]),
  linkedNoteIds: LinkIdListSchema.default([]),
  linkedCardIds: LinkIdListSchema.default([]),
  assignedUserIds: z.array(EntityIdSchema).default([]),
  awareUserIds: z.array(EntityIdSchema).default([]),
  visibleToUserIds: z.array(EntityIdSchema).min(1),
  archived: z.boolean().default(false),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
  createdBy: EventActorSchema,
  updatedBy: EventActorSchema,
  searchTokens: z.array(z.string()).default([]),
});
export type HouseholdNote = z.infer<typeof HouseholdNoteSchema>;

export const PublicHouseholdNoteSchema = HouseholdNoteSchema.omit({ searchTokens: true });
export type PublicHouseholdNote = z.infer<typeof PublicHouseholdNoteSchema>;

export const CompactHouseholdNoteSchema = z.object({
  id: EntityIdSchema,
  title: z.string().trim().min(1).max(300),
  tags: z.array(TagSchema),
  updatedAt: IsoDateTimeSchema,
  archived: z.boolean(),
  linkedNoteCount: z.number().int().min(0),
  linkedCardCount: z.number().int().min(0),
  excerpt: z.string().max(200),
});
export type CompactHouseholdNote = z.infer<typeof CompactHouseholdNoteSchema>;

export const CreateHouseholdNoteInputSchema = z.object({
  title: z.string().trim().min(1).max(300),
  body: z.string().max(MAX_NOTE_BODY_LENGTH).optional().default(''),
  tags: NormalizedTagsSchema.optional().default([]),
  linkedNoteIds: LinkIdListSchema.optional().default([]),
  linkedCardIds: LinkIdListSchema.optional().default([]),
  assignedUserIds: z.array(EntityIdSchema).optional(),
  awareUserIds: z.array(EntityIdSchema).optional().default([]),
});
export type CreateHouseholdNoteInput = z.infer<typeof CreateHouseholdNoteInputSchema>;

export const UpdateHouseholdNoteInputSchema = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    body: z.string().max(MAX_NOTE_BODY_LENGTH).optional(),
    tags: NormalizedTagsSchema.optional(),
    linkedNoteIds: LinkIdListSchema.optional(),
    linkedCardIds: LinkIdListSchema.optional(),
    assignedUserIds: z.array(EntityIdSchema).optional(),
    awareUserIds: z.array(EntityIdSchema).optional(),
    archived: z.boolean().optional(),
    ifUpdatedAt: IsoDateTimeSchema.optional(),
  })
  .strict();
export type UpdateHouseholdNoteInput = z.infer<typeof UpdateHouseholdNoteInputSchema>;

export const ArchiveHouseholdNoteInputSchema = z.object({
  archived: z.boolean().optional().default(true),
  ifUpdatedAt: IsoDateTimeSchema.optional(),
});
export type ArchiveHouseholdNoteInput = z.infer<typeof ArchiveHouseholdNoteInputSchema>;

export const ListHouseholdNotesQuerySchema = z.object({
  tag: z.string().trim().min(1).optional(),
  assignedTo: EntityIdSchema.optional(),
  awareOf: EntityIdSchema.optional(),
  archived: z.enum(['true', 'false', 'all']).optional().default('false'),
  updatedSince: z.string().trim().min(1).optional(),
  view: z.enum(['compact', 'full']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().trim().min(1).optional(),
});
export type ListHouseholdNotesQuery = z.infer<typeof ListHouseholdNotesQuerySchema>;

export const SearchHouseholdNotesQuerySchema = z
  .object({
    q: z.string().trim().min(1).max(500).optional(),
    query: z.string().trim().min(1).max(500).optional(),
    archived: z.enum(['true', 'false', 'all']).optional().default('false'),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    cursor: z.string().trim().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.q === undefined && val.query === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Either "q" or "query" search parameter is required',
        path: ['q'],
      });
    }
    if (val.q !== undefined && val.query !== undefined && val.q !== val.query) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"q" and "query" cannot have different values',
        path: ['query'],
      });
    }
  })
  .transform((val) => ({
    q: (val.q ?? val.query)!,
    archived: val.archived,
    limit: val.limit,
    cursor: val.cursor,
  }));
export type SearchHouseholdNotesQuery = z.infer<typeof SearchHouseholdNotesQuerySchema>;

export const ExportHouseholdNotesQuerySchema = z.object({
  archived: z.enum(['true', 'false', 'all']).optional().default('false'),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().trim().min(1).optional(),
});
export type ExportHouseholdNotesQuery = z.infer<typeof ExportHouseholdNotesQuerySchema>;

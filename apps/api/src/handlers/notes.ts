import crypto from 'node:crypto';
import {
  ArchiveHouseholdNoteInputSchema,
  CreateHouseholdNoteInputSchema,
  EntityIdSchema,
  HouseholdNoteSchema,
  SearchHouseholdNotesQuerySchema,
  UpdateHouseholdNoteInputSchema,
  ExportHouseholdNotesQuerySchema,
  ListHouseholdNotesQuerySchema,
  buildNoteSearchExcerpt,
  buildNoteSearchTokens,
  matchesSearchQuery,
  normalizeTag,
  tokenizeQuery,
  type CompactHouseholdNote,
  type HouseholdNote,
  type PublicHouseholdNote,
} from '@agent-kanban/shared';
import { scanByUpdatedAt } from '../lib/boundedScan.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import { runIdempotentTransaction } from '../services/idempotency.js';
import {
  parseStoredHouseholdNote,
  prepareNoteLinkWrites,
  toEventActor,
  visibleEntityIds,
} from '../services/noteLinks.js';
import type { AuthContext } from '../types/express.js';
import {
  decodeScanCursor,
  dedupeStrings,
  jsonUtf8Bytes,
  nextMonotonicIso,
  pageBoundedScan,
  parseDateFilterMs,
  responseEnvelopeOverhead,
  WORST_CASE_PAGE_CURSOR,
  type HandlerDeps,
} from './cards.js';
import { resolveUserIdentifiers } from './users.js';

export interface ListNotesHandlerDeps extends HandlerDeps {
  defaultView?: 'compact' | 'full';
  defaultLimit?: number;
  maxPageBytes?: number;
  maxDocsScanned?: number;
}

const NOTE_MUTABLE_FIELDS = [
  'title',
  'body',
  'tags',
  'linkedNoteIds',
  'linkedCardIds',
  'assignedUserIds',
  'awareUserIds',
  'archived',
] as const;

function assertNoteVisible(note: HouseholdNote | null, ownerUserId: string): HouseholdNote {
  if (!note || !note.visibleToUserIds.includes(ownerUserId)) {
    throw new AppError(404, 'NOTE_NOT_FOUND', 'Note not found');
  }
  return note;
}

function compareNotesDesc(a: HouseholdNote, b: HouseholdNote): number {
  const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  return a.id.localeCompare(b.id);
}

export function toPublicNote(
  note: HouseholdNote,
  visibleNoteIds: ReadonlySet<string>,
  visibleCardIds: ReadonlySet<string>,
): PublicHouseholdNote {
  const { searchTokens: _searchTokens, ...publicNote } = note;
  return {
    ...publicNote,
    linkedNoteIds: note.linkedNoteIds.filter((id) => visibleNoteIds.has(id)),
    linkedCardIds: note.linkedCardIds.filter((id) => visibleCardIds.has(id)),
  };
}

type NoteSearchHit = CompactHouseholdNote & { textTrimmed?: true };

const NOTE_SEARCH_PAGE_OVERHEAD_BYTES = responseEnvelopeOverhead(
  {
    notes: [],
    compact: true,
    returned: 200,
    limit: 200,
    nextCursor: WORST_CASE_PAGE_CURSOR,
    hasMore: true,
    totalCount: 200,
  },
  'notes',
);

function maxSearchHitBytes(maxPageBytes: number, overheadBytes: number): number {
  return Math.max(1, maxPageBytes - overheadBytes - 2);
}

function fitNoteSearchHit(note: CompactHouseholdNote, maxItemBytes: number): NoteSearchHit {
  if (jsonUtf8Bytes(note) <= maxItemBytes) {
    return note;
  }

  let tags = [...note.tags];
  let title = note.title;
  let excerpt = note.excerpt;
  const build = (): NoteSearchHit => ({
    ...note,
    tags,
    title,
    excerpt,
    textTrimmed: true,
  });
  let hit = build();
  while (jsonUtf8Bytes(hit) > maxItemBytes && tags.length > 0) {
    tags = tags.slice(0, Math.floor(tags.length / 2));
    hit = build();
  }
  while (jsonUtf8Bytes(hit) > maxItemBytes && (title.length > 1 || excerpt.length > 0)) {
    if (excerpt.length > 0) {
      excerpt = excerpt.slice(0, Math.floor(excerpt.length / 2));
    } else {
      title = title.slice(0, Math.max(1, Math.floor(title.length / 2)));
    }
    hit = build();
  }
  return hit;
}

export function toCompactNote(
  note: HouseholdNote,
  visibleNoteIds: ReadonlySet<string>,
  visibleCardIds: ReadonlySet<string>,
  query = '',
): CompactHouseholdNote {
  return {
    id: note.id,
    title: note.title,
    tags: note.tags,
    updatedAt: note.updatedAt,
    archived: note.archived,
    linkedNoteCount: note.linkedNoteIds.filter((id) => visibleNoteIds.has(id)).length,
    linkedCardCount: note.linkedCardIds.filter((id) => visibleCardIds.has(id)).length,
    excerpt: buildNoteSearchExcerpt(note.body, query),
  };
}

async function visibilitySets(
  db: NonNullable<HandlerDeps['db']>,
  ownerUserId: string,
  notes: readonly HouseholdNote[],
): Promise<{ notes: Set<string>; cards: Set<string> }> {
  const [noteIds, cardIds] = await Promise.all([
    visibleEntityIds(
      db,
      ownerUserId,
      'notes',
      notes.flatMap((note) => note.linkedNoteIds),
    ),
    visibleEntityIds(
      db,
      ownerUserId,
      'cards',
      notes.flatMap((note) => note.linkedCardIds),
    ),
  ]);
  return { notes: noteIds, cards: cardIds };
}

async function presentNote(
  db: NonNullable<HandlerDeps['db']>,
  ownerUserId: string,
  note: HouseholdNote,
): Promise<PublicHouseholdNote> {
  const visible = await visibilitySets(db, ownerUserId, [note]);
  return toPublicNote(note, visible.notes, visible.cards);
}

export async function createNoteHandler(
  auth: AuthContext,
  rawInput: unknown,
  options: HandlerDeps & { idempotencyKey?: string } = {},
): Promise<{ status: number; body: { id: string; note: PublicHouseholdNote }; replayed: boolean }> {
  const input = parseWithSchema(
    CreateHouseholdNoteInputSchema,
    rawInput,
    'Invalid note creation payload',
  );
  const db = options.db ?? getDb();
  const now = (options.now ?? (() => new Date()))();
  const resolvedAssignedUserIds =
    input.assignedUserIds !== undefined
      ? await resolveUserIdentifiers(input.assignedUserIds, db)
      : [auth.userId];
  const resolvedAwareUserIds = await resolveUserIdentifiers(input.awareUserIds, db);

  return runIdempotentTransaction(db, {
    scope: 'notes.create',
    ownerUserId: auth.ownerUserId,
    idempotencyKey: options.idempotencyKey,
    now,
    execute: async (tx) => {
      const nowIso = now.toISOString();
      const noteId = `note-${crypto.randomUUID()}`;
      const assignedUserIds = dedupeStrings(resolvedAssignedUserIds);
      const awareUserIds = dedupeStrings(resolvedAwareUserIds);
      const visibleToUserIds = dedupeStrings([...assignedUserIds, ...awareUserIds]);
      if (visibleToUserIds.length === 0) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'At least one assigned or aware user is required for note visibility',
        );
      }

      const linkPlan = await prepareNoteLinkWrites({
        tx,
        db,
        auth,
        noteId,
        existingNoteIds: [],
        existingCardIds: [],
        requestedNoteIds: input.linkedNoteIds,
        requestedCardIds: input.linkedCardIds,
        now,
      });
      const actor = toEventActor(auth);
      const note = HouseholdNoteSchema.parse({
        id: noteId,
        title: input.title,
        body: input.body,
        tags: input.tags,
        linkedNoteIds: linkPlan.nextNoteIds,
        linkedCardIds: linkPlan.nextCardIds,
        assignedUserIds,
        awareUserIds,
        visibleToUserIds,
        archived: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        createdBy: actor,
        updatedBy: actor,
        searchTokens: buildNoteSearchTokens({ title: input.title, body: input.body }),
      });

      tx.set(db.collection('notes').doc(note.id), note);
      linkPlan.write(tx);

      return {
        status: 201,
        body: {
          id: note.id,
          note: toPublicNote(note, new Set(note.linkedNoteIds), new Set(note.linkedCardIds)),
        },
      };
    },
  });
}

export async function getNoteHandler(
  auth: AuthContext,
  rawNoteId: unknown,
  deps: HandlerDeps = {},
): Promise<{ note: PublicHouseholdNote }> {
  const noteId = parseWithSchema(EntityIdSchema, rawNoteId, 'Invalid note ID');
  const db = deps.db ?? getDb();
  const snap = await db.collection('notes').doc(noteId).get();
  const note = assertNoteVisible(
    snap.exists ? parseStoredHouseholdNote(snap.id, snap.data() ?? {}) : null,
    auth.ownerUserId,
  );
  return { note: await presentNote(db, auth.ownerUserId, note) };
}

export async function listNotesHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ListNotesHandlerDeps = {},
): Promise<{
  notes: Array<PublicHouseholdNote | CompactHouseholdNote>;
  compact: boolean;
  returned: number;
  limit: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}> {
  const query = parseWithSchema(
    ListHouseholdNotesQuerySchema,
    rawQuery ?? {},
    'Invalid note list filters',
  );
  const db = deps.db ?? getDb();
  const tagFilter = query.tag !== undefined ? normalizeTag(query.tag) : undefined;
  const assignedToFilter =
    query.assignedTo !== undefined
      ? (await resolveUserIdentifiers([query.assignedTo], db))[0]
      : undefined;
  const awareOfFilter =
    query.awareOf !== undefined
      ? (await resolveUserIdentifiers([query.awareOf], db))[0]
      : undefined;
  const updatedSinceMs =
    query.updatedSince !== undefined ? parseDateFilterMs(query.updatedSince, 'start') : undefined;

  const decodedCursor = query.cursor !== undefined ? decodeScanCursor(query.cursor) : undefined;
  const scan = await scanByUpdatedAt(db.collection('notes'), {
    ownerUserId: auth.ownerUserId,
    archived: query.archived,
    maxDocs: deps.maxDocsScanned,
    resumeId: decodedCursor?.resumeId,
  });
  const notes = scan.docs
    .map((doc) => parseStoredHouseholdNote(doc.id, doc.data()))
    .filter((note) => note.visibleToUserIds.includes(auth.ownerUserId))
    .filter((note) => {
      if (tagFilter !== undefined && !note.tags.some((tag) => normalizeTag(tag) === tagFilter)) {
        return false;
      }
      if (assignedToFilter !== undefined && !note.assignedUserIds.includes(assignedToFilter)) {
        return false;
      }
      if (awareOfFilter !== undefined && !note.awareUserIds.includes(awareOfFilter)) {
        return false;
      }
      if (updatedSinceMs !== undefined && Date.parse(note.updatedAt) < updatedSinceMs) {
        return false;
      }
      return true;
    });
  notes.sort(compareNotesDesc);

  const view = query.view ?? deps.defaultView ?? 'full';
  const compact = view === 'compact';
  const visible = await visibilitySets(db, auth.ownerUserId, notes);
  const projected: Array<PublicHouseholdNote | CompactHouseholdNote> = compact
    ? notes.map((note) => toCompactNote(note, visible.notes, visible.cards))
    : notes.map((note) => toPublicNote(note, visible.notes, visible.cards));
  const effectiveLimit = query.limit ?? deps.defaultLimit;
  const shouldPaginate =
    effectiveLimit !== undefined || query.cursor !== undefined || deps.maxPageBytes !== undefined;

  if (scan.exhausted && !shouldPaginate) {
    return {
      notes: projected,
      compact,
      returned: projected.length,
      limit: null,
      nextCursor: null,
      hasMore: false,
      totalCount: projected.length,
    };
  }

  const page = pageBoundedScan(projected, {
    limit: effectiveLimit,
    cursor: query.cursor,
    maxBytes: deps.maxPageBytes,
    baseOverheadBytes: 240,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });
  return {
    notes: page.items,
    compact,
    returned: page.items.length,
    limit: effectiveLimit ?? null,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    totalCount: page.totalCount,
  };
}

export async function searchNotesHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ListNotesHandlerDeps = {},
): Promise<{
  notes: NoteSearchHit[];
  compact: true;
  returned: number;
  limit: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}> {
  const query = parseWithSchema(
    SearchHouseholdNotesQuerySchema,
    rawQuery ?? {},
    'Invalid search query',
  );
  const db = deps.db ?? getDb();
  if (tokenizeQuery(query.q).length === 0) {
    return {
      notes: [],
      compact: true,
      returned: 0,
      limit: query.limit ?? deps.defaultLimit ?? 25,
      nextCursor: null,
      hasMore: false,
      totalCount: 0,
    };
  }

  const decodedCursor = query.cursor !== undefined ? decodeScanCursor(query.cursor) : undefined;
  const scan = await scanByUpdatedAt(db.collection('notes'), {
    ownerUserId: auth.ownerUserId,
    archived: query.archived,
    maxDocs: deps.maxDocsScanned,
    resumeId: decodedCursor?.resumeId,
  });
  const notes = scan.docs
    .map((doc) => parseStoredHouseholdNote(doc.id, doc.data()))
    .filter((note) => note.visibleToUserIds.includes(auth.ownerUserId))
    .filter((note) => matchesSearchQuery(note.searchTokens, query.q));
  notes.sort(compareNotesDesc);

  const visible = await visibilitySets(db, auth.ownerUserId, notes);
  const projected = notes.map((note) => toCompactNote(note, visible.notes, visible.cards, query.q));
  const effectiveLimit = query.limit ?? deps.defaultLimit ?? 25;
  const maxPageBytes = deps.maxPageBytes ?? 15_000;
  const maxItemBytes = maxSearchHitBytes(maxPageBytes, NOTE_SEARCH_PAGE_OVERHEAD_BYTES);
  const hits = projected.map((note) => fitNoteSearchHit(note, maxItemBytes));
  const page = pageBoundedScan(hits, {
    limit: effectiveLimit,
    cursor: query.cursor,
    maxBytes: maxPageBytes,
    baseOverheadBytes: NOTE_SEARCH_PAGE_OVERHEAD_BYTES,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });
  return {
    notes: page.items,
    compact: true,
    returned: page.items.length,
    limit: effectiveLimit,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    totalCount: page.totalCount,
  };
}

export async function exportNotesHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ListNotesHandlerDeps = {},
): Promise<{
  exportedAt: string;
  notes: PublicHouseholdNote[];
  returned: number;
  limit: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}> {
  const query = parseWithSchema(
    ExportHouseholdNotesQuerySchema,
    rawQuery ?? {},
    'Invalid note export filters',
  );
  const db = deps.db ?? getDb();
  const now = (deps.now ?? (() => new Date()))();
  const decodedCursor = query.cursor !== undefined ? decodeScanCursor(query.cursor) : undefined;
  const scan = await scanByUpdatedAt(db.collection('notes'), {
    ownerUserId: auth.ownerUserId,
    archived: query.archived,
    maxDocs: deps.maxDocsScanned,
    resumeId: decodedCursor?.resumeId,
  });
  const notes = scan.docs
    .map((doc) => parseStoredHouseholdNote(doc.id, doc.data()))
    .filter((note) => note.visibleToUserIds.includes(auth.ownerUserId));
  notes.sort(compareNotesDesc);
  const visible = await visibilitySets(db, auth.ownerUserId, notes);
  const projected = notes.map((note) => toPublicNote(note, visible.notes, visible.cards));
  const effectiveLimit = query.limit ?? deps.defaultLimit ?? 25;
  const page = pageBoundedScan(projected, {
    limit: effectiveLimit,
    cursor: query.cursor,
    maxBytes: deps.maxPageBytes ?? 15_000,
    baseOverheadBytes: 280,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });
  return {
    exportedAt: now.toISOString(),
    notes: page.items,
    returned: page.items.length,
    limit: effectiveLimit,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    totalCount: page.totalCount,
  };
}

async function mutateNote(
  auth: AuthContext,
  noteId: string,
  rawInput: unknown,
  deps: HandlerDeps,
  mode: 'update' | 'archive',
): Promise<{ note: PublicHouseholdNote }> {
  const parsedUpdate =
    mode === 'update'
      ? parseWithSchema(UpdateHouseholdNoteInputSchema, rawInput, 'Invalid note update payload')
      : null;
  const parsedArchive =
    mode === 'archive'
      ? parseWithSchema(
          ArchiveHouseholdNoteInputSchema,
          rawInput ?? {},
          'Invalid note archive payload',
        )
      : null;
  if (
    parsedUpdate !== null &&
    !NOTE_MUTABLE_FIELDS.some((field) => parsedUpdate[field] !== undefined)
  ) {
    throw new AppError(400, 'VALIDATION_ERROR', 'At least one note field is required');
  }
  const input = parsedUpdate ?? parsedArchive;
  if (input === null) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid note update payload');
  }

  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const resolvedAssignedUserIds =
    'assignedUserIds' in input && input.assignedUserIds !== undefined
      ? await resolveUserIdentifiers(input.assignedUserIds, db)
      : undefined;
  const resolvedAwareUserIds =
    'awareUserIds' in input && input.awareUserIds !== undefined
      ? await resolveUserIdentifiers(input.awareUserIds, db)
      : undefined;
  const noteRef = db.collection('notes').doc(noteId);

  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(noteRef);
    const existing = assertNoteVisible(
      snap.exists ? parseStoredHouseholdNote(snap.id, snap.data() ?? {}) : null,
      auth.ownerUserId,
    );
    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Note was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    const now = getNow();
    const nowIso = nextMonotonicIso(existing.updatedAt, now);
    const title = 'title' in input && input.title !== undefined ? input.title : existing.title;
    const body = 'body' in input && input.body !== undefined ? input.body : existing.body;
    const tags = 'tags' in input && input.tags !== undefined ? input.tags : existing.tags;
    const assignedUserIds =
      resolvedAssignedUserIds !== undefined
        ? dedupeStrings(resolvedAssignedUserIds)
        : existing.assignedUserIds;
    const awareUserIds =
      resolvedAwareUserIds !== undefined
        ? dedupeStrings(resolvedAwareUserIds)
        : existing.awareUserIds;
    const visibleToUserIds = dedupeStrings([...assignedUserIds, ...awareUserIds]);
    if (visibleToUserIds.length === 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'At least one assigned or aware user is required for note visibility',
      );
    }
    const archived =
      'archived' in input && input.archived !== undefined ? input.archived : existing.archived;
    const requestedNoteIds =
      'linkedNoteIds' in input && input.linkedNoteIds !== undefined
        ? input.linkedNoteIds
        : undefined;
    const requestedCardIds =
      'linkedCardIds' in input && input.linkedCardIds !== undefined
        ? input.linkedCardIds
        : undefined;
    const linkPlan = await prepareNoteLinkWrites({
      tx,
      db,
      auth,
      noteId,
      existingNoteIds: existing.linkedNoteIds,
      existingCardIds: existing.linkedCardIds,
      requestedNoteIds,
      requestedCardIds,
      now,
    });

    const nextNote = HouseholdNoteSchema.parse({
      ...existing,
      title,
      body,
      tags,
      linkedNoteIds: linkPlan.nextNoteIds,
      linkedCardIds: linkPlan.nextCardIds,
      assignedUserIds,
      awareUserIds,
      visibleToUserIds,
      archived,
      updatedAt: nowIso,
      updatedBy: toEventActor(auth),
      searchTokens: buildNoteSearchTokens({ title, body }),
    });
    tx.set(noteRef, nextNote);
    linkPlan.write(tx);
    return nextNote;
  });

  return { note: await presentNote(db, auth.ownerUserId, updated) };
}

export async function updateNoteHandler(
  auth: AuthContext,
  rawNoteId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ note: PublicHouseholdNote }> {
  const noteId = parseWithSchema(EntityIdSchema, rawNoteId, 'Invalid note ID');
  return mutateNote(auth, noteId, rawInput, deps, 'update');
}

export async function archiveNoteHandler(
  auth: AuthContext,
  rawNoteId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ note: PublicHouseholdNote }> {
  const noteId = parseWithSchema(EntityIdSchema, rawNoteId, 'Invalid note ID');
  return mutateNote(auth, noteId, rawInput, deps, 'archive');
}

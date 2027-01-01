import crypto from 'node:crypto';
import {
  CreateHouseholdNoteInputSchema,
  EntityIdSchema,
  HouseholdNoteSchema,
  SearchHouseholdNotesQuerySchema,
  UpdateHouseholdNoteInputSchema,
  ListHouseholdNotesQuerySchema,
  buildNoteSearchExcerpt,
  buildNoteSearchTokens,
  normalizeTag,
  tokenizeQuery,
  type CompactHouseholdNote,
  type HouseholdNote,
  type PublicHouseholdNote,
} from '@agent-kanban/shared';
import type { CollectionReference, Firestore, Query } from 'firebase-admin/firestore';
import { scanByUpdatedAt } from '../lib/boundedScan.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import {
  LIST_SCAN_NOTE_FIELDS,
  NOTE_PUBLIC_STORED_FIELDS,
  SEARCH_SCAN_NOTE_FIELDS,
  assertNoteVisible,
} from '../lib/visibility.js';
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
  finalizeBoundedScanPage,
  jsonUtf8Bytes,
  maxItemBytes,
  nextMonotonicIso,
  paginateWindowByBytes,
  parseDateFilterMs,
  resolveBoundedScanWindow,
  responseEnvelopeOverhead,
  WORST_CASE_PAGE_CURSOR,
  type HandlerDeps,
} from './cards.js';
import { resolveAssignedAndAwareUserIds, resolveUserIdentifierMap } from './users.js';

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

function compareNotesDesc(
  a: Pick<HouseholdNote, 'id' | 'updatedAt'>,
  b: Pick<HouseholdNote, 'id' | 'updatedAt'>,
): number {
  const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (updatedDiff !== 0 && !Number.isNaN(updatedDiff)) {
    return updatedDiff;
  }
  return a.id.localeCompare(b.id);
}

interface NoteScanEntry {
  id: string;
  updatedAt: string;
  linkedNoteIds: string[];
  linkedCardIds: string[];
  rawData: Record<string, unknown>;
}

function toNoteScanEntry(id: string, rawData: Record<string, unknown>): NoteScanEntry {
  return {
    id,
    updatedAt: typeof rawData.updatedAt === 'string' ? rawData.updatedAt : '',
    linkedNoteIds: Array.isArray(rawData.linkedNoteIds)
      ? rawData.linkedNoteIds.filter((linkedId): linkedId is string => typeof linkedId === 'string')
      : [],
    linkedCardIds: Array.isArray(rawData.linkedCardIds)
      ? rawData.linkedCardIds.filter((linkedId): linkedId is string => typeof linkedId === 'string')
      : [],
    rawData,
  };
}

function rawNoteMatchesListFilters(
  rawData: Record<string, unknown>,
  ownerUserId: string,
  filters: {
    tagFilter?: string;
    assignedToFilter?: string;
    awareOfFilter?: string;
    updatedSinceMs?: number;
  },
): boolean {
  const visibleTo = rawData.visibleToUserIds;
  if (!Array.isArray(visibleTo) || !visibleTo.includes(ownerUserId)) {
    return false;
  }
  if (filters.tagFilter !== undefined) {
    const tags = rawData.tags;
    if (
      !Array.isArray(tags) ||
      !tags.some((tag) => typeof tag === 'string' && normalizeTag(tag) === filters.tagFilter)
    ) {
      return false;
    }
  }
  if (filters.assignedToFilter !== undefined) {
    const assigned = rawData.assignedUserIds;
    if (!Array.isArray(assigned) || !assigned.includes(filters.assignedToFilter)) {
      return false;
    }
  }
  if (filters.awareOfFilter !== undefined) {
    const aware = rawData.awareUserIds;
    if (!Array.isArray(aware) || !aware.includes(filters.awareOfFilter)) {
      return false;
    }
  }
  if (filters.updatedSinceMs !== undefined) {
    const updatedAt = rawData.updatedAt;
    if (typeof updatedAt !== 'string' || Date.parse(updatedAt) < filters.updatedSinceMs) {
      return false;
    }
  }
  return true;
}

function rawNoteMatchesSearch(
  rawData: Record<string, unknown>,
  ownerUserId: string,
  queryTokens: readonly string[],
): boolean {
  const visibleTo = rawData.visibleToUserIds;
  if (!Array.isArray(visibleTo) || !visibleTo.includes(ownerUserId)) {
    return false;
  }
  const rawTokens = rawData.searchTokens;
  if (!Array.isArray(rawTokens) || rawTokens.length === 0) {
    return false;
  }
  if (queryTokens.length <= 3) {
    return queryTokens.every((token) => rawTokens.includes(token));
  }
  const tokenSet = new Set<string>();
  for (const token of rawTokens) {
    if (typeof token === 'string') {
      tokenSet.add(token);
    }
  }
  return queryTokens.every((token) => tokenSet.has(token));
}

async function fetchCandidateNotesAndLinkVisibility(
  db: Firestore,
  notesCol: CollectionReference,
  ownerUserId: string,
  candidates: readonly NoteScanEntry[],
): Promise<{
  notes: HouseholdNote[];
  visibleNoteIds: Set<string>;
  visibleCardIds: Set<string>;
}> {
  const queriedNoteIds = new Set<string>();
  const queriedCardIds = new Set<string>();
  for (const entry of candidates) {
    for (const noteId of entry.linkedNoteIds) {
      queriedNoteIds.add(noteId);
    }
    for (const cardId of entry.linkedCardIds) {
      queriedCardIds.add(cardId);
    }
  }

  const chunks: NoteScanEntry[][] = [];
  for (let offset = 0; offset < candidates.length; offset += 100) {
    chunks.push(candidates.slice(offset, offset + 100));
  }

  const [chunkSnaps, visibleNoteIds, visibleCardIds] = await Promise.all([
    Promise.all(
      chunks.map((slice) => {
        const refs = slice.map((entry) => notesCol.doc(entry.id));
        return db.getAll(...refs, { fieldMask: [...NOTE_PUBLIC_STORED_FIELDS] });
      }),
    ),
    visibleEntityIds(db, ownerUserId, 'notes', [...queriedNoteIds]),
    visibleEntityIds(db, ownerUserId, 'cards', [...queriedCardIds]),
  ]);

  const notes: HouseholdNote[] = [];
  const missingNoteIds: string[] = [];
  const seenMissingNoteIds = new Set<string>();
  const missingCardIds: string[] = [];
  const seenMissingCardIds = new Set<string>();

  for (const snaps of chunkSnaps) {
    for (const snap of snaps) {
      if (!snap.exists) {
        continue;
      }
      const note = parseStoredHouseholdNote(snap.id, snap.data() ?? {});
      if (!note.visibleToUserIds.includes(ownerUserId)) {
        continue;
      }
      notes.push(note);
      for (const noteId of note.linkedNoteIds) {
        if (!queriedNoteIds.has(noteId) && !seenMissingNoteIds.has(noteId)) {
          seenMissingNoteIds.add(noteId);
          missingNoteIds.push(noteId);
        }
      }
      for (const cardId of note.linkedCardIds) {
        if (!queriedCardIds.has(cardId) && !seenMissingCardIds.has(cardId)) {
          seenMissingCardIds.add(cardId);
          missingCardIds.push(cardId);
        }
      }
    }
  }

  // Handle the rare concurrent edit where a candidate gained a linked note or card between phase 1 and 2.
  if (missingNoteIds.length > 0 || missingCardIds.length > 0) {
    const [extraNotes, extraCards] = await Promise.all([
      missingNoteIds.length > 0
        ? visibleEntityIds(db, ownerUserId, 'notes', missingNoteIds)
        : Promise.resolve(new Set<string>()),
      missingCardIds.length > 0
        ? visibleEntityIds(db, ownerUserId, 'cards', missingCardIds)
        : Promise.resolve(new Set<string>()),
    ]);
    for (const noteId of extraNotes) {
      visibleNoteIds.add(noteId);
    }
    for (const cardId of extraCards) {
      visibleCardIds.add(cardId);
    }
  }

  notes.sort(compareNotesDesc);
  return { notes, visibleNoteIds, visibleCardIds };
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

function fitNoteSearchHit(note: CompactHouseholdNote, itemByteBudget: number): NoteSearchHit {
  if (jsonUtf8Bytes(note) <= itemByteBudget) {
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
  while (jsonUtf8Bytes(hit) > itemByteBudget && tags.length > 0) {
    tags = tags.slice(0, Math.floor(tags.length / 2));
    hit = build();
  }
  while (jsonUtf8Bytes(hit) > itemByteBudget && (title.length > 1 || excerpt.length > 0)) {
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
  const { assignedUserIds: resolvedAssigned, awareUserIds: resolvedAware } =
    await resolveAssignedAndAwareUserIds(
      { assignedUserIds: input.assignedUserIds, awareUserIds: input.awareUserIds },
      db,
    );
  const resolvedAssignedUserIds = resolvedAssigned ?? [auth.userId];
  const resolvedAwareUserIds = resolvedAware ?? [];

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
  const updatedSinceMs =
    query.updatedSince !== undefined ? parseDateFilterMs(query.updatedSince, 'start') : undefined;

  const view = query.view ?? deps.defaultView ?? 'full';
  const compact = view === 'compact';
  const effectiveLimit = query.limit ?? deps.defaultLimit;
  const shouldPaginate =
    effectiveLimit !== undefined || query.cursor !== undefined || deps.maxPageBytes !== undefined;
  const decodedCursor = query.cursor !== undefined ? decodeScanCursor(query.cursor) : undefined;
  const notesCol = db.collection('notes');
  const canUseTwoPhase =
    typeof (db as Partial<Firestore>).getAll === 'function' &&
    typeof (notesCol as unknown as Partial<Query>).select === 'function';
  const useTwoPhase = shouldPaginate && canUseTwoPhase;

  const userIdentifiersToResolve: string[] = [];
  if (query.assignedTo !== undefined) {
    userIdentifiersToResolve.push(query.assignedTo);
  }
  if (query.awareOf !== undefined) {
    userIdentifiersToResolve.push(query.awareOf);
  }

  const [resolvedUsers, scan] = await Promise.all([
    resolveUserIdentifierMap(userIdentifiersToResolve, db),
    scanByUpdatedAt(notesCol, {
      ownerUserId: auth.ownerUserId,
      archived: query.archived,
      maxDocs: deps.maxDocsScanned,
      resumeId: decodedCursor?.resumeId,
      selectFields: useTwoPhase ? LIST_SCAN_NOTE_FIELDS : NOTE_PUBLIC_STORED_FIELDS,
    }),
  ]);
  const assignedToFilter =
    query.assignedTo !== undefined ? resolvedUsers.get(query.assignedTo) : undefined;
  const awareOfFilter = query.awareOf !== undefined ? resolvedUsers.get(query.awareOf) : undefined;

  const listFilters = { tagFilter, assignedToFilter, awareOfFilter, updatedSinceMs };
  const matchedEntries: NoteScanEntry[] = [];
  for (const doc of scan.docs) {
    const rawData = doc.data();
    if (!rawNoteMatchesListFilters(rawData, auth.ownerUserId, listFilters)) {
      continue;
    }
    matchedEntries.push(toNoteScanEntry(doc.id, rawData));
  }
  matchedEntries.sort(compareNotesDesc);

  if (!shouldPaginate) {
    const parsedNotes = matchedEntries
      .map((entry) => parseStoredHouseholdNote(entry.id, entry.rawData))
      .filter((note) => note.visibleToUserIds.includes(auth.ownerUserId));
    parsedNotes.sort(compareNotesDesc);
    const visible =
      parsedNotes.length > 0
        ? await visibilitySets(db, auth.ownerUserId, parsedNotes)
        : { notes: new Set<string>(), cards: new Set<string>() };
    const projected: Array<PublicHouseholdNote | CompactHouseholdNote> = compact
      ? parsedNotes.map((note) => toCompactNote(note, visible.notes, visible.cards))
      : parsedNotes.map((note) => toPublicNote(note, visible.notes, visible.cards));

    if (scan.exhausted) {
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

    const finalized = finalizeBoundedScanPage(
      {
        items: projected,
        nextCursor: null,
        hasMore: false,
        totalCount: projected.length,
        cappedBy: null,
      },
      {
        decoded: decodedCursor,
        windowResumeId: decodedCursor?.resumeId,
        exhausted: scan.exhausted,
        resumeAfterId: scan.resumeAfterId,
      },
    );
    return {
      notes: finalized.items,
      compact,
      returned: finalized.items.length,
      limit: null,
      nextCursor: finalized.nextCursor,
      hasMore: finalized.hasMore,
      totalCount: finalized.totalCount,
    };
  }

  const window = resolveBoundedScanWindow(matchedEntries, {
    cursor: query.cursor,
    windowResumeId: decodedCursor?.resumeId,
    limit: effectiveLimit,
  });

  let hydratedNotes: HouseholdNote[];
  let visibleNoteIds: Set<string>;
  let visibleCardIds: Set<string>;
  if (window.candidates.length === 0) {
    hydratedNotes = [];
    visibleNoteIds = new Set<string>();
    visibleCardIds = new Set<string>();
  } else if (useTwoPhase) {
    const hydrated = await fetchCandidateNotesAndLinkVisibility(
      db,
      notesCol,
      auth.ownerUserId,
      window.candidates,
    );
    hydratedNotes = hydrated.notes;
    visibleNoteIds = hydrated.visibleNoteIds;
    visibleCardIds = hydrated.visibleCardIds;
  } else {
    hydratedNotes = window.candidates
      .map((entry) => parseStoredHouseholdNote(entry.id, entry.rawData))
      .filter((note) => note.visibleToUserIds.includes(auth.ownerUserId));
    hydratedNotes.sort(compareNotesDesc);
    const visible =
      hydratedNotes.length > 0
        ? await visibilitySets(db, auth.ownerUserId, hydratedNotes)
        : { notes: new Set<string>(), cards: new Set<string>() };
    visibleNoteIds = visible.notes;
    visibleCardIds = visible.cards;
  }

  const droppedCount = window.candidates.length - hydratedNotes.length;
  const page = paginateWindowByBytes<HouseholdNote, PublicHouseholdNote | CompactHouseholdNote>(
    hydratedNotes,
    {
      startIndex: window.startIndex,
      totalCount: matchedEntries.length - droppedCount,
      limit: effectiveLimit,
      maxBytes: deps.maxPageBytes,
      baseOverheadBytes: 240,
      mapItem: (note) =>
        compact
          ? toCompactNote(note, visibleNoteIds, visibleCardIds)
          : toPublicNote(note, visibleNoteIds, visibleCardIds),
    },
  );
  const finalized = finalizeBoundedScanPage(page, {
    decoded: window.decoded,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });
  return {
    notes: finalized.items,
    compact,
    returned: finalized.items.length,
    limit: effectiveLimit ?? null,
    nextCursor: finalized.nextCursor,
    hasMore: finalized.hasMore,
    totalCount: finalized.totalCount,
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
  const queryTokens = tokenizeQuery(query.q);
  if (queryTokens.length === 0) {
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
  const notesCol = db.collection('notes');
  const canUseTwoPhase =
    typeof (db as Partial<Firestore>).getAll === 'function' &&
    typeof (notesCol as unknown as Partial<Query>).select === 'function';

  const scan = await scanByUpdatedAt(notesCol, {
    ownerUserId: auth.ownerUserId,
    archived: query.archived,
    maxDocs: deps.maxDocsScanned,
    resumeId: decodedCursor?.resumeId,
    ...(canUseTwoPhase ? { selectFields: SEARCH_SCAN_NOTE_FIELDS } : {}),
  });

  const matchedEntries: NoteScanEntry[] = [];
  for (const doc of scan.docs) {
    const rawData = doc.data();
    if (!rawNoteMatchesSearch(rawData, auth.ownerUserId, queryTokens)) {
      continue;
    }
    matchedEntries.push(toNoteScanEntry(doc.id, rawData));
  }
  matchedEntries.sort(compareNotesDesc);

  const effectiveLimit = query.limit ?? deps.defaultLimit ?? 25;
  const maxPageBytes = deps.maxPageBytes ?? 15_000;
  const itemByteBudget = maxItemBytes(maxPageBytes, NOTE_SEARCH_PAGE_OVERHEAD_BYTES);
  const window = resolveBoundedScanWindow(matchedEntries, {
    cursor: query.cursor,
    windowResumeId: decodedCursor?.resumeId,
    limit: effectiveLimit,
  });

  let hydratedNotes: HouseholdNote[];
  let visibleNoteIds: Set<string>;
  let visibleCardIds: Set<string>;
  if (window.candidates.length === 0) {
    hydratedNotes = [];
    visibleNoteIds = new Set<string>();
    visibleCardIds = new Set<string>();
  } else if (canUseTwoPhase) {
    const hydrated = await fetchCandidateNotesAndLinkVisibility(
      db,
      notesCol,
      auth.ownerUserId,
      window.candidates,
    );
    hydratedNotes = hydrated.notes;
    visibleNoteIds = hydrated.visibleNoteIds;
    visibleCardIds = hydrated.visibleCardIds;
  } else {
    hydratedNotes = window.candidates
      .map((entry) => parseStoredHouseholdNote(entry.id, entry.rawData))
      .filter((note) => note.visibleToUserIds.includes(auth.ownerUserId));
    hydratedNotes.sort(compareNotesDesc);
    const visible =
      hydratedNotes.length > 0
        ? await visibilitySets(db, auth.ownerUserId, hydratedNotes)
        : { notes: new Set<string>(), cards: new Set<string>() };
    visibleNoteIds = visible.notes;
    visibleCardIds = visible.cards;
  }

  const droppedCount = window.candidates.length - hydratedNotes.length;
  const page = paginateWindowByBytes<HouseholdNote, NoteSearchHit>(hydratedNotes, {
    startIndex: window.startIndex,
    totalCount: matchedEntries.length - droppedCount,
    limit: effectiveLimit,
    maxBytes: maxPageBytes,
    baseOverheadBytes: NOTE_SEARCH_PAGE_OVERHEAD_BYTES,
    mapItem: (note) =>
      fitNoteSearchHit(
        toCompactNote(note, visibleNoteIds, visibleCardIds, query.q),
        itemByteBudget,
      ),
  });
  const finalized = finalizeBoundedScanPage(page, {
    decoded: window.decoded,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });
  return {
    notes: finalized.items,
    compact: true,
    returned: finalized.items.length,
    limit: effectiveLimit,
    nextCursor: finalized.nextCursor,
    hasMore: finalized.hasMore,
    totalCount: finalized.totalCount,
  };
}

export async function updateNoteHandler(
  auth: AuthContext,
  rawNoteId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ note: PublicHouseholdNote }> {
  const noteId = parseWithSchema(EntityIdSchema, rawNoteId, 'Invalid note ID');
  const input = parseWithSchema(
    UpdateHouseholdNoteInputSchema,
    rawInput,
    'Invalid note update payload',
  );
  if (!NOTE_MUTABLE_FIELDS.some((field) => input[field] !== undefined)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'At least one note field is required');
  }

  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const { assignedUserIds: resolvedAssignedUserIds, awareUserIds: resolvedAwareUserIds } =
    await resolveAssignedAndAwareUserIds(
      { assignedUserIds: input.assignedUserIds, awareUserIds: input.awareUserIds },
      db,
    );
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
    const title = input.title !== undefined ? input.title : existing.title;
    const body = input.body !== undefined ? input.body : existing.body;
    const tags = input.tags !== undefined ? input.tags : existing.tags;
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
    const archived = input.archived !== undefined ? input.archived : existing.archived;
    const linkPlan = await prepareNoteLinkWrites({
      tx,
      db,
      auth,
      noteId,
      existingNoteIds: existing.linkedNoteIds,
      existingCardIds: existing.linkedCardIds,
      requestedNoteIds: input.linkedNoteIds,
      requestedCardIds: input.linkedCardIds,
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

import crypto from 'node:crypto';
import type { Firestore, Query, QuerySnapshot } from 'firebase-admin/firestore';
import { z } from 'zod';
import {
  ActivitySchema,
  ArchiveCardInputSchema,
  CardSchema,
  CardStatusSchema,
  ChangeCardStatusInputSchema,
  CompleteCardInputSchema,
  CreateCardInputSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  RescoreCardInputSchema,
  SearchCardsQuerySchema,
  UpdateCardInputSchema,
  applyChecklistDueRollup,
  applyRecurringChecklistReset,
  buildNoteSearchExcerpt,
  buildSearchTokens,
  compareOrderedColumnCards,
  compareSnoozedCards,
  compareTodoCards,
  computeEffectivePriority,
  computeRecurrenceDeferUntil,
  extractDueCalendarDate,
  isCardDeferred,
  isIsoDateOnly,
  matchesSearchQuery,
  normalizeTag,
  normalizeTags,
  projectNextOccurrences,
  resolveActionableFromIso,
  resolveChecklistItemMarks,
  resolveCheckBackAtIso,
  resolveCreatePriorityFloor,
  resolveDefaultLeadDays,
  resolvePriorityFloorWrite,
  tokenizeQuery,
  type Activity,
  type Card,
  type CardStatus,
  type Checklist,
  type CompactCard,
  type LinkAttachment,
  type PublicCard,
  type Recurrence,
} from '@agent-kanban/shared';
import { getConfig } from '../config.js';
import { scanByUpdatedAt } from '../lib/boundedScan.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import {
  fitToByteBudget,
  jsonUtf8Bytes,
  maxItemBytes,
  responseEnvelopeOverhead,
  takeByteLimitedPage,
  WORST_CASE_PAGE_CURSOR,
} from '../lib/responseBudget.js';
import {
  buildActivityEntry,
  computeFieldDiff,
  writeActivityInTransaction,
} from '../services/activity.js';
import { writeEventInTransaction } from '../services/events.js';
import { runIdempotentTransaction } from '../services/idempotency.js';
import { prepareCardNoteLinkWrites, visibleEntityIds } from '../services/noteLinks.js';
import type { AuthContext } from '../types/express.js';
import { resolveUserIdentifiers } from './users.js';

export interface HandlerDeps {
  db?: Firestore;
  now?: () => Date;
  householdTimezone?: string;
}

const TRELLO_SHORT_LINK_REGEX = /^https?:\/\/(?:www\.)?trello\.com\/c\/([A-Za-z0-9]+)(?:\/|$)/i;
const TRELLO_CARD_URL_PREFIXES = [
  'https://trello.com/c/',
  'https://www.trello.com/c/',
  'http://trello.com/c/',
  'http://www.trello.com/c/',
] as const;
const FIRESTORE_PREFIX_END = '\uf8ff';
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const TRACKED_CARD_DIFF_FIELDS = [
  'title',
  'description',
  'status',
  'tags',
  'assignedUserIds',
  'awareUserIds',
  'visibleToUserIds',
  'priorityScore',
  'priorityReason',
  'priorityEscalation',
  'due',
  'dueFirm',
  'dueHasTime',
  'actionableFrom',
  'recurrence',
  'pinned',
  'sortOrder',
  'deferUntil',
  'followUpAt',
  'waitingOn',
  'checkBackAt',
  'archived',
  'links',
  'linkedNoteIds',
  'trelloUrl',
  'trelloShortLink',
] as const;

function isLinkOnlyCardUpdate(input: {
  linkedNoteIds?: readonly string[];
  [key: string]: unknown;
}): boolean {
  if (input.linkedNoteIds === undefined) {
    return false;
  }
  return Object.entries(input).every(([key, value]) => {
    if (value === undefined) {
      return true;
    }
    return key === 'linkedNoteIds' || key === 'ifUpdatedAt' || key === 'note';
  });
}

export function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

/**
 * Guarantees strictly monotonic ISO timestamps across consecutive updates so
 * same-millisecond updates never collide on `ifUpdatedAt` preconditions.
 */
export function nextMonotonicIso(previousIso: string, now: Date): string {
  const prevMs = Date.parse(previousIso);
  const nowMs = now.getTime();
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return now.toISOString();
}

export const FOLLOW_UP_BLOCKED_ONLY_MESSAGE = 'A follow-up can only be set on a blocked card.';

/**
 * A follow-up datetime is stored only on a non-archived blocked card.
 * An omitted value clears the date when the result cannot keep one.
 * An explicit datetime on any other result is a 400.
 */
export function resolveFollowUpAt(input: {
  status: CardStatus;
  archived: boolean;
  followUpAt: string | null | undefined;
  existingFollowUpAt: string | null;
}): string | null {
  const storesFollowUp = input.status === 'blocked' && !input.archived;
  if (typeof input.followUpAt === 'string') {
    if (!storesFollowUp) {
      throw new AppError(400, 'VALIDATION_ERROR', FOLLOW_UP_BLOCKED_ONLY_MESSAGE);
    }
    return input.followUpAt;
  }
  if (input.followUpAt === null || !storesFollowUp) {
    return null;
  }
  return input.existingFollowUpAt;
}

export function normalizeDueWrite(
  due: string | null,
  dueHasTime: boolean,
): { due: string | null; dueHasTime: boolean } {
  if (due === null) {
    return { due: null, dueHasTime: false };
  }
  const trimmed = due.trim();
  if (isIsoDateOnly(trimmed)) {
    return { due: trimmed, dueHasTime: false };
  }
  return { due: trimmed, dueHasTime };
}

export function extractTrelloShortLink(url: string | null | undefined): string | null {
  if (!url) {
    return null;
  }
  const match = TRELLO_SHORT_LINK_REGEX.exec(url.trim());
  return match?.[1] ?? null;
}

export function resolveNormalizedTrelloShortLink(
  trelloUrl: string | null | undefined,
  trelloShortLink: string | null | undefined,
): string | null {
  const fromShortLink = trelloShortLink?.trim();
  if (fromShortLink) {
    return extractTrelloShortLink(fromShortLink) ?? fromShortLink;
  }
  return extractTrelloShortLink(trelloUrl);
}

export function trelloCardUrlPrefixes(shortLink: string): string[] {
  return TRELLO_CARD_URL_PREFIXES.map((prefix) => `${prefix}${shortLink}`);
}

export function cardMatchesTrelloLookup(
  card: Card,
  query: { shortLink?: string; url?: string },
): boolean {
  const normalizedQueryUrl = query.url ? normalizeUrlForComparison(query.url) : null;
  const queryUrlShortLink = query.url ? extractTrelloShortLink(query.url) : null;
  const cardShortLink = card.trelloShortLink ?? extractTrelloShortLink(card.trelloUrl);
  const shortLinkMatches = query.shortLink !== undefined && cardShortLink === query.shortLink;

  let urlMatches = false;
  if (normalizedQueryUrl !== null && card.trelloUrl !== null) {
    const normalizedCardUrl = normalizeUrlForComparison(card.trelloUrl);
    urlMatches =
      normalizedCardUrl === normalizedQueryUrl ||
      (queryUrlShortLink !== null && cardShortLink === queryUrlShortLink);
  } else if (queryUrlShortLink !== null && cardShortLink === queryUrlShortLink) {
    urlMatches = true;
  }

  if (query.shortLink !== undefined && query.url !== undefined) {
    return shortLinkMatches && urlMatches;
  }
  return shortLinkMatches || urlMatches;
}

type CardQueryReader = (query: Query) => Promise<QuerySnapshot>;

/**
 * Finds cards for one Trello short link without reading every card.
 * Uses the stored `trelloShortLink` field and the usual trello.com URL
 * prefixes so older rows that only stored `trelloUrl` still match.
 */
async function loadTrelloShortLinkCandidates(
  db: Firestore,
  shortLink: string,
  read: CardQueryReader,
): Promise<Card[]> {
  const queries = [
    db.collection('cards').where('trelloShortLink', '==', shortLink),
    ...trelloCardUrlPrefixes(shortLink).map((prefix) =>
      db
        .collection('cards')
        .where('trelloUrl', '>=', prefix)
        .where('trelloUrl', '<=', `${prefix}${FIRESTORE_PREFIX_END}`),
    ),
  ];
  const byId = new Map<string, Card>();
  for (const query of queries) {
    const snap = await read(query);
    for (const doc of snap.docs) {
      if (!byId.has(doc.id)) {
        byId.set(doc.id, parseStoredCard(doc.id, doc.data()));
      }
    }
  }
  return [...byId.values()];
}

function normalizeUrlForComparison(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export { compareOrderedColumnCards, compareSnoozedCards, compareTodoCards };

/**
 * Keeps an explicit sortOrder. Status changes and archiving clear it when the
 * caller does not send a replacement position.
 */
export function resolveSortOrder(input: {
  existing: number | null;
  explicit: number | null | undefined;
  statusChanged: boolean;
  archived: boolean;
}): number | null {
  if (input.explicit !== undefined) {
    return input.explicit;
  }
  if (input.statusChanged || input.archived) {
    return null;
  }
  return input.existing;
}

export interface CardReadClock {
  now: Date;
  timeZone: string;
}

function readClock(clock?: CardReadClock): CardReadClock {
  return {
    now: clock?.now ?? new Date(),
    timeZone: clock?.timeZone ?? getConfig().householdTimezone,
  };
}

function storedPriorityFloor(card: Card | PublicCard): number | null {
  if ('priorityBaseScore' in card) {
    return card.priorityBaseScore;
  }
  return card.priorityScore;
}

function effectivePriorityForCard(card: Card | PublicCard, clock: CardReadClock) {
  return computeEffectivePriority({
    priorityScore: storedPriorityFloor(card),
    due: card.due,
    dueFirm: card.dueFirm,
    dueHasTime: card.dueHasTime,
    priorityEscalation: card.priorityEscalation,
    status: card.status,
    archived: card.archived,
    now: clock.now,
    timeZone: clock.timeZone,
  });
}

/**
 * To-Do order on the effective score. The stored card keeps the floor.
 * Pinned cards stay first. `sortOrder` stays out of this comparison.
 */
export function compareTodoCardsByEffectivePriority(
  now: Date,
  timeZone: string,
): (left: Card, right: Card) => number {
  const clock = { now, timeZone };
  return (left, right) =>
    compareTodoCards(
      { ...left, priorityScore: effectivePriorityForCard(left, clock).priorityScore },
      { ...right, priorityScore: effectivePriorityForCard(right, clock).priorityScore },
    );
}

export function listCardComparator(input: {
  statusFilter: readonly CardStatus[] | undefined;
  sort: 'priority' | 'updated' | undefined;
  allDeferred: boolean;
  now?: Date;
  timeZone?: string;
}): (left: Card, right: Card) => number {
  const byEffectivePriority = compareTodoCardsByEffectivePriority(
    input.now ?? new Date(),
    input.timeZone ?? getConfig().householdTimezone,
  );
  if (input.sort === 'priority') {
    return byEffectivePriority;
  }
  if (input.sort === 'updated') {
    return compareUpdatedDesc;
  }
  const onlyStatus = input.statusFilter?.length === 1 ? input.statusFilter[0] : undefined;
  if (onlyStatus !== undefined) {
    switch (onlyStatus) {
      case 'todo':
        return byEffectivePriority;
      case 'doing':
      case 'blocked':
        return compareOrderedColumnCards;
      case 'done':
        return compareUpdatedDesc;
      default: {
        const neverStatus: never = onlyStatus;
        return neverStatus;
      }
    }
  }
  if (input.allDeferred) {
    return compareSnoozedCards;
  }
  return compareUpdatedDesc;
}

export function compareUpdatedDesc(a: Card, b: Card): number {
  const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return a.id.localeCompare(b.id);
}

function compareTrelloMatchPreference(a: Card, b: Card): number {
  if (a.archived !== b.archived) {
    return a.archived ? 1 : -1;
  }
  return compareUpdatedDesc(a, b);
}

export function parseStoredCard(id: string, rawData: Record<string, unknown>): Card {
  const parsed = CardSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(500, 'INVALID_CARD_RECORD', `Stored card "${id}" failed schema validation`);
  }
  return parsed.data;
}

function parseStoredActivity(id: string, rawData: Record<string, unknown>): Activity {
  const parsed = ActivitySchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(
      500,
      'INVALID_ACTIVITY_RECORD',
      `Stored activity "${id}" failed schema validation`,
    );
  }
  return parsed.data;
}

export function toPublicCard(
  card: Card,
  visibleNoteIds: ReadonlySet<string>,
  clock?: CardReadClock,
): PublicCard {
  const { searchTokens: _searchTokens, ...publicCard } = card;
  const effective = effectivePriorityForCard(card, readClock(clock));
  return {
    ...publicCard,
    linkedNoteIds: card.linkedNoteIds.filter((id) => visibleNoteIds.has(id)),
    priorityScore: effective.priorityScore,
    priorityBaseScore: effective.priorityBaseScore,
    priorityEscalation: effective.priorityEscalation,
    priorityEscalationReason: effective.priorityEscalationReason,
  };
}

export async function presentPublicCards(
  db: Firestore,
  ownerUserId: string,
  cards: readonly Card[],
  clock?: CardReadClock,
): Promise<PublicCard[]> {
  const visible = await visibleEntityIds(
    db,
    ownerUserId,
    'notes',
    cards.flatMap((card) => card.linkedNoteIds),
  );
  const resolved = readClock(clock);
  return cards.map((card) => toPublicCard(card, visible, resolved));
}

export async function presentPublicCard(
  db: Firestore,
  ownerUserId: string,
  card: Card,
  clock?: CardReadClock,
): Promise<PublicCard> {
  const [presented] = await presentPublicCards(db, ownerUserId, [card], clock);
  if (!presented) {
    throw new AppError(500, 'INVALID_CARD_RECORD', 'Card presentation failed');
  }
  return presented;
}

export function toCompactCard(card: Card | PublicCard, clock?: CardReadClock): CompactCard {
  const effective = effectivePriorityForCard(card, readClock(clock));
  return {
    id: card.id,
    title: card.title,
    status: card.status,
    priorityScore: effective.priorityScore,
    priorityBaseScore: effective.priorityBaseScore,
    priorityEscalation: effective.priorityEscalation,
    priorityEscalationReason: effective.priorityEscalationReason,
    due:
      card.due !== null && !card.dueHasTime
        ? extractDueCalendarDate(card.due, false, 'UTC')
        : card.due,
    dueHasTime: card.dueHasTime,
    dueFirm: card.dueFirm,
    actionableFrom: card.actionableFrom,
    pinned: card.pinned,
    waitingOn: card.waitingOn,
    checkBackAt: card.checkBackAt,
    followUpAt: card.followUpAt,
    tags: card.tags,
    assignedUserIds: card.assignedUserIds,
    trelloShortLink: card.trelloShortLink,
    updatedAt: card.updatedAt,
  };
}

export function encodeCardPageCursor(lastId: string, offset: number): string {
  return Buffer.from(JSON.stringify({ lastId, offset }), 'utf8').toString('base64url');
}

export function decodeCardPageCursor(cursor: string): { lastId: string; offset: number } {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as { lastId?: unknown }).lastId !== 'string' ||
      (parsed as { lastId: string }).lastId.length === 0 ||
      typeof (parsed as { offset?: unknown }).offset !== 'number' ||
      !Number.isInteger((parsed as { offset: number }).offset) ||
      (parsed as { offset: number }).offset < 0
    ) {
      throw new Error('Malformed cursor payload');
    }
    return {
      lastId: (parsed as { lastId: string }).lastId,
      offset: (parsed as { offset: number }).offset,
    };
  } catch {
    throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
}

export interface ScanCursor {
  lastId: string;
  offset: number;
  resumeId?: string;
}

export function encodeScanCursor(input: ScanCursor): string {
  const payload: ScanCursor = {
    lastId: input.lastId,
    offset: input.offset,
  };
  if (input.resumeId !== undefined) {
    payload.resumeId = input.resumeId;
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeScanCursor(cursor: string): ScanCursor {
  const base = decodeCardPageCursor(cursor);
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as { resumeId?: unknown };
    if (parsed.resumeId === undefined) {
      return base;
    }
    if (typeof parsed.resumeId !== 'string' || parsed.resumeId.length === 0) {
      throw new Error('Malformed resume cursor');
    }
    return { ...base, resumeId: parsed.resumeId };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
}

export interface PaginateOptions {
  limit?: number;
  cursor?: string;
  maxBytes?: number;
  baseOverheadBytes?: number;
}

export interface PaginateResult<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}

export function paginateItemsByCursorAndBytes<T extends { id: string }>(
  items: readonly T[],
  opts: PaginateOptions = {},
): PaginateResult<T> {
  const totalCount = items.length;
  let startIndex = 0;

  if (opts.cursor !== undefined) {
    const decoded = decodeCardPageCursor(opts.cursor);
    const idIndex = items.findIndex((item) => item.id === decoded.lastId);
    startIndex = idIndex !== -1 ? idIndex + 1 : Math.min(decoded.offset + 1, totalCount);
  }

  const remaining = items.slice(startIndex);
  if (remaining.length === 0) {
    return { items: [], nextCursor: null, hasMore: false, totalCount };
  }

  const limit = opts.limit ?? remaining.length;
  const maxBytes = opts.maxBytes;
  const baseOverheadBytes = opts.baseOverheadBytes ?? 0;

  const pageItems: T[] = [];
  let runningBytes = baseOverheadBytes + 2; // [] wrapper

  for (let i = 0; i < remaining.length && pageItems.length < limit; i += 1) {
    const item = remaining[i]!;
    const itemBytes =
      Buffer.byteLength(JSON.stringify(item), 'utf8') + (pageItems.length > 0 ? 1 : 0);
    if (maxBytes !== undefined && runningBytes + itemBytes > maxBytes) {
      if (pageItems.length === 0) {
        throw new AppError(
          413,
          'RESPONSE_TOO_LARGE',
          'Single item exceeds maximum safe tool response size; request compact view or fetch specific fields.',
          { sizeBytes: runningBytes + itemBytes, maxBytes },
        );
      }
      break;
    }
    pageItems.push(item);
    runningBytes += itemBytes;
  }

  const lastOffset = startIndex + pageItems.length - 1;
  const hasMore = startIndex + pageItems.length < totalCount;
  const lastItem = pageItems[pageItems.length - 1];
  const nextCursor = hasMore && lastItem ? encodeCardPageCursor(lastItem.id, lastOffset) : null;

  return {
    items: pageItems,
    nextCursor,
    hasMore,
    totalCount,
  };
}

/**
 * Pages an already-scanned window. When the collection fits in the scan, the
 * cursor is the existing `{ lastId, offset }` page cursor. When the scan stops
 * early, `hasMore` stays true and the cursor carries `resumeId` so the next
 * request reads the following documents instead of dropping them.
 */
export function pageBoundedScan<T extends { id: string }>(
  items: readonly T[],
  options: PaginateOptions & {
    cursor?: string;
    windowResumeId?: string;
    exhausted: boolean;
    resumeAfterId: string | null;
  },
): PaginateResult<T> {
  const decoded = options.cursor !== undefined ? decodeScanCursor(options.cursor) : undefined;
  let paginatorCursor: string | undefined;
  if (decoded !== undefined && decoded.resumeId === undefined) {
    paginatorCursor = options.cursor;
  } else if (
    decoded !== undefined &&
    decoded.resumeId !== undefined &&
    decoded.resumeId === options.windowResumeId &&
    items.some((item) => item.id === decoded.lastId)
  ) {
    paginatorCursor = encodeCardPageCursor(decoded.lastId, decoded.offset);
  }

  const page = paginateItemsByCursorAndBytes(items, {
    limit: options.limit,
    cursor: paginatorCursor,
    maxBytes: options.maxBytes,
    baseOverheadBytes: options.baseOverheadBytes,
  });

  if (page.hasMore && page.nextCursor !== null) {
    if (options.windowResumeId === undefined) {
      return page;
    }
    const inner = decodeCardPageCursor(page.nextCursor);
    return {
      ...page,
      nextCursor: encodeScanCursor({
        lastId: inner.lastId,
        offset: inner.offset,
        resumeId: options.windowResumeId,
      }),
    };
  }

  if (options.exhausted || options.resumeAfterId === null) {
    return page;
  }

  const anchorId =
    page.items[page.items.length - 1]?.id ?? decoded?.lastId ?? options.resumeAfterId;
  return {
    items: page.items,
    nextCursor: encodeScanCursor({
      lastId: anchorId,
      offset: 0,
      resumeId: options.resumeAfterId,
    }),
    hasMore: true,
    totalCount: page.totalCount,
  };
}

export function buildCardUrl(cardId: string, publicOrigin?: string): string {
  const path = `/cards/${encodeURIComponent(cardId)}`;
  if (!publicOrigin) {
    return path;
  }
  return `${publicOrigin.replace(/\/+$/, '')}${path}`;
}

/**
 * Enforces card existence and visibility isolation. Returns 404 for both missing
 * and unauthorized cards so card IDs are never leaked.
 */
export function assertCardVisible(card: Card | null, ownerUserId: string): Card {
  if (!card || !card.visibleToUserIds.includes(ownerUserId)) {
    throw new AppError(404, 'CARD_NOT_FOUND', 'Card not found');
  }
  return card;
}

export function parseDateFilterMs(raw: string, boundary: 'start' | 'end'): number {
  const trimmed = raw.trim();
  if (DATE_ONLY_REGEX.test(trimmed)) {
    const suffix = boundary === 'end' ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
    const ms = Date.parse(`${trimmed}${suffix}`);
    if (!Number.isFinite(ms)) {
      throw new AppError(400, 'VALIDATION_ERROR', `Invalid date filter "${raw}"`);
    }
    const [yearStr, monthStr, dayStr] = trimmed.split('-');
    const parsedDate = new Date(ms);
    if (
      parsedDate.getUTCFullYear() !== Number(yearStr) ||
      parsedDate.getUTCMonth() + 1 !== Number(monthStr) ||
      parsedDate.getUTCDate() !== Number(dayStr)
    ) {
      throw new AppError(400, 'VALIDATION_ERROR', `Invalid calendar date "${raw}"`);
    }
    return ms;
  }

  const iso = parseWithSchema(IsoDateTimeSchema, trimmed, `Invalid ISO datetime filter "${raw}"`);
  return Date.parse(iso);
}

const ListCardsQuerySchema = z.object({
  status: z.string().trim().min(1).optional(),
  tag: z.string().trim().min(1).optional(),
  assignedTo: EntityIdSchema.optional(),
  awareOf: EntityIdSchema.optional(),
  dueBefore: z.string().trim().min(1).optional(),
  dueAfter: z.string().trim().min(1).optional(),
  updatedSince: z.string().trim().min(1).optional(),
  archived: z.enum(['true', 'false', 'all']).optional().default('false'),
  sort: z.enum(['priority', 'updated']).optional(),
  includeDeferred: z.enum(['true', 'false']).optional(),
  hasRecurrence: z.enum(['true', 'false']).optional(),
  view: z.enum(['compact', 'full']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().trim().min(1).optional(),
});

const ListRecurringCardsQuerySchema = z.object({
  horizonDays: z.coerce.number().int().min(1).max(366).optional().default(60),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  cursor: z.string().trim().min(1).optional(),
});

const optionalNonEmptyString = z
  .string()
  .trim()
  .transform((v) => (v.length > 0 ? v : undefined))
  .optional();

const TrelloLookupQuerySchema = z
  .object({
    url: optionalNonEmptyString,
    shortLink: optionalNonEmptyString,
    trelloUrl: optionalNonEmptyString,
    trelloShortLink: optionalNonEmptyString,
  })
  .superRefine((val, ctx) => {
    if (
      val.url !== undefined &&
      val.trelloUrl !== undefined &&
      normalizeUrlForComparison(val.url) !== normalizeUrlForComparison(val.trelloUrl)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"url" and "trelloUrl" cannot have different values',
        path: ['trelloUrl'],
      });
    }
    if (
      val.shortLink !== undefined &&
      val.trelloShortLink !== undefined &&
      val.shortLink !== val.trelloShortLink
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"shortLink" and "trelloShortLink" cannot have different values',
        path: ['trelloShortLink'],
      });
    }
  })
  .transform((val) => ({
    url: val.url ?? val.trelloUrl,
    shortLink: val.shortLink ?? val.trelloShortLink,
  }));

const ActivityPaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z
    .string()
    .trim()
    .transform((v) => (v.length > 0 ? v : undefined))
    .optional(),
});

export interface CreateCardHandlerOptions extends HandlerDeps {
  idempotencyKey?: string;
  publicOrigin?: string;
}

export async function createCardHandler(
  auth: AuthContext,
  rawInput: unknown,
  options: CreateCardHandlerOptions = {},
): Promise<{
  status: number;
  body: { id: string; cardUrl: string; card: PublicCard };
  replayed: boolean;
}> {
  const input = parseWithSchema(CreateCardInputSchema, rawInput, 'Invalid card creation payload');
  const db = options.db ?? getDb();
  const now = (options.now ?? (() => new Date()))();
  const resolvedAssignedUserIds =
    input.assignedUserIds !== undefined
      ? await resolveUserIdentifiers(input.assignedUserIds, db)
      : [auth.userId];
  const resolvedAwareUserIds = await resolveUserIdentifiers(input.awareUserIds, db);

  return runIdempotentTransaction(db, {
    scope: 'cards.create',
    ownerUserId: auth.ownerUserId,
    idempotencyKey: options.idempotencyKey,
    now,
    execute: async (tx) => {
      const nowIso = now.toISOString();
      const cardId = `card-${crypto.randomUUID()}`;

      const assignedUserIds = dedupeStrings(resolvedAssignedUserIds);
      const awareUserIds = dedupeStrings(resolvedAwareUserIds);
      const visibleToUserIds = dedupeStrings([...assignedUserIds, ...awareUserIds]);

      if (visibleToUserIds.length === 0) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'At least one assigned or aware user is required for card visibility',
        );
      }

      const tags = normalizeTags(input.tags);
      const links: LinkAttachment[] = input.links.map((link) => ({
        id: `lnk-${crypto.randomUUID()}`,
        url: link.url,
        label: link.label ?? null,
        createdAt: nowIso,
      }));
      const checklists: Checklist[] = input.checklists.map((chk) => ({
        id: `chk-${crypto.randomUUID()}`,
        title: chk.title,
        items: chk.items.map((item) => {
          const marks = resolveChecklistItemMarks(
            { checked: false, declined: false },
            { checked: item.checked, declined: item.declined },
          );
          return {
            id: `chki-${crypto.randomUUID()}`,
            text: item.text,
            checked: marks.checked,
            declined: marks.declined,
            due: item.due ?? null,
          };
        }),
      }));

      const trelloUrl = input.trelloUrl ?? null;
      const trelloShortLink = resolveNormalizedTrelloShortLink(trelloUrl, input.trelloShortLink);

      if (trelloShortLink !== null) {
        const candidates = await loadTrelloShortLinkCandidates(db, trelloShortLink, (query) =>
          tx.get(query),
        );
        const duplicateMatches = candidates.filter((candidate) => {
          if (!candidate.visibleToUserIds.includes(auth.ownerUserId)) {
            return false;
          }
          const candidateShortLink =
            candidate.trelloShortLink ?? extractTrelloShortLink(candidate.trelloUrl);
          return candidateShortLink === trelloShortLink;
        });
        if (duplicateMatches.length > 0) {
          duplicateMatches.sort(compareTrelloMatchPreference);
          const existing = duplicateMatches[0]!;
          throw new AppError(
            409,
            'DUPLICATE_TRELLO_CARD',
            `A card already exists for Trello shortLink "${trelloShortLink}" (existing cardId: ${existing.id})`,
            {
              existingCardId: existing.id,
              trelloShortLink,
              cardUrl: buildCardUrl(existing.id, options.publicOrigin),
            },
          );
        }
      }

      const searchTokens = buildSearchTokens({
        title: input.title,
        description: input.description,
        checklists,
      });
      const writtenDue = normalizeDueWrite(input.due, input.dueHasTime);
      const normalizedDue = applyChecklistDueRollup(
        [],
        checklists,
        writtenDue.due,
        writtenDue.dueHasTime,
        { dueFirm: input.dueFirm },
      );
      const tz = options.householdTimezone ?? getConfig().householdTimezone;
      const createdPriority = resolveCreatePriorityFloor({
        priorityScore: input.priorityScore,
        priorityBaseScore: input.priorityBaseScore,
        priorityEscalation: input.priorityEscalation,
      });
      const actionableFrom = resolveActionableFromIso(input.actionableFrom, tz);
      const checkBackAt = resolveCheckBackAtIso(input.checkBackAt, tz);
      const followUpAt = resolveFollowUpAt({
        status: input.status,
        archived: false,
        followUpAt: input.followUpAt,
        existingFollowUpAt: null,
      });

      const linkPlan = await prepareCardNoteLinkWrites({
        tx,
        db,
        auth,
        cardId,
        existingNoteIds: [],
        requestedNoteIds: input.linkedNoteIds,
        now,
      });

      const card = CardSchema.parse({
        id: cardId,
        title: input.title,
        description: input.description,
        status: input.status,
        tags,
        assignedUserIds,
        awareUserIds,
        visibleToUserIds,
        priorityScore: createdPriority.priorityScore,
        priorityReason: input.priorityReason,
        priorityEscalation: createdPriority.priorityEscalation,
        priorityEscalatedNotifiedAt: null,
        due: normalizedDue.due,
        dueFirm: input.dueFirm,
        dueHasTime: normalizedDue.dueHasTime,
        actionableFrom,
        recurrence: input.recurrence,
        pinned: input.pinned,
        sortOrder: input.sortOrder ?? null,
        deferUntil: input.deferUntil,
        followUpAt,
        waitingOn: input.waitingOn,
        checkBackAt,
        checkBackNotifiedAt: null,
        lastCompletedAt: null,
        links,
        linkedNoteIds: linkPlan.nextNoteIds,
        checklists,
        commentCount: 0,
        archived: false,
        enteredStatusAt: nowIso,
        lastTouchedAt: nowIso,
        createdBy: auth.userId,
        createdAt: nowIso,
        updatedAt: nowIso,
        searchTokens,
        trelloUrl,
        trelloShortLink,
        dueSoonNotifiedAt: null,
        overdueNotifiedAt: null,
      });

      const activity = buildActivityEntry({
        cardId: card.id,
        visibleToUserIds: card.visibleToUserIds,
        auth,
        action: 'card.created',
        diff: {},
        note: input.note ?? null,
        createdAt: nowIso,
      });

      tx.set(db.collection('cards').doc(card.id), card);
      linkPlan.write(tx);
      writeActivityInTransaction(tx, db, activity);
      writeEventInTransaction(tx, db, {
        type: 'card.created',
        card,
        auth,
        note: input.note ?? null,
        timezone: tz,
        createdAt: nowIso,
      });

      return {
        status: 201,
        body: {
          id: card.id,
          cardUrl: buildCardUrl(card.id, options.publicOrigin),
          card: toPublicCard(card, new Set(linkPlan.nextNoteIds), { now, timeZone: tz }),
        },
      };
    },
  });
}

export interface ListCardsHandlerDeps extends HandlerDeps {
  defaultView?: 'compact' | 'full';
  defaultLimit?: number;
  maxPageBytes?: number;
}

export async function listCardsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ListCardsHandlerDeps = {},
): Promise<{
  cards: Array<PublicCard | CompactCard>;
  compact: boolean;
  returned: number;
  limit: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}> {
  const query = parseWithSchema(ListCardsQuerySchema, rawQuery ?? {}, 'Invalid card list filters');
  const db = deps.db ?? getDb();
  const now = (deps.now ?? (() => new Date()))();
  const timeZone = deps.householdTimezone ?? getConfig().householdTimezone;
  const clock: CardReadClock = { now, timeZone };

  let statusFilter: CardStatus[] | undefined;
  if (query.status !== undefined) {
    const rawStatuses = query.status
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (rawStatuses.length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Status filter cannot be empty');
    }
    statusFilter = rawStatuses.map((s) =>
      parseWithSchema(CardStatusSchema, s, `Invalid status filter "${s}"`),
    );
  }

  const dueBeforeMs =
    query.dueBefore !== undefined ? parseDateFilterMs(query.dueBefore, 'end') : undefined;
  const dueAfterMs =
    query.dueAfter !== undefined ? parseDateFilterMs(query.dueAfter, 'start') : undefined;
  const updatedSinceMs =
    query.updatedSince !== undefined ? parseDateFilterMs(query.updatedSince, 'start') : undefined;
  const tagFilter = query.tag !== undefined ? normalizeTag(query.tag) : undefined;
  const assignedToFilter =
    query.assignedTo !== undefined
      ? (await resolveUserIdentifiers([query.assignedTo], db))[0]
      : undefined;
  const awareOfFilter =
    query.awareOf !== undefined
      ? (await resolveUserIdentifiers([query.awareOf], db))[0]
      : undefined;
  const queryingTodoOnly = statusFilter?.length === 1 && statusFilter[0] === 'todo';
  const includeDeferred =
    query.includeDeferred !== undefined ? query.includeDeferred === 'true' : !queryingTodoOnly;

  let firestoreQuery = db
    .collection('cards')
    .where('visibleToUserIds', 'array-contains', auth.ownerUserId);

  if (query.archived !== 'all') {
    firestoreQuery = firestoreQuery.where('archived', '==', query.archived === 'true');
  }

  const snap = await firestoreQuery.get();
  const cards = snap.docs
    .map((doc) => parseStoredCard(doc.id, doc.data()))
    .filter((card) => {
      if (statusFilter && !statusFilter.includes(card.status)) {
        return false;
      }
      if (tagFilter !== undefined && !card.tags.some((tag) => normalizeTag(tag) === tagFilter)) {
        return false;
      }
      if (assignedToFilter !== undefined && !card.assignedUserIds.includes(assignedToFilter)) {
        return false;
      }
      if (awareOfFilter !== undefined && !card.awareUserIds.includes(awareOfFilter)) {
        return false;
      }
      if (dueBeforeMs !== undefined) {
        if (card.due === null || Date.parse(card.due) > dueBeforeMs) {
          return false;
        }
      }
      if (dueAfterMs !== undefined) {
        if (card.due === null || Date.parse(card.due) < dueAfterMs) {
          return false;
        }
      }
      if (updatedSinceMs !== undefined && Date.parse(card.updatedAt) < updatedSinceMs) {
        return false;
      }
      if (!includeDeferred && isCardDeferred(card, now)) {
        return false;
      }
      if (query.hasRecurrence === 'true' && card.recurrence === null) {
        return false;
      }
      if (query.hasRecurrence === 'false' && card.recurrence !== null) {
        return false;
      }
      return true;
    });

  cards.sort(
    listCardComparator({
      statusFilter,
      sort: query.sort,
      allDeferred: cards.length > 0 && cards.every((card) => isCardDeferred(card, now)),
      now,
      timeZone,
    }),
  );

  const view = query.view ?? deps.defaultView ?? 'full';
  const compact = view === 'compact';
  const projected = compact
    ? cards.map((card) => toCompactCard(card, clock))
    : await presentPublicCards(db, auth.ownerUserId, cards, clock);
  const effectiveLimit = query.limit ?? deps.defaultLimit;
  const shouldPaginate =
    effectiveLimit !== undefined || query.cursor !== undefined || deps.maxPageBytes !== undefined;

  if (!shouldPaginate) {
    return {
      cards: projected,
      compact,
      returned: projected.length,
      limit: null,
      nextCursor: null,
      hasMore: false,
      totalCount: projected.length,
    };
  }

  const page = paginateItemsByCursorAndBytes(projected, {
    limit: effectiveLimit,
    cursor: query.cursor,
    maxBytes: deps.maxPageBytes,
    baseOverheadBytes: 240,
  });

  return {
    cards: page.items,
    compact,
    returned: page.items.length,
    limit: effectiveLimit ?? null,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    totalCount: page.totalCount,
  };
}

export interface SearchCardsHandlerDeps extends HandlerDeps {
  maxDocsScanned?: number;
  defaultLimit?: number;
  maxPageBytes?: number;
}

export type CardSearchHit = PublicCard & { textTrimmed?: true };

export {
  fitToByteBudget,
  jsonUtf8Bytes,
  maxItemBytes,
  responseEnvelopeOverhead,
  WORST_CASE_PAGE_CURSOR,
};

export const CARD_SEARCH_PAGE_OVERHEAD_BYTES = responseEnvelopeOverhead(
  {
    cards: [],
    returned: 200,
    hasMore: true,
    nextCursor: WORST_CASE_PAGE_CURSOR,
  },
  'cards',
);

const SEARCH_HIT_EXCERPT_CHARS = 200;

function cardSearchSourceText(card: PublicCard): string {
  const parts: string[] = [];
  if (card.description.length > 0) {
    parts.push(card.description);
  }
  for (const checklist of card.checklists) {
    parts.push(checklist.title);
    for (const item of checklist.items) {
      parts.push(item.text);
    }
  }
  return parts.join('\n');
}

function trimmedCardHit(
  card: PublicCard,
  description: string,
  overrides: Partial<PublicCard> = {},
): CardSearchHit {
  return {
    ...card,
    ...overrides,
    description,
    textTrimmed: true,
  };
}

function halveUntilFit<T>(
  values: readonly T[],
  apply: (next: T[]) => CardSearchHit,
  maxItemBytes: number,
): CardSearchHit {
  let next = [...values];
  let hit = apply(next);
  while (next.length > 0 && jsonUtf8Bytes(hit) > maxItemBytes) {
    next = next.slice(0, Math.floor(next.length / 2));
    hit = apply(next);
  }
  return hit;
}

/**
 * Returns the card unchanged when it fits. Otherwise shortens long text and
 * sets `textTrimmed` so the caller can load the full card with `get_card`.
 */
export function fitCardSearchHit(
  card: PublicCard,
  query: string,
  maxItemBytes: number,
): CardSearchHit {
  if (jsonUtf8Bytes(card) <= maxItemBytes) {
    return card;
  }

  let hit = trimmedCardHit(
    card,
    buildNoteSearchExcerpt(card.description, query, SEARCH_HIT_EXCERPT_CHARS),
  );
  if (jsonUtf8Bytes(hit) <= maxItemBytes) {
    return hit;
  }

  hit = trimmedCardHit(
    card,
    buildNoteSearchExcerpt(cardSearchSourceText(card), query, SEARCH_HIT_EXCERPT_CHARS),
    { checklists: [] },
  );
  hit = halveUntilFit(hit.links, (links) => ({ ...hit, links }), maxItemBytes);
  hit = halveUntilFit(hit.shipments, (shipments) => ({ ...hit, shipments }), maxItemBytes);
  hit = halveUntilFit(hit.tags, (tags) => ({ ...hit, tags }), maxItemBytes);
  hit = halveUntilFit(
    hit.assignedUserIds,
    (assignedUserIds) => ({ ...hit, assignedUserIds }),
    maxItemBytes,
  );
  hit = halveUntilFit(hit.awareUserIds, (awareUserIds) => ({ ...hit, awareUserIds }), maxItemBytes);
  hit = halveUntilFit(
    hit.visibleToUserIds,
    (visibleToUserIds) => ({ ...hit, visibleToUserIds }),
    maxItemBytes,
  );
  hit = halveUntilFit(
    hit.linkedNoteIds,
    (linkedNoteIds) => ({ ...hit, linkedNoteIds }),
    maxItemBytes,
  );
  if (jsonUtf8Bytes(hit) <= maxItemBytes) {
    return hit;
  }

  let description = hit.description;
  let title = hit.title;
  let priorityReason = hit.priorityReason;
  while (jsonUtf8Bytes(hit) > maxItemBytes) {
    if (description.length > 0) {
      description = description.slice(0, Math.floor(description.length / 2));
    } else if (priorityReason !== null && priorityReason.length > 0) {
      priorityReason = priorityReason.slice(0, Math.floor(priorityReason.length / 2));
    } else if (title.length > 1) {
      title = title.slice(0, Math.max(1, Math.floor(title.length / 2)));
    } else {
      break;
    }
    hit = { ...hit, description, title, priorityReason };
  }
  if (jsonUtf8Bytes(hit) > maxItemBytes) {
    return fitToByteBudget(hit, maxItemBytes);
  }
  return hit;
}

export async function searchCardsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: SearchCardsHandlerDeps = {},
): Promise<{
  cards: CardSearchHit[];
  returned?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
}> {
  const query = parseWithSchema(SearchCardsQuerySchema, rawQuery ?? {}, 'Invalid search query');
  const queryTokens = tokenizeQuery(query.q);
  if (queryTokens.length === 0) {
    return { cards: [] };
  }

  const db = deps.db ?? getDb();
  const clock: CardReadClock = {
    now: (deps.now ?? (() => new Date()))(),
    timeZone: deps.householdTimezone ?? getConfig().householdTimezone,
  };
  const decodedCursor = query.cursor !== undefined ? decodeScanCursor(query.cursor) : undefined;
  const scan = await scanByUpdatedAt(db.collection('cards'), {
    ownerUserId: auth.ownerUserId,
    archived: query.archived,
    maxDocs: deps.maxDocsScanned,
    resumeId: decodedCursor?.resumeId,
  });
  const cards = scan.docs
    .map((doc) => parseStoredCard(doc.id, doc.data()))
    .filter((card) => card.visibleToUserIds.includes(auth.ownerUserId))
    .filter((card) => matchesSearchQuery(card.searchTokens, query.q));
  cards.sort(compareUpdatedDesc);

  const projected = await presentPublicCards(db, auth.ownerUserId, cards, clock);
  // REST omits a page budget and still receives every match when the scan fits.
  // MCP passes defaultLimit and maxPageBytes; those apply even then, or one
  // broad search returns every full card and exceeds the tool response cap.
  const shouldPage =
    query.cursor !== undefined ||
    deps.defaultLimit !== undefined ||
    deps.maxPageBytes !== undefined;
  if (scan.exhausted && !shouldPage) {
    return { cards: projected };
  }

  const itemByteBudget =
    deps.maxPageBytes !== undefined
      ? maxItemBytes(deps.maxPageBytes, CARD_SEARCH_PAGE_OVERHEAD_BYTES)
      : undefined;
  const hits =
    itemByteBudget === undefined
      ? projected
      : projected.map((card) => fitCardSearchHit(card, query.q, itemByteBudget));
  const page = pageBoundedScan(hits, {
    limit: deps.defaultLimit,
    cursor: query.cursor,
    maxBytes: deps.maxPageBytes,
    baseOverheadBytes: CARD_SEARCH_PAGE_OVERHEAD_BYTES,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });
  return {
    cards: page.items,
    returned: page.items.length,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}

export async function getCardByIdHandler(
  auth: AuthContext,
  rawCardId: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const db = deps.db ?? getDb();

  const snap = await db.collection('cards').doc(cardId).get();
  const card = snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null;

  const visibleCard = assertCardVisible(card, auth.ownerUserId);
  return {
    card: await presentPublicCard(db, auth.ownerUserId, visibleCard),
  };
}

export async function getCardByTrelloHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const query = parseWithSchema(
    TrelloLookupQuerySchema,
    rawQuery ?? {},
    'Invalid Trello lookup parameters',
  );
  if (!query.url && !query.shortLink) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'One of "url", "trelloUrl", "shortLink", or "trelloShortLink" is required',
    );
  }

  const db = deps.db ?? getDb();
  const lookupShortLinks = dedupeStrings(
    [query.shortLink, query.url ? extractTrelloShortLink(query.url) : null].filter(
      (link): link is string => typeof link === 'string' && link.length > 0,
    ),
  );

  let candidates: Card[];
  if (lookupShortLinks.length > 0) {
    const byId = new Map<string, Card>();
    for (const shortLink of lookupShortLinks) {
      const loaded = await loadTrelloShortLinkCandidates(db, shortLink, (cardQuery) =>
        cardQuery.get(),
      );
      for (const card of loaded) {
        byId.set(card.id, card);
      }
    }
    candidates = [...byId.values()];
  } else {
    const snap = await db
      .collection('cards')
      .where('visibleToUserIds', 'array-contains', auth.ownerUserId)
      .get();
    candidates = snap.docs.map((doc) => parseStoredCard(doc.id, doc.data()));
  }

  const matches = candidates.filter(
    (card) =>
      card.visibleToUserIds.includes(auth.ownerUserId) && cardMatchesTrelloLookup(card, query),
  );

  if (matches.length === 0) {
    throw new AppError(404, 'CARD_NOT_FOUND', 'Card not found');
  }

  matches.sort(compareTrelloMatchPreference);

  const matched = matches[0];
  if (!matched) {
    throw new AppError(404, 'CARD_NOT_FOUND', 'Card not found');
  }

  return { card: await presentPublicCard(db, auth.ownerUserId, matched) };
}

export async function updateCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(UpdateCardInputSchema, rawInput, 'Invalid card update payload');
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const resolvedAssignedUserIds =
    input.assignedUserIds !== undefined
      ? await resolveUserIdentifiers(input.assignedUserIds, db)
      : undefined;
  const resolvedAwareUserIds =
    input.awareUserIds !== undefined
      ? await resolveUserIdentifiers(input.awareUserIds, db)
      : undefined;

  const cardRef = db.collection('cards').doc(cardId);

  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    const existing = assertCardVisible(
      snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
      auth.ownerUserId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());
    const title = input.title ?? existing.title;
    const description = input.description ?? existing.description;
    const status = input.status ?? existing.status;
    const tags = input.tags !== undefined ? normalizeTags(input.tags) : existing.tags;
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
        'At least one assigned or aware user is required for card visibility',
      );
    }

    const rawDue = input.due !== undefined ? input.due : existing.due;
    const rawDueHasTime = input.dueHasTime !== undefined ? input.dueHasTime : existing.dueHasTime;
    const normalizedDue = normalizeDueWrite(rawDue, rawDueHasTime);
    const dueChanged =
      normalizedDue.due !== existing.due || normalizedDue.dueHasTime !== existing.dueHasTime;
    const due = normalizedDue.due;
    const trelloUrl = input.trelloUrl !== undefined ? input.trelloUrl : existing.trelloUrl;
    let trelloShortLink =
      input.trelloShortLink !== undefined ? input.trelloShortLink : existing.trelloShortLink;

    if (
      input.trelloUrl !== undefined &&
      input.trelloUrl !== existing.trelloUrl &&
      input.trelloUrl !== null &&
      input.trelloShortLink === undefined &&
      existing.trelloShortLink === null
    ) {
      trelloShortLink = extractTrelloShortLink(input.trelloUrl);
    }

    const existingLinksById = new Map(existing.links.map((lnk) => [lnk.id, lnk]));
    const links: LinkAttachment[] =
      input.links !== undefined
        ? input.links.map((item) => {
            const matchedLink = item.id ? existingLinksById.get(item.id) : undefined;
            return {
              id: matchedLink ? matchedLink.id : `lnk-${crypto.randomUUID()}`,
              url: item.url,
              label: item.label ?? null,
              createdAt: matchedLink?.createdAt ?? nowIso,
            };
          })
        : existing.links;

    const tz = deps.householdTimezone ?? getConfig().householdTimezone;
    const priorityWrite = resolvePriorityFloorWrite({
      storedFloor: existing.priorityScore,
      storedMode: existing.priorityEscalation,
      storedNotifiedAt: existing.priorityEscalatedNotifiedAt,
      ...(input.priorityScore !== undefined ? { sentPriorityScore: input.priorityScore } : {}),
      ...(input.priorityBaseScore !== undefined
        ? { sentPriorityBaseScore: input.priorityBaseScore }
        : {}),
      ...(input.priorityEscalation !== undefined
        ? { sentPriorityEscalation: input.priorityEscalation }
        : {}),
      due: existing.due,
      dueFirm: existing.dueFirm,
      dueHasTime: existing.dueHasTime,
      status: existing.status,
      archived: existing.archived,
      now: getNow(),
      timeZone: tz,
      dueChanged,
    });
    const actionableFrom =
      input.actionableFrom !== undefined
        ? resolveActionableFromIso(input.actionableFrom, tz)
        : existing.actionableFrom;
    const archived = input.archived !== undefined ? input.archived : existing.archived;
    const followUpAt = resolveFollowUpAt({
      status,
      archived,
      followUpAt: input.followUpAt,
      existingFollowUpAt: existing.followUpAt,
    });
    const waitingOn = input.waitingOn !== undefined ? input.waitingOn : existing.waitingOn;
    const checkBackAt =
      input.checkBackAt !== undefined
        ? resolveCheckBackAtIso(input.checkBackAt, tz)
        : existing.checkBackAt;
    const checkBackChanged = checkBackAt !== existing.checkBackAt;
    const linkOnly = isLinkOnlyCardUpdate(input);
    let linkedNoteIds = existing.linkedNoteIds;
    let writeNoteLinks: (() => void) | null = null;
    if (input.linkedNoteIds !== undefined) {
      const prepared = await prepareCardNoteLinkWrites({
        tx,
        db,
        auth,
        cardId,
        existingNoteIds: existing.linkedNoteIds,
        requestedNoteIds: input.linkedNoteIds,
        now: getNow(),
      });
      linkedNoteIds = prepared.nextNoteIds;
      writeNoteLinks = () => {
        prepared.write(tx);
      };
    }

    const nextCard = CardSchema.parse({
      ...existing,
      title,
      description,
      status,
      tags,
      assignedUserIds,
      awareUserIds,
      visibleToUserIds,
      priorityScore: priorityWrite.priorityScore,
      priorityReason:
        input.priorityReason !== undefined ? input.priorityReason : existing.priorityReason,
      priorityEscalation: priorityWrite.priorityEscalation,
      priorityEscalatedNotifiedAt: priorityWrite.priorityEscalatedNotifiedAt,
      due,
      dueFirm: input.dueFirm !== undefined ? input.dueFirm : existing.dueFirm,
      dueHasTime: normalizedDue.dueHasTime,
      actionableFrom,
      recurrence: input.recurrence !== undefined ? input.recurrence : existing.recurrence,
      pinned: input.pinned !== undefined ? input.pinned : existing.pinned,
      sortOrder: resolveSortOrder({
        existing: existing.sortOrder,
        explicit: input.sortOrder,
        statusChanged: status !== existing.status,
        archived: input.archived === true,
      }),
      deferUntil: input.deferUntil !== undefined ? input.deferUntil : existing.deferUntil,
      followUpAt,
      waitingOn,
      checkBackAt,
      checkBackNotifiedAt: checkBackChanged ? null : existing.checkBackNotifiedAt,
      archived,
      links,
      linkedNoteIds,
      trelloUrl,
      trelloShortLink,
      enteredStatusAt: status !== existing.status ? nowIso : existing.enteredStatusAt,
      lastTouchedAt: linkOnly ? existing.lastTouchedAt : nowIso,
      updatedAt: nowIso,
      searchTokens: buildSearchTokens({
        title,
        description,
        checklists: existing.checklists,
      }),
      dueSoonNotifiedAt: dueChanged ? null : existing.dueSoonNotifiedAt,
      overdueNotifiedAt: dueChanged ? null : existing.overdueNotifiedAt,
    });

    const diff = computeFieldDiff(existing, nextCard, TRACKED_CARD_DIFF_FIELDS);
    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: 'card.updated',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeNoteLinks?.();
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.updated',
      card: nextCard,
      auth,
      payload: { diff },
      note: input.note ?? null,
      timezone: tz,
      createdAt: nowIso,
    });

    return nextCard;
  });

  return { card: await presentPublicCard(db, auth.ownerUserId, updated) };
}

export async function changeCardStatusHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(
    ChangeCardStatusInputSchema,
    rawInput,
    'Invalid status transition payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  const cardRef = db.collection('cards').doc(cardId);

  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    const existing = assertCardVisible(
      snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
      auth.ownerUserId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());
    const statusChanged = input.status !== existing.status;
    const followUpAt = resolveFollowUpAt({
      status: input.status,
      archived: existing.archived,
      followUpAt: undefined,
      existingFollowUpAt: existing.followUpAt,
    });

    const nextCard = CardSchema.parse({
      ...existing,
      status: input.status,
      sortOrder: resolveSortOrder({
        existing: existing.sortOrder,
        explicit: undefined,
        statusChanged,
        archived: false,
      }),
      followUpAt,
      enteredStatusAt: statusChanged ? nowIso : existing.enteredStatusAt,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, ['status', 'sortOrder', 'followUpAt']);
    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: 'card.status_changed',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.status_changed',
      card: nextCard,
      auth,
      payload: {
        fromStatus: existing.status,
        toStatus: nextCard.status,
      },
      note: input.note ?? null,
      createdAt: nowIso,
    });

    return nextCard;
  });

  return { card: await presentPublicCard(db, auth.ownerUserId, updated) };
}

export async function archiveCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(ArchiveCardInputSchema, rawInput ?? {}, 'Invalid archive payload');
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  const cardRef = db.collection('cards').doc(cardId);

  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    const existing = assertCardVisible(
      snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
      auth.ownerUserId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());
    const archiving = input.archived === true;
    const followUpAt = resolveFollowUpAt({
      status: existing.status,
      archived: input.archived,
      followUpAt: undefined,
      existingFollowUpAt: existing.followUpAt,
    });

    const nextCard = CardSchema.parse({
      ...existing,
      archived: input.archived,
      pinned: archiving ? false : existing.pinned,
      sortOrder: resolveSortOrder({
        existing: existing.sortOrder,
        explicit: undefined,
        statusChanged: false,
        archived: archiving,
      }),
      deferUntil: archiving ? null : existing.deferUntil,
      followUpAt,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, [
      'archived',
      'pinned',
      'sortOrder',
      'deferUntil',
      'followUpAt',
    ]);
    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: input.archived ? 'card.archived' : 'card.unarchived',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.updated',
      card: nextCard,
      auth,
      payload: { archived: nextCard.archived },
      note: input.note ?? null,
      createdAt: nowIso,
    });

    return nextCard;
  });

  return { card: await presentPublicCard(db, auth.ownerUserId, updated) };
}

export interface CompleteCardHandlerDeps extends HandlerDeps {
  householdTimezone?: string;
}

export async function completeCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: CompleteCardHandlerDeps = {},
): Promise<{ card: PublicCard; recurringReset: boolean }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(
    CompleteCardInputSchema,
    rawInput ?? {},
    'Invalid completion payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  const cardRef = db.collection('cards').doc(cardId);

  const completed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    const existing = assertCardVisible(
      snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
      auth.ownerUserId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());

    if (existing.recurrence === null) {
      const followUpAt = resolveFollowUpAt({
        status: 'done',
        archived: existing.archived,
        followUpAt: undefined,
        existingFollowUpAt: existing.followUpAt,
      });
      const nextCard = CardSchema.parse({
        ...existing,
        status: 'done',
        pinned: false,
        sortOrder: null,
        deferUntil: null,
        followUpAt,
        lastCompletedAt: nowIso,
        enteredStatusAt: existing.status !== 'done' ? nowIso : existing.enteredStatusAt,
        lastTouchedAt: nowIso,
        updatedAt: nowIso,
      });

      const diff = computeFieldDiff(existing, nextCard, [
        'status',
        'pinned',
        'sortOrder',
        'deferUntil',
        'followUpAt',
        'lastCompletedAt',
      ]);
      const activity = buildActivityEntry({
        cardId: nextCard.id,
        visibleToUserIds: nextCard.visibleToUserIds,
        auth,
        action: 'card.completed',
        diff,
        note: input.note ?? null,
        createdAt: nowIso,
      });

      tx.set(cardRef, nextCard);
      writeActivityInTransaction(tx, db, activity);
      writeEventInTransaction(tx, db, {
        type: 'card.completed',
        card: nextCard,
        auth,
        payload: {
          recurringReset: false,
          previousDue: existing.due,
          nextDue: nextCard.due,
        },
        note: input.note ?? null,
        createdAt: nowIso,
      });

      return {
        card: nextCard,
        recurringReset: false,
      };
    }

    const defaultTz = deps.householdTimezone ?? getConfig().householdTimezone;
    let resetChecklists: Checklist[];
    let nextDue: string;
    let nextDueHasTime: boolean;
    try {
      const reset = applyRecurringChecklistReset({
        checklists: existing.checklists,
        recurrence: existing.recurrence,
        completedAt: nowIso,
        currentDue: existing.due,
        dueHasTime: existing.dueHasTime,
        defaultTimezone: defaultTz,
      });
      resetChecklists = reset.checklists;
      nextDue = reset.due;
      nextDueHasTime = reset.dueHasTime;
    } catch (error) {
      throw new AppError(
        400,
        'INVALID_RECURRENCE',
        error instanceof Error ? error.message : 'Invalid card recurrence rule',
      );
    }

    let deferUntil: string | null;
    try {
      deferUntil = computeRecurrenceDeferUntil(existing.recurrence, nextDue, nowIso, defaultTz, {
        dueHasTime: nextDueHasTime,
      });
    } catch (error) {
      throw new AppError(
        400,
        'INVALID_RECURRENCE',
        error instanceof Error ? error.message : 'Invalid card recurrence rule',
      );
    }

    const followUpAt = resolveFollowUpAt({
      status: 'todo',
      archived: existing.archived,
      followUpAt: undefined,
      existingFollowUpAt: existing.followUpAt,
    });
    const nextCard = CardSchema.parse({
      ...existing,
      status: 'todo',
      due: nextDue,
      dueHasTime: nextDueHasTime,
      checklists: resetChecklists,
      priorityScore: null,
      priorityReason: null,
      priorityEscalation: 'auto',
      priorityEscalatedNotifiedAt: null,
      pinned: false,
      sortOrder: null,
      deferUntil,
      followUpAt,
      lastCompletedAt: nowIso,
      dueSoonNotifiedAt: null,
      overdueNotifiedAt: null,
      enteredStatusAt: nowIso,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, [
      'status',
      'due',
      'priorityScore',
      'priorityReason',
      'priorityEscalation',
      'checklists',
      'pinned',
      'sortOrder',
      'deferUntil',
      'followUpAt',
      'lastCompletedAt',
    ]);
    // Always record completed due -> next due on recurring completions even if unchanged.
    diff.due = {
      from: existing.due,
      to: nextDue,
    };

    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: 'card.completed',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.completed',
      card: nextCard,
      auth,
      payload: {
        recurringReset: true,
        previousDue: existing.due,
        nextDue,
      },
      note: input.note ?? null,
      createdAt: nowIso,
    });

    return {
      card: nextCard,
      recurringReset: true,
    };
  });

  return {
    card: await presentPublicCard(db, auth.ownerUserId, completed.card),
    recurringReset: completed.recurringReset,
  };
}

const REST_ACTIVITY_PAGE_LIMIT = 50;

export interface ActivityPageDeps extends HandlerDeps {
  defaultLimit?: number;
  maxPageBytes?: number;
}

export interface ActivityPage {
  activity: Array<Activity & { textTrimmed?: true }>;
  returned: number;
  hasMore: boolean;
  nextCursor: string | null;
}

const ACTIVITY_PAGE_OVERHEAD_BYTES = responseEnvelopeOverhead(
  {
    activity: [],
    returned: 100,
    hasMore: false,
    nextCursor: WORST_CASE_PAGE_CURSOR,
  },
  'activity',
);

function activityResponseBytes(entries: readonly Activity[]): number {
  const last = entries[entries.length - 1];
  return jsonUtf8Bytes({
    activity: entries,
    returned: entries.length,
    hasMore: false,
    nextCursor: last?.id ?? null,
  });
}

async function readActivityPage(
  activityQuery: Query,
  limit: number,
  maxPageBytes: number | undefined,
): Promise<ActivityPage> {
  const snap = await activityQuery.limit(limit + 1).get();
  const hasExtra = snap.docs.length > limit;
  const window = snap.docs.slice(0, limit).map((doc) => parseStoredActivity(doc.id, doc.data()));

  if (maxPageBytes === undefined) {
    const lastEntry = window[window.length - 1];
    return {
      activity: window,
      returned: window.length,
      hasMore: hasExtra,
      nextCursor: hasExtra && lastEntry ? lastEntry.id : null,
    };
  }

  const fitted = window.map((entry) =>
    fitToByteBudget(entry, maxItemBytes(maxPageBytes, ACTIVITY_PAGE_OVERHEAD_BYTES)),
  );
  const taken = takeByteLimitedPage(fitted, {
    limit,
    maxBytes: maxPageBytes,
    byteLength: activityResponseBytes,
  });
  const hasMore = taken.hasMore || hasExtra;
  const lastEntry = taken.items[taken.items.length - 1];
  return {
    activity: taken.items,
    returned: taken.items.length,
    hasMore,
    nextCursor: hasMore && lastEntry ? lastEntry.id : null,
  };
}

export async function listCardActivityHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawQuery: unknown,
  deps: ActivityPageDeps = {},
): Promise<ActivityPage> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const query = parseWithSchema(
    ActivityPaginationQuerySchema,
    rawQuery ?? {},
    'Invalid activity pagination parameters',
  );
  const db = deps.db ?? getDb();
  const limit = query.limit ?? deps.defaultLimit ?? REST_ACTIVITY_PAGE_LIMIT;

  const cardSnap = await db.collection('cards').doc(cardId).get();
  assertCardVisible(
    cardSnap.exists ? parseStoredCard(cardSnap.id, cardSnap.data() ?? {}) : null,
    auth.ownerUserId,
  );

  let activityQuery = db
    .collection('activity')
    .where('cardId', '==', cardId)
    .orderBy('createdAt', 'desc');

  if (query.cursor !== undefined) {
    const cursorSnap = await db.collection('activity').doc(query.cursor).get();
    if (!cursorSnap.exists) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    const cursorEntry = parseStoredActivity(cursorSnap.id, cursorSnap.data() ?? {});
    if (cursorEntry.cardId !== cardId) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    activityQuery = activityQuery.startAfter(cursorSnap);
  }

  return readActivityPage(activityQuery, limit, deps.maxPageBytes);
}

export async function listGlobalActivityHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ActivityPageDeps = {},
): Promise<ActivityPage> {
  const query = parseWithSchema(
    ActivityPaginationQuerySchema,
    rawQuery ?? {},
    'Invalid activity pagination parameters',
  );
  const db = deps.db ?? getDb();
  const limit = query.limit ?? deps.defaultLimit ?? REST_ACTIVITY_PAGE_LIMIT;

  let activityQuery = db
    .collection('activity')
    .where('visibleToUserIds', 'array-contains', auth.ownerUserId)
    .orderBy('createdAt', 'desc');

  if (query.cursor !== undefined) {
    const cursorSnap = await db.collection('activity').doc(query.cursor).get();
    if (!cursorSnap.exists) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    const cursorEntry = parseStoredActivity(cursorSnap.id, cursorSnap.data() ?? {});
    if (!cursorEntry.visibleToUserIds.includes(auth.ownerUserId)) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    activityQuery = activityQuery.startAfter(cursorSnap);
  }

  return readActivityPage(activityQuery, limit, deps.maxPageBytes);
}

const MAX_SCHEDULE_OCCURRENCES = 400;
const MS_PER_DAY = 86_400_000;

function describeRecurrenceCadence(recurrence: Recurrence): string {
  switch (recurrence.type) {
    case 'interval_after_completion': {
      if (recurrence.every === 1) {
        switch (recurrence.unit) {
          case 'days':
            return 'every day';
          case 'weeks':
            return 'every week';
          case 'months':
            return 'every month';
          default: {
            const unsupported: never = recurrence.unit;
            return `every ${String(unsupported)}`;
          }
        }
      }
      return `every ${recurrence.every} ${recurrence.unit}`;
    }
    case 'cron':
      return recurrence.expression;
    default: {
      const unsupported: never = recurrence;
      throw new Error(`Unsupported recurrence type: ${String(unsupported)}`);
    }
  }
}

function effectiveLeadDaysForRecurrence(
  recurrence: Recurrence,
  nextDueIso: string | null,
  completedAt: string | null,
  now: Date,
  defaultTz: string,
  dueHasTime: boolean,
): number {
  if (typeof recurrence.leadDays === 'number') {
    return recurrence.leadDays;
  }
  if (nextDueIso === null) {
    return 0;
  }
  return resolveDefaultLeadDays(recurrence, nextDueIso, completedAt ?? now, defaultTz, {
    dueHasTime,
  });
}

function projectNextOccurrence(
  recurrence: Recurrence,
  from: Date | string,
  currentDue: string | null,
  defaultTz: string,
  dueHasTime: boolean,
): string {
  try {
    const projected = projectNextOccurrences(recurrence, from, currentDue, 1, defaultTz, {
      dueHasTime,
    });
    const next = projected[0];
    if (!next) {
      throw new Error('Recurrence projection returned no occurrence');
    }
    return next;
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(
      400,
      'INVALID_RECURRENCE',
      error instanceof Error ? error.message : 'Invalid card recurrence rule',
    );
  }
}

function projectOccurrencesWithinHorizon(
  recurrence: Recurrence,
  from: Date,
  currentDue: string | null,
  horizonDays: number,
  defaultTz: string,
  dueHasTime: boolean,
): string[] {
  const horizonEndMs = from.getTime() + horizonDays * MS_PER_DAY;

  switch (recurrence.type) {
    case 'interval_after_completion': {
      const next = projectNextOccurrence(recurrence, from, currentDue, defaultTz, dueHasTime);
      return Date.parse(next) <= horizonEndMs ? [next] : [];
    }
    case 'cron': {
      const occurrences: string[] = [];
      let cursorFrom: Date | string = from;
      let cursorDue = currentDue;
      for (let index = 0; index < MAX_SCHEDULE_OCCURRENCES; index += 1) {
        const next = projectNextOccurrence(
          recurrence,
          cursorFrom,
          cursorDue,
          defaultTz,
          dueHasTime,
        );
        const nextMs = Date.parse(next);
        if (nextMs > horizonEndMs) {
          break;
        }
        if (cursorDue !== null && nextMs <= Date.parse(cursorDue)) {
          break;
        }
        occurrences.push(next);
        cursorFrom = next;
        cursorDue = next;
      }
      return occurrences;
    }
    default: {
      const unsupported: never = recurrence;
      throw new AppError(
        400,
        'INVALID_RECURRENCE',
        `Unsupported recurrence type: ${String(unsupported)}`,
      );
    }
  }
}

function earliestScheduleInstantMs(entry: RecurringScheduleEntry): number {
  const candidates = [entry.card.due, entry.nextOccurrences[0] ?? null]
    .filter((value): value is string => value !== null)
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));
  if (candidates.length === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.min(...candidates);
}

export interface RecurringScheduleEntry {
  card: PublicCard;
  nextOccurrences: string[];
  cadence: string;
  effectiveLeadDays: number;
}

type ScheduleEntry = RecurringScheduleEntry & { textTrimmed?: true };
type ScheduleCard = PublicCard & { textTrimmed?: true };

export interface RecurringScheduleResult {
  generatedAt: string;
  timezone: string;
  horizonDays: number;
  recurring: ScheduleEntry[];
  deferredCards: ScheduleCard[];
  followUpCards: ScheduleCard[];
  returned?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
}

interface ScheduleRow {
  id: string;
  bucket: 'recurring' | 'deferred' | 'followUp';
  entry?: ScheduleEntry;
  card?: ScheduleCard;
}

const RECURRING_PAGE_OVERHEAD_BYTES = responseEnvelopeOverhead(
  {
    generatedAt: '2026-01-01T00:00:00.000Z',
    timezone: 'x'.repeat(100),
    horizonDays: 366,
    recurring: [],
    deferredCards: [],
    followUpCards: [],
    returned: 50,
    hasMore: true,
    nextCursor: WORST_CASE_PAGE_CURSOR,
  },
  'recurring',
);

function scheduleCursorStart(rows: readonly ScheduleRow[], cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const decoded = decodeCardPageCursor(cursor);
  const idIndex = rows.findIndex((row) => row.id === decoded.lastId);
  return idIndex !== -1 ? idIndex + 1 : Math.min(decoded.offset + 1, rows.length);
}

function splitScheduleRows(rows: readonly ScheduleRow[]): {
  recurring: ScheduleEntry[];
  deferredCards: ScheduleCard[];
  followUpCards: ScheduleCard[];
} {
  const recurring: ScheduleEntry[] = [];
  const deferredCards: ScheduleCard[] = [];
  const followUpCards: ScheduleCard[] = [];
  for (const row of rows) {
    switch (row.bucket) {
      case 'recurring':
        if (row.entry !== undefined) {
          recurring.push(row.entry);
        }
        break;
      case 'deferred':
        if (row.card !== undefined) {
          deferredCards.push(row.card);
        }
        break;
      case 'followUp':
        if (row.card !== undefined) {
          followUpCards.push(row.card);
        }
        break;
      default: {
        const unsupported: never = row.bucket;
        throw new Error(`Unsupported schedule row: ${String(unsupported)}`);
      }
    }
  }
  return { recurring, deferredCards, followUpCards };
}

export interface ListRecurringCardsDeps extends CompleteCardHandlerDeps {
  defaultLimit?: number;
  maxPageBytes?: number;
}

export async function listRecurringCardsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ListRecurringCardsDeps = {},
): Promise<RecurringScheduleResult> {
  const query = parseWithSchema(
    ListRecurringCardsQuerySchema,
    rawQuery ?? {},
    'Invalid recurring schedule query',
  );
  const db = deps.db ?? getDb();
  const tz = deps.householdTimezone ?? getConfig().householdTimezone;
  const now = (deps.now ?? (() => new Date()))();

  const snap = await db
    .collection('cards')
    .where('visibleToUserIds', 'array-contains', auth.ownerUserId)
    .where('archived', '==', false)
    .get();

  const recurringRaw: Array<Omit<RecurringScheduleEntry, 'card'> & { card: Card }> = [];
  const deferredRaw: Card[] = [];
  const followUpRaw: Card[] = [];

  for (const doc of snap.docs) {
    const card = parseStoredCard(doc.id, doc.data());
    if (card.status === 'blocked' && card.followUpAt !== null) {
      followUpRaw.push(card);
    }
    if (card.recurrence !== null) {
      const nextOccurrences = projectOccurrencesWithinHorizon(
        card.recurrence,
        now,
        card.due,
        query.horizonDays,
        tz,
        card.dueHasTime,
      );
      recurringRaw.push({
        card,
        nextOccurrences,
        cadence: describeRecurrenceCadence(card.recurrence),
        effectiveLeadDays: effectiveLeadDaysForRecurrence(
          card.recurrence,
          card.due ?? nextOccurrences[0] ?? null,
          card.lastCompletedAt,
          now,
          tz,
          card.dueHasTime,
        ),
      });
      continue;
    }

    if (isCardDeferred(card, now)) {
      deferredRaw.push(card);
    }
  }

  const visibleNoteIds = await visibleEntityIds(
    db,
    auth.ownerUserId,
    'notes',
    [...deferredRaw, ...followUpRaw, ...recurringRaw.map((entry) => entry.card)].flatMap(
      (card) => card.linkedNoteIds,
    ),
  );
  const clock: CardReadClock = { now, timeZone: tz };
  const recurring: RecurringScheduleEntry[] = recurringRaw.map((entry) => ({
    ...entry,
    card: toPublicCard(entry.card, visibleNoteIds, clock),
  }));
  const deferredCards = deferredRaw.map((card) => toPublicCard(card, visibleNoteIds, clock));
  const followUpCards = followUpRaw.map((card) => toPublicCard(card, visibleNoteIds, clock));

  recurring.sort((a, b) => {
    const diff = earliestScheduleInstantMs(a) - earliestScheduleInstantMs(b);
    return diff !== 0 ? diff : a.card.id.localeCompare(b.card.id);
  });
  deferredCards.sort((a, b) => {
    const diff = Date.parse(a.deferUntil ?? '') - Date.parse(b.deferUntil ?? '');
    if (diff !== 0) {
      return diff;
    }
    return a.id.localeCompare(b.id);
  });
  followUpCards.sort((a, b) => {
    const diff = Date.parse(a.followUpAt ?? '') - Date.parse(b.followUpAt ?? '');
    if (diff !== 0) {
      return diff;
    }
    return a.id.localeCompare(b.id);
  });

  const generatedAt = now.toISOString();
  const limit = query.limit ?? deps.defaultLimit;
  const shouldPage =
    limit !== undefined || query.cursor !== undefined || deps.maxPageBytes !== undefined;
  if (!shouldPage) {
    return {
      generatedAt,
      timezone: tz,
      horizonDays: query.horizonDays,
      recurring,
      deferredCards,
      followUpCards,
    };
  }

  const maxPageBytes = deps.maxPageBytes;
  const itemBudget =
    maxPageBytes !== undefined
      ? maxItemBytes(maxPageBytes, RECURRING_PAGE_OVERHEAD_BYTES)
      : undefined;
  const rows: ScheduleRow[] = [
    ...recurring.map((entry) => ({
      id: `r:${entry.card.id}`,
      bucket: 'recurring' as const,
      entry: itemBudget !== undefined ? fitToByteBudget(entry, itemBudget) : entry,
    })),
    ...deferredCards.map((card) => ({
      id: `d:${card.id}`,
      bucket: 'deferred' as const,
      card: itemBudget !== undefined ? fitToByteBudget(card, itemBudget) : card,
    })),
    ...followUpCards.map((card) => ({
      id: `f:${card.id}`,
      bucket: 'followUp' as const,
      card: itemBudget !== undefined ? fitToByteBudget(card, itemBudget) : card,
    })),
  ];
  const startIndex = scheduleCursorStart(rows, query.cursor);
  const remaining = rows.slice(startIndex);
  const pageLimit = limit ?? remaining.length;
  const taken =
    maxPageBytes !== undefined
      ? takeByteLimitedPage(remaining, {
          limit: pageLimit,
          maxBytes: maxPageBytes,
          byteLength: (prefix) => {
            const split = splitScheduleRows(prefix);
            const last = prefix[prefix.length - 1];
            return jsonUtf8Bytes({
              generatedAt,
              timezone: tz,
              horizonDays: query.horizonDays,
              recurring: split.recurring,
              deferredCards: split.deferredCards,
              followUpCards: split.followUpCards,
              returned: prefix.length,
              hasMore: true,
              nextCursor:
                last !== undefined
                  ? encodeCardPageCursor(last.id, startIndex + prefix.length - 1)
                  : WORST_CASE_PAGE_CURSOR,
            });
          },
        })
      : {
          items: remaining.slice(0, pageLimit),
          hasMore: remaining.length > pageLimit,
        };
  const split = splitScheduleRows(taken.items);
  const lastRow = taken.items[taken.items.length - 1];
  return {
    generatedAt,
    timezone: tz,
    horizonDays: query.horizonDays,
    recurring: split.recurring,
    deferredCards: split.deferredCards,
    followUpCards: split.followUpCards,
    returned: taken.items.length,
    hasMore: taken.hasMore,
    nextCursor:
      taken.hasMore && lastRow
        ? encodeCardPageCursor(lastRow.id, startIndex + taken.items.length - 1)
        : null,
  };
}

export async function rescoreCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(RescoreCardInputSchema, rawInput ?? {}, 'Invalid rescore payload');
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const cardRef = db.collection('cards').doc(cardId);

  const updated = await db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    const existing = assertCardVisible(
      snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
      auth.ownerUserId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());
    const nextCard = CardSchema.parse({
      ...existing,
      priorityScore: null,
      priorityReason: null,
      priorityEscalation: 'auto',
      priorityEscalatedNotifiedAt: null,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, [
      'priorityScore',
      'priorityReason',
      'priorityEscalation',
    ]);
    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: 'card.rescore_requested',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.rescore_requested',
      card: nextCard,
      auth,
      payload: { diff },
      note: input.note ?? null,
      createdAt: nowIso,
    });

    return nextCard;
  });

  return { card: await presentPublicCard(db, auth.ownerUserId, updated) };
}

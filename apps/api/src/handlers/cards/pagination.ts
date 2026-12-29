import { AppError } from '../../lib/errors.js';
import type { PageCapReason } from '../../lib/responseBudget.js';

export type { PageCapReason };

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
  cappedBy: PageCapReason;
}

export function resolveCursorStartIndex<T extends { id: string }>(
  items: readonly T[],
  cursor?: string,
): number {
  if (cursor === undefined) {
    return 0;
  }
  const decoded = decodeCardPageCursor(cursor);
  const idIndex = items.findIndex((item) => item.id === decoded.lastId);
  return idIndex !== -1 ? idIndex + 1 : Math.min(decoded.offset + 1, items.length);
}

export interface PaginateWindowOptions<T, R> {
  startIndex: number;
  totalCount: number;
  limit?: number;
  maxBytes?: number;
  baseOverheadBytes?: number;
  mapItem?: (item: T) => R;
}

export function paginateWindowByBytes<T extends { id: string }, R extends { id: string } = T>(
  candidates: readonly T[],
  opts: PaginateWindowOptions<T, R>,
): PaginateResult<R> {
  if (candidates.length === 0) {
    return {
      items: [],
      nextCursor: null,
      hasMore: false,
      totalCount: opts.totalCount,
      cappedBy: null,
    };
  }

  const limit = opts.limit ?? candidates.length;
  const maxBytes = opts.maxBytes;
  const baseOverheadBytes = opts.baseOverheadBytes ?? 0;

  const pageItems: R[] = [];
  let runningBytes = baseOverheadBytes + 2; // [] wrapper
  let stoppedByBytes = false;

  for (let i = 0; i < candidates.length && pageItems.length < limit; i += 1) {
    const rawItem = candidates[i]!;
    const item = opts.mapItem ? opts.mapItem(rawItem) : (rawItem as unknown as R);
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
      stoppedByBytes = true;
      break;
    }
    pageItems.push(item);
    runningBytes += itemBytes;
  }

  const lastOffset = opts.startIndex + pageItems.length - 1;
  const hasMore = opts.startIndex + pageItems.length < opts.totalCount;
  const lastItem = pageItems[pageItems.length - 1];
  const nextCursor = hasMore && lastItem ? encodeCardPageCursor(lastItem.id, lastOffset) : null;
  const cappedBy: PageCapReason = !hasMore ? null : stoppedByBytes ? 'byte_budget' : 'limit';

  return {
    items: pageItems,
    nextCursor,
    hasMore,
    totalCount: opts.totalCount,
    cappedBy,
  };
}

export function paginateItemsByCursorAndBytes<T extends { id: string }>(
  items: readonly T[],
  opts: PaginateOptions = {},
): PaginateResult<T> {
  const startIndex = resolveCursorStartIndex(items, opts.cursor);
  const remaining = items.slice(startIndex);
  return paginateWindowByBytes(remaining, {
    startIndex,
    totalCount: items.length,
    limit: opts.limit,
    maxBytes: opts.maxBytes,
    baseOverheadBytes: opts.baseOverheadBytes,
  });
}

export function resolveBoundedScanWindow<T extends { id: string }>(
  items: readonly T[],
  options: {
    cursor?: string;
    windowResumeId?: string;
    limit?: number;
  },
): { startIndex: number; candidates: T[]; decoded: ScanCursor | undefined } {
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

  const startIndex = resolveCursorStartIndex(items, paginatorCursor);
  const endIndex = options.limit !== undefined ? startIndex + options.limit : items.length;
  return {
    startIndex,
    candidates: items.slice(startIndex, endIndex),
    decoded,
  };
}

export function finalizeBoundedScanPage<T extends { id: string }>(
  page: PaginateResult<T>,
  options: {
    decoded?: ScanCursor;
    windowResumeId?: string;
    exhausted: boolean;
    resumeAfterId: string | null;
  },
): PaginateResult<T> {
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
    page.items[page.items.length - 1]?.id ?? options.decoded?.lastId ?? options.resumeAfterId;
  return {
    items: page.items,
    nextCursor: encodeScanCursor({
      lastId: anchorId,
      offset: 0,
      resumeId: options.resumeAfterId,
    }),
    hasMore: true,
    totalCount: page.totalCount,
    cappedBy: 'scan_limit',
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
  const { startIndex, candidates, decoded } = resolveBoundedScanWindow(items, {
    cursor: options.cursor,
    windowResumeId: options.windowResumeId,
    limit: options.limit,
  });

  const page = paginateWindowByBytes(candidates, {
    startIndex,
    totalCount: items.length,
    limit: options.limit,
    maxBytes: options.maxBytes,
    baseOverheadBytes: options.baseOverheadBytes,
  });

  return finalizeBoundedScanPage(page, {
    decoded,
    windowResumeId: options.windowResumeId,
    exhausted: options.exhausted,
    resumeAfterId: options.resumeAfterId,
  });
}

import { AppError } from './errors.js';

/** Longer than any real page cursor, so a reserved envelope stays above the bytes a cursor can add. */
export const WORST_CASE_PAGE_CURSOR = 'x'.repeat(512);

/** MCP tool JSON must stay under {@link DEFAULT_MCP_MAX_RESPONSE_BYTES} (18_000). */
export const MCP_PAGE_BYTE_BUDGET = 15_000;

const LONG_STRING = 160;
const MEDIUM_STRING = 128;

const PROTECTED_STRING_KEYS = new Set([
  'id',
  'cardId',
  'actorId',
  'createdBy',
  'commentId',
  'checklistId',
  'itemId',
  'linkId',
  'noteId',
  'trackingNumber',
  'subscriptionId',
  'connectionId',
]);

export function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/** Bytes in `payload` outside the JSON array stored at `arrayKey`. */
export function responseEnvelopeOverhead(
  payload: Record<string, unknown>,
  arrayKey: string,
): number {
  return jsonUtf8Bytes(payload) - jsonUtf8Bytes(payload[arrayKey]);
}

export function maxItemBytes(maxPageBytes: number, overheadBytes: number): number {
  return Math.max(1, maxPageBytes - overheadBytes - 2);
}

type ShrinkMode = 'long-string' | 'array' | 'medium-string' | 'remaining-string';

interface ObjectSlot {
  kind: 'object';
  parent: Record<string, unknown>;
  key: string;
}

interface ArraySlot {
  kind: 'array';
  parent: unknown[];
  key: number;
}

type Slot = ObjectSlot | ArraySlot;

interface Candidate {
  slot: Slot;
  rank: number;
  mode: 'string' | 'array';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function protectedString(slot: Slot): boolean {
  return slot.kind === 'object' && PROTECTED_STRING_KEYS.has(slot.key);
}

function consider(
  best: Candidate | undefined,
  candidate: Candidate | undefined,
): Candidate | undefined {
  if (candidate === undefined) {
    return best;
  }
  if (best === undefined || candidate.rank > best.rank) {
    return candidate;
  }
  return best;
}

function findCandidate(value: unknown, mode: ShrinkMode, slot?: Slot): Candidate | undefined {
  if (typeof value === 'string') {
    if (slot === undefined || protectedString(slot)) {
      return undefined;
    }
    const longEnough =
      mode === 'long-string'
        ? value.length > LONG_STRING
        : mode === 'medium-string'
          ? slot.kind === 'object' && value.length > MEDIUM_STRING
          : mode === 'remaining-string'
            ? slot.kind === 'object' && value.length > 0
            : false;
    if (!longEnough) {
      return undefined;
    }
    return { slot, rank: value.length, mode: 'string' };
  }

  if (Array.isArray(value)) {
    let best: Candidate | undefined;
    if (mode === 'array' && slot !== undefined && value.length > 0) {
      best = { slot, rank: value.length, mode: 'array' };
    }
    for (let index = 0; index < value.length; index += 1) {
      best = consider(
        best,
        findCandidate(value[index], mode, { kind: 'array', parent: value, key: index }),
      );
    }
    return best;
  }

  if (!isRecord(value)) {
    return undefined;
  }

  let best: Candidate | undefined;
  for (const key of Object.keys(value)) {
    best = consider(best, findCandidate(value[key], mode, { kind: 'object', parent: value, key }));
  }
  return best;
}

function applyCandidate(candidate: Candidate): boolean {
  const current =
    candidate.slot.kind === 'object'
      ? candidate.slot.parent[candidate.slot.key]
      : candidate.slot.parent[candidate.slot.key];
  if (candidate.mode === 'string') {
    if (typeof current !== 'string' || current.length === 0) {
      return false;
    }
    const next = current.slice(0, Math.floor(current.length / 2));
    if (candidate.slot.kind === 'object') {
      candidate.slot.parent[candidate.slot.key] = next;
    } else {
      candidate.slot.parent[candidate.slot.key] = next;
    }
    return next.length < current.length;
  }

  if (!Array.isArray(current) || current.length === 0) {
    return false;
  }
  const next = current.slice(0, Math.floor(current.length / 2));
  if (candidate.slot.kind === 'object') {
    candidate.slot.parent[candidate.slot.key] = next;
  } else {
    candidate.slot.parent[candidate.slot.key] = next;
  }
  return next.length < current.length;
}

/**
 * Shortens long strings, then long arrays, until `value` fits in `maxBytes`.
 * Identifier fields are left intact. Sets `textTrimmed` when any field changes.
 */
export function fitToByteBudget<T>(value: T, maxBytes: number): T & { textTrimmed?: true } {
  if (jsonUtf8Bytes(value) <= maxBytes || !isRecord(value)) {
    return value as T & { textTrimmed?: true };
  }

  const clone = structuredClone(value) as T & { textTrimmed?: true } & Record<string, unknown>;
  clone.textTrimmed = true;
  const modes: ShrinkMode[] = ['long-string', 'array', 'medium-string', 'remaining-string'];
  for (let round = 0; round < 500 && jsonUtf8Bytes(clone) > maxBytes; round += 1) {
    let applied = false;
    for (const mode of modes) {
      const candidate = findCandidate(clone, mode);
      if (candidate !== undefined && applyCandidate(candidate)) {
        applied = true;
        break;
      }
    }
    if (!applied) {
      break;
    }
  }
  return clone;
}

export type PageCapReason = 'byte_budget' | 'limit' | 'scan_limit' | null;

export function takeByteLimitedPage<T>(
  items: readonly T[],
  options: {
    limit: number;
    maxBytes: number;
    byteLength: (prefix: readonly T[]) => number;
  },
): { items: T[]; hasMore: boolean; cappedBy: Exclude<PageCapReason, 'scan_limit'> } {
  const chosen: T[] = [];
  for (let index = 0; index < items.length && chosen.length < options.limit; index += 1) {
    const candidate = [...chosen, items[index]!];
    if (options.byteLength(candidate) > options.maxBytes) {
      if (chosen.length === 0) {
        throw new AppError(
          413,
          'RESPONSE_TOO_LARGE',
          'Single item exceeds maximum safe tool response size; request a smaller page or fetch the record directly.',
          { sizeBytes: options.byteLength(candidate), maxBytes: options.maxBytes },
        );
      }
      return { items: chosen, hasMore: true, cappedBy: 'byte_budget' };
    }
    chosen.push(items[index]!);
  }
  const hasMore = chosen.length < items.length;
  return { items: chosen, hasMore, cappedBy: hasMore ? 'limit' : null };
}

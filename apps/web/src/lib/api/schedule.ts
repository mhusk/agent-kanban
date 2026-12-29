import { CardSchema, type Card } from '@agent-kanban/shared';
import { ApiError, apiRequest, type AccessTokenProvider } from './client.js';

export interface RecurringScheduleEntry {
  card: Card;
  nextOccurrences: string[];
  cadence: string;
  cadenceLabel?: string;
  effectiveLeadDays: number;
}

export interface RecurringSchedule {
  generatedAt: string;
  timezone: string;
  horizonDays: number;
  recurring: RecurringScheduleEntry[];
  deferredCards: Card[];
  followUpCards: Card[];
  checkBackCards: Card[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

export async function fetchRecurringSchedule(
  getAccessToken: AccessTokenProvider,
  horizonDays = 60,
  signal?: AbortSignal,
): Promise<RecurringSchedule> {
  const params = new URLSearchParams({ horizonDays: String(horizonDays) });
  const data = await apiRequest<unknown>(`/api/cards/recurring?${params.toString()}`, {
    getAccessToken,
    signal,
  });
  if (!data || typeof data !== 'object') {
    throw new ApiError(
      500,
      'INVALID_SCHEDULE_RESPONSE',
      'Recurring schedule response was not valid',
    );
  }
  const record = data as Record<string, unknown>;
  if (
    typeof record.generatedAt !== 'string' ||
    typeof record.timezone !== 'string' ||
    typeof record.horizonDays !== 'number' ||
    !Array.isArray(record.recurring) ||
    !Array.isArray(record.deferredCards) ||
    !Array.isArray(record.followUpCards)
  ) {
    throw new ApiError(
      500,
      'INVALID_SCHEDULE_RESPONSE',
      'Recurring schedule response was not valid',
    );
  }

  const recurring = record.recurring.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw new ApiError(
        500,
        'INVALID_SCHEDULE_RESPONSE',
        'Recurring schedule response was not valid',
      );
    }
    const row = entry as Record<string, unknown>;
    if (
      typeof row.cadence !== 'string' ||
      typeof row.effectiveLeadDays !== 'number' ||
      !Number.isFinite(row.effectiveLeadDays) ||
      !isStringArray(row.nextOccurrences)
    ) {
      throw new ApiError(
        500,
        'INVALID_SCHEDULE_RESPONSE',
        'Recurring schedule response was not valid',
      );
    }
    return {
      card: CardSchema.parse(row.card),
      nextOccurrences: row.nextOccurrences,
      cadence: row.cadence,
      ...(typeof row.cadenceLabel === 'string' ? { cadenceLabel: row.cadenceLabel } : {}),
      effectiveLeadDays: row.effectiveLeadDays,
    };
  });

  return {
    generatedAt: record.generatedAt,
    timezone: record.timezone,
    horizonDays: record.horizonDays,
    recurring,
    deferredCards: CardSchema.array().parse(record.deferredCards),
    followUpCards: CardSchema.array().parse(record.followUpCards),
    checkBackCards: Array.isArray(record.checkBackCards)
      ? CardSchema.array().parse(record.checkBackCards)
      : [],
  };
}

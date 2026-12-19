import { WeeklyAnalyticsResponseSchema, type WeeklyAnalyticsResponse } from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export interface WeeklyAnalyticsFilters {
  weeks?: number;
  weekStart?: string;
  assignedTo?: string;
  tag?: string;
}

export async function fetchWeeklyAnalytics(
  getAccessToken: AccessTokenProvider,
  filters: WeeklyAnalyticsFilters = {},
  signal?: AbortSignal,
): Promise<WeeklyAnalyticsResponse> {
  const params = new URLSearchParams();
  if (filters.weeks !== undefined) {
    params.set('weeks', String(filters.weeks));
  }
  if (filters.weekStart !== undefined) {
    params.set('weekStart', filters.weekStart);
  }
  if (filters.assignedTo !== undefined) {
    params.set('assignedTo', filters.assignedTo);
  }
  if (filters.tag !== undefined) {
    params.set('tag', filters.tag);
  }
  const qs = params.toString();
  const path = qs.length > 0 ? `/api/analytics/weekly?${qs}` : '/api/analytics/weekly';
  const data = await apiRequest<unknown>(path, { getAccessToken, signal });
  return WeeklyAnalyticsResponseSchema.parse(data);
}

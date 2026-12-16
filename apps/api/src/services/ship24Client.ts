import {
  readCreatedTrackerId,
  readShip24ErrorCode,
  readShip24ResultTrackings,
  type Ship24Snapshot,
} from '@agent-kanban/shared';

const SHIP24_API_BASE = 'https://api.ship24.com/public/v1';

export class Ship24RequestError extends Error {
  readonly status: number;
  readonly ship24Code: string | null;

  constructor(status: number, ship24Code: string | null) {
    const suffix = ship24Code === null ? '' : `, ${ship24Code}`;
    super(`Ship24 request failed (${status}${suffix})`);
    this.name = 'Ship24RequestError';
    this.status = status;
    this.ship24Code = ship24Code;
  }
}

export interface Ship24Client {
  createTracker(input: {
    trackingNumber: string;
    courierCode: string | null;
  }): Promise<{ trackerId: string }>;
  getTrackerResults(trackerId: string): Promise<Ship24Snapshot | null>;
}

export function createShip24Client(apiKey: string, fetchImpl: typeof fetch = fetch): Ship24Client {
  async function request(path: string, init: { method: string; body?: string }): Promise<unknown> {
    const response = await fetchImpl(`${SHIP24_API_BASE}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
      signal: AbortSignal.timeout(12_000),
    });
    const text = await response.text();
    let body: unknown = null;
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
    }
    if (!response.ok) {
      throw new Ship24RequestError(response.status, readShip24ErrorCode(body));
    }
    return body;
  }

  return {
    async createTracker(input) {
      const payload: { trackingNumber: string; courierCode?: string[] } = {
        trackingNumber: input.trackingNumber,
      };
      if (input.courierCode !== null) {
        payload.courierCode = [input.courierCode];
      }
      const body = await request('/trackers', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const trackerId = readCreatedTrackerId(body);
      if (trackerId === null) {
        throw new Ship24RequestError(201, 'missing_tracker_id');
      }
      return { trackerId };
    },
    async getTrackerResults(trackerId) {
      const body = await request(`/trackers/${encodeURIComponent(trackerId)}/results`, {
        method: 'GET',
      });
      return readShip24ResultTrackings(body)[0] ?? null;
    },
  };
}

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import { isDueSoon, isOverdue, type Ship24Snapshot } from '@agent-kanban/shared';
import { createApp } from '../app.js';
import { readConfig } from '../config.js';
import { runDailyJobs, runQuarterHourMaintenance } from '../index.js';
import {
  computeDueScanUpperBoundIso,
  DUE_SCAN_LOOKAHEAD_DAYS,
  runDueScanner,
} from '../jobs/dueScanner.js';

const TEST_WEBHOOK_SECRET = 'ship24-route-test-secret';

function createTestConfig() {
  return readConfig({
    AUTH_MODE: 'emulator',
    NODE_ENV: 'test',
    HOUSEHOLD_TIMEZONE: 'UTC',
  });
}

describe('consolidated scheduled job runners', () => {
  it('runs both quarter-hour tasks and isolates failures before rethrowing', async () => {
    const now = new Date('2026-12-23T12:00:00.000Z');
    const calls: string[] = [];
    const errors: Array<{ context: string; error: unknown }> = [];

    await runQuarterHourMaintenance(now, {
      scanDue: async (at) => {
        expect(at).toBe(now);
        calls.push('scanDue');
      },
      retryWebhooks: async (at) => {
        expect(at).toBe(now);
        calls.push('retryWebhooks');
      },
      logError: (context, error) => errors.push({ context, error }),
    });
    expect(calls).toEqual(['scanDue', 'retryWebhooks']);
    expect(errors).toEqual([]);

    calls.length = 0;
    const scanErr = new Error('scan exploded');
    await expect(
      runQuarterHourMaintenance(now, {
        scanDue: async () => {
          calls.push('scanDue');
          throw scanErr;
        },
        retryWebhooks: async () => {
          calls.push('retryWebhooks');
        },
        logError: (context, error) => errors.push({ context, error }),
      }),
    ).rejects.toBe(scanErr);
    expect(calls).toEqual(['scanDue', 'retryWebhooks']);
    expect(errors).toEqual([{ context: 'Due card scan failed', error: scanErr }]);

    calls.length = 0;
    errors.length = 0;
    const retryErr = new Error('retry exploded');
    await expect(
      runQuarterHourMaintenance(now, {
        scanDue: async () => {
          calls.push('scanDue');
        },
        retryWebhooks: async () => {
          calls.push('retryWebhooks');
          throw retryErr;
        },
        logError: (context, error) => errors.push({ context, error }),
      }),
    ).rejects.toBe(retryErr);
    expect(calls).toEqual(['scanDue', 'retryWebhooks']);
    expect(errors).toEqual([{ context: 'Webhook retry sweep failed', error: retryErr }]);
  });

  it('runs both daily jobs and isolates failures before rethrowing', async () => {
    const now = new Date('2026-12-23T08:00:00.000Z');
    const calls: string[] = [];
    const errors: Array<{ context: string; error: unknown }> = [];

    await runDailyJobs(now, {
      runMaintenance: async (at) => {
        expect(at).toBe(now);
        calls.push('maintenance');
      },
      pollShip24: async (at) => {
        expect(at).toBe(now);
        calls.push('pollShip24');
      },
      logError: (context, error) => errors.push({ context, error }),
    });
    expect(calls).toEqual(['maintenance', 'pollShip24']);
    expect(errors).toEqual([]);

    calls.length = 0;
    const maintenanceErr = new Error('maintenance exploded');
    await expect(
      runDailyJobs(now, {
        runMaintenance: async () => {
          calls.push('maintenance');
          throw maintenanceErr;
        },
        pollShip24: async () => {
          calls.push('pollShip24');
        },
        logError: (context, error) => errors.push({ context, error }),
      }),
    ).rejects.toBe(maintenanceErr);
    expect(calls).toEqual(['maintenance', 'pollShip24']);
    expect(errors).toEqual([{ context: 'Daily maintenance failed', error: maintenanceErr }]);

    calls.length = 0;
    errors.length = 0;
    const pollErr = new Error('ship24 exploded');
    await expect(
      runDailyJobs(now, {
        runMaintenance: async () => {
          calls.push('maintenance');
        },
        pollShip24: async () => {
          calls.push('pollShip24');
          throw pollErr;
        },
        logError: (context, error) => errors.push({ context, error }),
      }),
    ).rejects.toBe(pollErr);
    expect(calls).toEqual(['maintenance', 'pollShip24']);
    expect(errors).toEqual([{ context: 'Ship24 poll failed', error: pollErr }]);
  });
});

describe('POST /webhooks/ship24 mounted on Express app', () => {
  it('enforces bearer secret and applies snapshots without user auth middleware', async () => {
    const applied: Ship24Snapshot[] = [];
    const app = createApp(createTestConfig(), {
      ship24Webhook: {
        readSecret: () => TEST_WEBHOOK_SECRET,
        apply: async (snapshot) => {
          applied.push(snapshot);
        },
      },
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/webhooks/ship24`;

    try {
      const missingRes = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(missingRes.status).toBe(401);
      expect(applied).toHaveLength(0);

      const wrongRes = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer wrong-secret',
        },
        body: JSON.stringify({}),
      });
      expect(wrongRes.status).toBe(401);
      expect(applied).toHaveLength(0);

      const okRes = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TEST_WEBHOOK_SECRET}`,
        },
        body: JSON.stringify({
          trackings: [
            {
              tracker: { trackerId: 'tracker-9', trackingNumber: '1Z999AA10123456784' },
              shipment: {
                statusMilestone: 'in_transit',
                delivery: { estimatedDeliveryDate: '2026-12-26T18:00:00' },
              },
              events: [],
            },
          ],
        }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ received: true });
      expect(applied).toHaveLength(1);
      expect(applied[0]?.trackingNumber).toBe('1Z999AA10123456784');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});

describe('bounded due scanner lookahead', () => {
  it('covers due-soon and overdue cards across extreme timezones and offsets', () => {
    expect(DUE_SCAN_LOOKAHEAD_DAYS).toBe(4);
    const now = new Date('2026-12-23T12:00:00.000Z');
    const upperBound = computeDueScanUpperBoundIso(now);
    expect(upperBound).toBe('2026-12-27T12:00:00.000Z');

    const zones = ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/New_York', 'UTC'];
    const candidates = [
      { due: '2026-12-25', dueHasTime: false },
      { due: '2026-12-26', dueHasTime: false },
      { due: '2026-12-26T00:00:00.000Z', dueHasTime: false },
      { due: '2026-12-26T23:59:59+14:00', dueHasTime: true },
      { due: '2026-12-27T00:00:00+14:00', dueHasTime: true },
      { due: '2026-12-27T12:00:00.000Z', dueHasTime: true },
      { due: '2026-12-28', dueHasTime: false },
    ];

    for (const tz of zones) {
      for (const candidate of candidates) {
        const needsNotification = isOverdue(candidate, now, tz) || isDueSoon(candidate, now, tz);
        if (needsNotification) {
          expect(candidate.due <= upperBound).toBe(true);
        }
      }
    }
  });

  it('applies due upper bound filter in Firestore query and skips far-future cards', async () => {
    const now = new Date('2026-12-23T12:00:00.000Z');
    const expectedUpperBound = computeDueScanUpperBoundIso(now);
    const filtersByCall: Array<Array<[string, string, unknown]>> = [];

    const farFutureDoc = {
      id: 'card-future',
      data: () => ({
        title: 'Far future card',
        description: '',
        status: 'todo',
        tags: [],
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        visibleToUserIds: ['user-alex'],
        priorityScore: null,
        priorityReason: null,
        due: '2027-01-15',
        dueFirm: false,
        dueHasTime: false,
        recurrence: null,
        archived: false,
        enteredStatusAt: now.toISOString(),
        lastTouchedAt: now.toISOString(),
        createdBy: 'user-alex',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        searchTokens: [],
        trelloUrl: null,
        trelloShortLink: null,
        dueSoonNotifiedAt: null,
        overdueNotifiedAt: null,
      }),
    };

    const fakeDb = {
      collection: vi.fn(() => {
        const filters: Array<[string, string, unknown]> = [];
        const query = {
          where: vi.fn((field: string, op: string, value: unknown) => {
            filters.push([field, op, value]);
            return query;
          }),
          get: vi.fn(async () => {
            filtersByCall.push(filters);
            const hasDueFilter = filters.some(([field]) => field === 'due');
            if (!hasDueFilter) {
              return { docs: [] };
            }
            const upper = filters.find(([field, op]) => field === 'due' && op === '<=')?.[2];
            const docs = [farFutureDoc].filter((doc) => {
              const due = doc.data().due;
              return typeof upper === 'string' ? due <= upper : true;
            });
            return { docs };
          }),
        };
        return query;
      }),
    } as unknown as Firestore;

    const result = await runDueScanner(now, 'UTC', { db: fakeDb });
    expect(result.scanned).toBe(0);
    const dueQueryFilters = filtersByCall.find((call) => call.some(([field]) => field === 'due'));
    expect(dueQueryFilters).toEqual([
      ['archived', '==', false],
      ['status', 'in', ['todo', 'doing', 'blocked']],
      ['overdueNotifiedAt', '==', null],
      ['due', '>', ''],
      ['due', '<=', expectedUpperBound],
    ]);
    const checkBackQueryFilters = filtersByCall.find((call) =>
      call.some(([field]) => field === 'checkBackAt'),
    );
    expect(checkBackQueryFilters).toEqual([
      ['archived', '==', false],
      ['status', 'in', ['todo', 'doing', 'blocked']],
      ['checkBackNotifiedAt', '==', null],
      ['checkBackAt', '>', ''],
      ['checkBackAt', '<=', now.toISOString()],
    ]);
  });

  it('skips done and already-notified checkBackAt cards in memory before opening transactions', async () => {
    const now = new Date('2026-12-23T12:00:00.000Z');
    const pastCheckBack = '2026-12-22T12:00:00.000Z';
    const baseCard = {
      title: 'Check-back card',
      description: '',
      tags: [],
      assignedUserIds: ['user-alex'],
      awareUserIds: [],
      visibleToUserIds: ['user-alex'],
      priorityScore: null,
      priorityReason: null,
      due: null,
      dueFirm: false,
      dueHasTime: false,
      recurrence: null,
      archived: false,
      enteredStatusAt: now.toISOString(),
      lastTouchedAt: now.toISOString(),
      createdBy: 'user-alex',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      searchTokens: [],
      trelloUrl: null,
      trelloShortLink: null,
      dueSoonNotifiedAt: null,
      overdueNotifiedAt: null,
      checkBackAt: pastCheckBack,
    };

    const staleCheckBackDocs = [
      {
        id: 'card-done-checkback',
        data: () => ({
          ...baseCard,
          status: 'done',
          checkBackNotifiedAt: null,
        }),
      },
      {
        id: 'card-notified-checkback',
        data: () => ({
          ...baseCard,
          status: 'blocked',
          checkBackNotifiedAt: '2026-12-22T12:15:00.000Z',
        }),
      },
    ];

    const runTransaction = vi.fn();
    const fakeDb = {
      collection: vi.fn(() => {
        const filters: Array<[string, string, unknown]> = [];
        const query = {
          where: vi.fn((field: string, op: string, value: unknown) => {
            filters.push([field, op, value]);
            return query;
          }),
          get: vi.fn(async () => {
            const isCheckBack = filters.some(([field]) => field === 'checkBackAt');
            return { docs: isCheckBack ? staleCheckBackDocs : [] };
          }),
        };
        return query;
      }),
      runTransaction,
    } as unknown as Firestore;

    const result = await runDueScanner(now, 'UTC', { db: fakeDb });
    expect(result.checkBackDueEmitted).toBe(0);
    expect(runTransaction).not.toHaveBeenCalled();
  });
});

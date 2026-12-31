import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import {
  backfillNotificationFlags,
  computeBackfillNotificationFlagsUpdate,
  parseBackfillArgs,
} from '../backfill-notification-flags.js';

describe('backfill-notification-flags', () => {
  it('computes explicit null patches for missing or undefined notification flags', () => {
    expect(computeBackfillNotificationFlagsUpdate({})).toEqual({
      overdueNotifiedAt: null,
      checkBackNotifiedAt: null,
    });
    expect(
      computeBackfillNotificationFlagsUpdate({
        overdueNotifiedAt: undefined,
        checkBackNotifiedAt: null,
      }),
    ).toEqual({
      overdueNotifiedAt: null,
    });
    expect(
      computeBackfillNotificationFlagsUpdate({
        overdueNotifiedAt: '2026-12-01T12:00:00.000Z',
      }),
    ).toEqual({
      checkBackNotifiedAt: null,
    });
  });

  it('skips cards that already store explicit null or ISO timestamp values', () => {
    expect(
      computeBackfillNotificationFlagsUpdate({
        overdueNotifiedAt: null,
        checkBackNotifiedAt: null,
      }),
    ).toBeNull();
    expect(
      computeBackfillNotificationFlagsUpdate({
        overdueNotifiedAt: '2026-12-01T12:00:00.000Z',
        checkBackNotifiedAt: '2026-12-02T12:00:00.000Z',
      }),
    ).toBeNull();
  });

  it('defaults to dry-run unless --apply is passed', () => {
    expect(parseBackfillArgs([], {})).toEqual({
      apply: false,
      projectId: undefined,
      help: false,
    });
    expect(parseBackfillArgs(['--apply', '--project', 'demo-agent-kanban'], {})).toEqual({
      apply: true,
      projectId: 'demo-agent-kanban',
      help: false,
    });
  });

  it('supports dry-run and idempotent apply against stored documents', async () => {
    const store = new Map<string, Record<string, unknown>>([
      ['card-legacy', { title: 'Legacy card' }],
      ['card-partial', { title: 'Partial card', overdueNotifiedAt: '2026-12-01T00:00:00.000Z' }],
      ['card-clean', { title: 'Clean card', overdueNotifiedAt: null, checkBackNotifiedAt: null }],
    ]);

    const fakeDb = {
      collection: vi.fn(() => ({
        get: vi.fn(async () => ({
          size: store.size,
          docs: [...store.entries()].map(([id, data]) => ({
            id,
            ref: { id },
            data: () => ({ ...data }),
          })),
        })),
      })),
      batch: vi.fn(() => {
        const pending: Array<{ id: string; patch: Record<string, unknown> }> = [];
        return {
          update: vi.fn((ref: { id: string }, patch: Record<string, unknown>) => {
            pending.push({ id: ref.id, patch });
          }),
          commit: vi.fn(async () => {
            for (const item of pending) {
              const current = store.get(item.id) ?? {};
              store.set(item.id, { ...current, ...item.patch });
            }
          }),
        };
      }),
    } as unknown as Firestore;

    const logs: string[] = [];
    const dryRun = await backfillNotificationFlags(fakeDb, {
      apply: false,
      log: (line) => logs.push(line),
    });
    expect(dryRun).toEqual({ scanned: 3, matched: 2, updated: 0 });
    expect(store.get('card-legacy')).toEqual({ title: 'Legacy card' });

    const applied = await backfillNotificationFlags(fakeDb, {
      apply: true,
      log: (line) => logs.push(line),
    });
    expect(applied).toEqual({ scanned: 3, matched: 2, updated: 2 });
    expect(store.get('card-legacy')).toEqual({
      title: 'Legacy card',
      overdueNotifiedAt: null,
      checkBackNotifiedAt: null,
    });
    expect(store.get('card-partial')).toEqual({
      title: 'Partial card',
      overdueNotifiedAt: '2026-12-01T00:00:00.000Z',
      checkBackNotifiedAt: null,
    });

    // Idempotent second run matches and updates nothing
    const secondRun = await backfillNotificationFlags(fakeDb, {
      apply: true,
      log: (line) => logs.push(line),
    });
    expect(secondRun).toEqual({ scanned: 3, matched: 0, updated: 0 });
  });
});

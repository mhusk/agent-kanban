import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Event, Subscription } from '@agent-kanban/shared';
import {
  computeHmacSignature,
  computeNextRetryIso,
  isOwnedConnectionMentionWake,
  matchesSubscription,
  RETRY_BACKOFF_MINUTES,
  subscriptionReceivesEvent,
  WEBHOOK_RETRY_SCHEDULE,
  WEBHOOK_RETRY_SWEEP_MINUTES,
} from '../services/webhookDispatcher.js';

const BASE_EVENT: Event = {
  id: 'evt-1',
  type: 'card.commented',
  cardId: 'card-1',
  visibleToUserIds: ['user-alex'],
  actor: {
    actorType: 'human',
    actorId: 'user-alex',
    agentName: null,
    platform: null,
  },
  note: null,
  payload: {
    status: 'todo',
    tags: ['groceries', 'urgent'],
    assignedUserIds: ['user-alex'],
    mentions: ['user-sam'],
  },
  createdAt: '2026-06-01T12:00:00.000Z',
  deliveries: {},
};

const BASE_SUB: Pick<Subscription, 'active' | 'ownerUserId' | 'filters'> = {
  active: true,
  ownerUserId: 'user-alex',
  filters: {
    eventTypes: ['card.commented', 'card.created'],
  },
};

describe('Webhook filter matcher & HMAC signing', () => {
  it('matches active visible subscriptions and filters cleanly on tags, statuses, assignees, mentions', () => {
    expect(matchesSubscription(BASE_EVENT, BASE_SUB)).toBe(true);

    expect(matchesSubscription(BASE_EVENT, { ...BASE_SUB, active: false })).toBe(false);
    expect(matchesSubscription(BASE_EVENT, { ...BASE_SUB, ownerUserId: 'user-sam' })).toBe(false);
    expect(
      matchesSubscription(
        { ...BASE_EVENT, actor: { ...BASE_EVENT.actor, actorType: 'agent' } },
        BASE_SUB,
      ),
    ).toBe(false);

    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.completed'] },
      }),
    ).toBe(false);

    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], tags: ['urgent'] },
      }),
    ).toBe(true);
    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], tags: ['finance'] },
      }),
    ).toBe(false);

    const mixedCaseEvent: Event = {
      ...BASE_EVENT,
      payload: { ...BASE_EVENT.payload, tags: ['Groceries', 'Urgent'] },
    };
    expect(
      matchesSubscription(mixedCaseEvent, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], tags: ['groceries'] },
      }),
    ).toBe(true);
    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], tags: ['URGENT'] },
      }),
    ).toBe(true);
    expect(
      matchesSubscription(mixedCaseEvent, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], tags: ['finance'] },
      }),
    ).toBe(false);

    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], statuses: ['todo', 'blocked'] },
      }),
    ).toBe(true);
    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], statuses: ['done'] },
      }),
    ).toBe(false);

    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], assignedUserIds: ['user-alex'] },
      }),
    ).toBe(true);
    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], assignedUserIds: ['user-sam'] },
      }),
    ).toBe(false);

    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], mentionedUserIds: ['user-sam'] },
      }),
    ).toBe(true);
    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], mentionedUserIds: ['user-alex'] },
      }),
    ).toBe(false);
  });

  it('matches cards.bulk_updated on tags, statuses, and assignedUserIds arrays', () => {
    const bulkEvent: Event = {
      ...BASE_EVENT,
      type: 'cards.bulk_updated',
      cardId: null,
      visibleToUserIds: ['user-alex', 'user-sam'],
      payload: {
        cardIds: ['card-1', 'card-2'],
        count: 2,
        tags: ['Groceries', 'Urgent'],
        statuses: ['todo', 'doing'],
        assignedUserIds: ['user-alex', 'user-sam'],
        actionSummary: 'updated',
        rescoreRequested: true,
      },
    };

    expect(
      matchesSubscription(bulkEvent, {
        ...BASE_SUB,
        ownerUserId: 'user-sam',
        filters: {
          eventTypes: ['cards.bulk_updated'],
          tags: ['groceries'],
          statuses: ['doing'],
          assignedUserIds: ['user-sam'],
        },
      }),
    ).toBe(true);

    expect(
      matchesSubscription(bulkEvent, {
        ...BASE_SUB,
        filters: { eventTypes: ['cards.bulk_updated'], statuses: ['done'] },
      }),
    ).toBe(false);

    expect(
      matchesSubscription(bulkEvent, {
        ...BASE_SUB,
        filters: { eventTypes: ['cards.bulk_updated'], tags: ['finance'] },
      }),
    ).toBe(false);

    expect(
      matchesSubscription(bulkEvent, {
        ...BASE_SUB,
        ownerUserId: 'user-sam',
        filters: { eventTypes: ['cards.bulk_updated'], assignedUserIds: ['user-other'] },
      }),
    ).toBe(false);
  });

  it('filters card.commented on mentionedConnectionIds and wakes the owning subscription', () => {
    const mentionedEvent: Event = {
      ...BASE_EVENT,
      payload: {
        ...BASE_EVENT.payload,
        title: 'Library books',
        commentId: 'cmt-1',
        text: 'Please handle @grok',
        mentionedAgentConnectionIds: ['conn-grok'],
      },
    };

    expect(
      matchesSubscription(mentionedEvent, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], mentionedConnectionIds: ['conn-grok'] },
      }),
    ).toBe(true);
    expect(
      matchesSubscription(mentionedEvent, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.commented'], mentionedConnectionIds: ['conn-other'] },
      }),
    ).toBe(false);
    expect(matchesSubscription(mentionedEvent, BASE_SUB)).toBe(true);
    expect(
      matchesSubscription(BASE_EVENT, {
        ...BASE_SUB,
        filters: { eventTypes: ['card.created'], mentionedConnectionIds: ['conn-grok'] },
      }),
    ).toBe(false);

    const ownedDueSoon = {
      ...BASE_SUB,
      connectionId: 'conn-grok',
      filters: { eventTypes: ['card.due_soon' as const] },
    };
    expect(matchesSubscription(mentionedEvent, ownedDueSoon)).toBe(false);
    expect(isOwnedConnectionMentionWake(mentionedEvent, ownedDueSoon)).toBe(true);
    expect(subscriptionReceivesEvent(mentionedEvent, ownedDueSoon)).toBe(true);
    expect(
      subscriptionReceivesEvent(mentionedEvent, { ...ownedDueSoon, connectionId: 'conn-other' }),
    ).toBe(false);
    expect(subscriptionReceivesEvent(mentionedEvent, { ...ownedDueSoon, connectionId: null })).toBe(
      false,
    );
    expect(
      isOwnedConnectionMentionWake(
        { ...mentionedEvent, actor: { ...mentionedEvent.actor, actorType: 'agent' } },
        ownedDueSoon,
      ),
    ).toBe(false);
  });

  it('computes t=<ts>,v1=<hex> HMAC-SHA256 signatures deterministically', () => {
    const secret = 'test-hmac-secret-value';
    const ts = '1780315200';
    const body = '{"id":"evt-1"}';
    const sig = computeHmacSignature(secret, ts, body);
    const expected = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    expect(sig).toBe(`t=${ts},v1=${expected}`);
  });
});

describe('webhook retry sweep', () => {
  it('runs every 15 minutes inside scanDueCards and removes separate scheduled/webhook functions', () => {
    expect(RETRY_BACKOFF_MINUTES).toEqual([1, 5, 15, 60]);
    expect(WEBHOOK_RETRY_SWEEP_MINUTES).toBe(15);
    expect(WEBHOOK_RETRY_SCHEDULE).toBe('every 15 minutes');

    const failedAt = new Date('2026-06-01T12:00:00.000Z');
    expect(computeNextRetryIso(1, failedAt)).toBe('2026-06-01T12:01:00.000Z');

    const indexPath = fileURLToPath(new URL('../index.ts', import.meta.url));
    const indexSource = readFileSync(indexPath, 'utf8');
    expect(indexSource).toContain('schedule: WEBHOOK_RETRY_SCHEDULE');
    expect(indexSource).toContain("cpu: 'gcf_gen1'");
    expect(indexSource).not.toContain('export const retryWebhooks');
    expect(indexSource).not.toContain('export const pollShip24');
    expect(indexSource).not.toContain('export const ship24Webhook');
    expect(indexSource).not.toContain('every 1 minutes');
    expect(indexSource).not.toContain('every 5 minutes');
  });
});

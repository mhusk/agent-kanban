import { describe, expect, it } from 'vitest';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  ActivitySchema,
  ActorTypeSchema,
  AgentConnectionSchema,
  ArchiveCardInputSchema,
  AttachmentSchema,
  BulkCardUpdateSchema,
  BulkCompleteCardsSchema,
  CardSchema,
  CardStatusSchema,
  ChangeCardStatusInputSchema,
  ChecklistItemSchema,
  ChecklistSchema,
  CreateChecklistItemInputSchema,
  CommentSchema,
  CreateAgentConnectionSchema,
  CreateCardInputSchema,
  CreateCommentInputSchema,
  CreatePushSubscriptionInputSchema,
  CreateSubscriptionEmulatorSchema,
  CreateSubscriptionSchema,
  CreateUserInputSchema,
  DeletePushSubscriptionInputSchema,
  EventSchema,
  EventTypeSchema,
  LinkAttachmentSchema,
  MAX_ATTACHMENT_SIZE_BYTES,
  McpBulkCardUpdateItemSchema,
  PushConfigResponseSchema,
  RecurrenceSchema,
  RenameTagInputSchema,
  ReorderChecklistItemsInputSchema,
  RescoreCardInputSchema,
  SearchCardsQuerySchema,
  SubscriptionFiltersSchema,
  normalizeTag,
  normalizeTags,
  SubscriptionEmulatorSchema,
  SubscriptionSchema,
  UpdateAgentConnectionSchema,
  UpdateCardInputSchema,
  UpdateChecklistInputSchema,
  UpdateChecklistItemInputSchema,
  UpdateSubscriptionSchema,
  UploadUrlRequestSchema,
  UserSchema,
} from '../index.js';

const NOW = '2026-05-01T14:30:00.000Z';

describe('User schemas', () => {
  it('accepts valid users and normalizes email/handle on create input', () => {
    const user = UserSchema.parse({
      id: 'user_alex',
      workosUserId: 'workos_01',
      email: 'Alex@example.test',
      displayName: 'Alex Rivera',
      handle: 'alex',
      role: 'admin',
      createdAt: NOW,
    });
    expect(user.email).toBe('alex@example.test');
    expect(user.role).toBe('admin');

    const input = CreateUserInputSchema.parse({
      email: '  Sam@Example.Test ',
      displayName: 'Sam Rivera',
      handle: '@Sam_R',
    });
    expect(input).toEqual({
      email: 'sam@example.test',
      displayName: 'Sam Rivera',
      handle: 'sam_r',
      role: 'member',
    });
  });

  it('rejects invalid email, handle, and role', () => {
    expect(
      CreateUserInputSchema.safeParse({
        email: 'not-an-email',
        displayName: 'Alex Rivera',
        handle: 'alex',
      }).success,
    ).toBe(false);

    expect(
      CreateUserInputSchema.safeParse({
        email: 'alex@example.test',
        displayName: 'Alex Rivera',
        handle: 'bad handle!',
      }).success,
    ).toBe(false);

    expect(
      UserSchema.safeParse({
        id: 'user_alex',
        workosUserId: null,
        email: 'alex@example.test',
        displayName: 'Alex Rivera',
        handle: 'alex',
        role: 'owner',
        createdAt: NOW,
      }).success,
    ).toBe(false);
  });
});

describe('Card, Checklist, Link, Recurrence & Bulk schemas', () => {
  const validCard = {
    id: 'card_01',
    title: 'Replace HVAC air filter',
    description: 'Order MERV-11 20x25x1 filter and swap in hallway return.',
    status: 'todo' as const,
    tags: ['home', 'maintenance'],
    assignedUserIds: ['user_alex'],
    awareUserIds: ['user_sam'],
    visibleToUserIds: ['user_alex', 'user_sam'],
    priorityScore: 72,
    priorityReason: 'Filter is due for quarterly replacement this week.',
    due: '2026-05-09T23:59:59.000Z',
    dueFirm: false,
    dueHasTime: false,
    recurrence: {
      type: 'interval_after_completion' as const,
      every: 90,
      unit: 'days' as const,
      timezone: 'America/New_York',
    },
    links: [
      {
        id: 'link_01',
        url: 'https://example.test/filters',
        label: 'Filter specs',
        createdAt: NOW,
      },
    ],
    checklists: [
      {
        id: 'chk_01',
        title: 'Steps',
        items: [
          { id: 'item_01', text: 'Turn off blower', checked: true },
          { id: 'item_02', text: 'Install new filter', checked: false },
        ],
      },
    ],
    archived: false,
    enteredStatusAt: NOW,
    lastTouchedAt: NOW,
    createdBy: 'user_alex',
    createdAt: NOW,
    updatedAt: NOW,
    searchTokens: ['replace', 'hvac', 'air', 'filter'],
    trelloUrl: 'https://trello.com/c/AbCd1234/legacy-card',
    trelloShortLink: 'AbCd1234',
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
  };

  it('accepts valid card, statuses, checklists, links, and recurrences', () => {
    const parsed = CardSchema.parse(validCard);
    expect(parsed.title).toBe('Replace HVAC air filter');
    expect(parsed.priorityEscalation).toBe('auto');
    expect(parsed.priorityEscalatedNotifiedAt).toBeNull();

    for (const status of ['todo', 'doing', 'blocked', 'done']) {
      expect(CardStatusSchema.parse(status)).toBe(status);
    }

    expect(ChecklistItemSchema.parse({ id: 'i1', text: 'Milk' }).checked).toBe(false);
    expect(ChecklistItemSchema.parse({ id: 'i1', text: 'Milk' }).declined).toBe(false);
    expect(ChecklistItemSchema.parse({ id: 'i1', text: 'Milk' }).due).toBeNull();
    expect(
      ChecklistItemSchema.safeParse({ id: 'i1', text: 'Alex', checked: true, declined: true })
        .success,
    ).toBe(false);
    expect(
      CreateChecklistItemInputSchema.safeParse({ text: 'Alex', checked: true, declined: true })
        .success,
    ).toBe(false);
    expect(UpdateChecklistItemInputSchema.safeParse({ declined: true }).success).toBe(true);
    expect(
      UpdateChecklistItemInputSchema.safeParse({ checked: true, declined: true }).success,
    ).toBe(false);
    expect(
      UpdateChecklistInputSchema.safeParse({
        items: [{ text: 'Alex', checked: true, declined: true }],
      }).success,
    ).toBe(false);
    expect(
      CreateCardInputSchema.safeParse({
        title: 'Saturday guests',
        checklists: [{ title: 'Coming', items: [{ text: 'Alex', checked: true, declined: true }] }],
      }).success,
    ).toBe(false);
    expect(ChecklistSchema.parse({ id: 'c1', title: 'Groceries' }).items).toEqual([]);
    expect(LinkAttachmentSchema.parse({ id: 'l1', url: 'https://example.test' }).url).toBe(
      'https://example.test',
    );

    expect(
      RecurrenceSchema.parse({
        type: 'cron',
        expression: '0 7 * * 6',
        timezone: 'America/New_York',
      }),
    ).toEqual({
      type: 'cron',
      expression: '0 7 * * 6',
      timezone: 'America/New_York',
    });

    for (const unit of ['days', 'weeks', 'months'] as const) {
      const parsed = RecurrenceSchema.parse({
        type: 'interval_after_completion',
        every: 2,
        unit,
        timezone: 'UTC',
      });
      expect(parsed).toEqual({
        type: 'interval_after_completion',
        every: 2,
        unit,
        timezone: 'UTC',
      });
    }
  });

  it('applies defaults on CreateCardInputSchema and validates UpdateCardInputSchema', () => {
    const created = CreateCardInputSchema.parse({
      title: '  Book dental cleaning  ',
      note: 'Created from weekly review',
    });
    expect(created.title).toBe('Book dental cleaning');
    expect(created.status).toBe('todo');
    expect(created.priorityScore).toBeNull();
    expect(created.priorityBaseScore).toBeUndefined();
    expect(created.priorityEscalation).toBeUndefined();
    expect(created.due).toBeNull();
    expect(created.dueFirm).toBe(false);
    expect(created.dueHasTime).toBe(false);
    expect(created.recurrence).toBeNull();

    const updated = UpdateCardInputSchema.parse({
      priorityScore: 0,
      ifUpdatedAt: NOW,
      note: 'Deprioritized after call',
    });
    expect(updated.priorityScore).toBe(0);
    expect(UpdateCardInputSchema.parse({ priorityScore: 100 }).priorityScore).toBe(100);
    expect(UpdateCardInputSchema.parse({ priorityScore: null }).priorityScore).toBeNull();
    expect(
      UpdateCardInputSchema.parse({
        links: [{ url: 'https://example.test/doc', label: 'Ref' }],
      }).links,
    ).toEqual([{ url: 'https://example.test/doc', label: 'Ref' }]);
    expect(UpdateCardInputSchema.safeParse({ prioriyScore: 50 }).success).toBe(false);
    expect(
      UpdateCardInputSchema.safeParse({
        priorityEscalatedNotifiedAt: '2026-06-01T12:00:00.000Z',
      }).success,
    ).toBe(false);
    expect(
      UpdateCardInputSchema.parse({
        priorityScore: 80,
        priorityBaseScore: 30,
        priorityEscalation: 'locked',
      }),
    ).toMatchObject({
      priorityScore: 80,
      priorityBaseScore: 30,
      priorityEscalation: 'locked',
    });
    const createdWithBase = CreateCardInputSchema.parse({
      title: 'Floor from the read model',
      priorityScore: 80,
      priorityBaseScore: 30,
      priorityEscalation: 'locked',
      priorityEscalatedNotifiedAt: '2026-06-01T12:00:00.000Z',
    });
    expect(createdWithBase.priorityBaseScore).toBe(30);
    expect(createdWithBase.priorityEscalation).toBe('locked');
    expect('priorityEscalatedNotifiedAt' in createdWithBase).toBe(false);

    expect(SearchCardsQuerySchema.parse({ q: 'hvac' })).toEqual({ q: 'hvac', archived: 'false' });
    expect(SearchCardsQuerySchema.parse({ q: 'hvac', cursor: 'next-page' })).toEqual({
      q: 'hvac',
      archived: 'false',
      cursor: 'next-page',
    });
    expect(SearchCardsQuerySchema.parse({ query: 'hvac' })).toEqual({
      q: 'hvac',
      archived: 'false',
    });
    expect(SearchCardsQuerySchema.parse({ q: 'hvac', query: 'hvac' }).q).toBe('hvac');
    expect(SearchCardsQuerySchema.safeParse({ q: 'hvac', query: 'plumbing' }).success).toBe(false);
    expect(SearchCardsQuerySchema.safeParse({}).success).toBe(false);

    const waitingCreated = CreateCardInputSchema.parse({
      title: 'Waiting on clinic',
      status: 'blocked',
      waitingOn: '  Clinic callback  ',
      checkBackAt: '2026-12-01',
    });
    expect(waitingCreated.waitingOn).toEqual({ person: 'Clinic callback', reason: null });
    expect(waitingCreated.checkBackAt).toBe('2026-12-01');
    expect(UpdateCardInputSchema.parse({ waitingOn: '   ' }).waitingOn).toBeNull();
    expect(
      CreateCardInputSchema.parse({
        title: 'Waiting object test',
        waitingOn: { person: 'External vendor', reason: 'Quote confirmation' },
      }).waitingOn,
    ).toEqual({ person: 'External vendor', reason: 'Quote confirmation' });
    expect(
      UpdateCardInputSchema.parse({
        waitingOn: { person: 'Inspector' },
      }).waitingOn,
    ).toEqual({ person: 'Inspector', reason: null });
    expect(
      UpdateCardInputSchema.parse({
        waitingOn: { person: 'Inspector', reason: null },
      }).waitingOn,
    ).toEqual({ person: 'Inspector', reason: null });
    expect(
      UpdateCardInputSchema.parse({
        waitingOn: 'External vendor — Quote confirmation',
      }).waitingOn,
    ).toEqual({ person: 'External vendor', reason: 'Quote confirmation' });
    expect(UpdateCardInputSchema.parse({ waitingOn: null }).waitingOn).toBeNull();
    expect(
      UpdateCardInputSchema.safeParse({
        waitingOn: { person: '', reason: 'No person' },
      }).success,
    ).toBe(false);
    expect(
      UpdateCardInputSchema.safeParse({
        waitingOn: { person: 'Inspector', extra: 'nope' },
      }).success,
    ).toBe(false);

    const statusChange = ChangeCardStatusInputSchema.parse({
      status: 'doing',
      ifUpdatedAt: NOW,
      note: 'Picking this up now',
    });
    expect(statusChange).toEqual({
      status: 'doing',
      ifUpdatedAt: NOW,
      note: 'Picking this up now',
    });
    expect(ChangeCardStatusInputSchema.safeParse({ status: 'paused' }).success).toBe(false);

    expect(ArchiveCardInputSchema.parse({})).toEqual({ archived: true });
    expect(
      ArchiveCardInputSchema.parse({
        archived: false,
        ifUpdatedAt: NOW,
        note: 'Restoring card',
      }),
    ).toEqual({
      archived: false,
      ifUpdatedAt: NOW,
      note: 'Restoring card',
    });
  });

  it('rejects empty card title, out-of-range priorityScore, and invalid recurrence', () => {
    expect(CreateCardInputSchema.safeParse({ title: '' }).success).toBe(false);
    expect(CreateCardInputSchema.safeParse({ title: '   ' }).success).toBe(false);
    expect(CardSchema.safeParse({ ...validCard, title: '' }).success).toBe(false);

    expect(CardSchema.safeParse({ ...validCard, priorityScore: -1 }).success).toBe(false);
    expect(CardSchema.safeParse({ ...validCard, priorityScore: 101 }).success).toBe(false);
    expect(UpdateCardInputSchema.safeParse({ priorityScore: -0.1 }).success).toBe(false);
    expect(UpdateCardInputSchema.safeParse({ priorityScore: 100.5 }).success).toBe(false);

    expect(
      RecurrenceSchema.safeParse({
        type: 'interval_after_completion',
        every: 1,
        unit: 'hours',
      }).success,
    ).toBe(false);

    expect(
      RecurrenceSchema.safeParse({
        type: 'interval_after_completion',
        every: 0,
        unit: 'days',
      }).success,
    ).toBe(false);

    expect(
      RecurrenceSchema.safeParse({
        type: 'cron',
        expression: '0 7 * *', // only 4 fields
      }).success,
    ).toBe(false);

    expect(
      RecurrenceSchema.safeParse({
        type: 'cron',
        expression: '0 0 7 * * 6', // 6 fields
      }).success,
    ).toBe(false);

    expect(
      RecurrenceSchema.safeParse({
        type: 'cron',
        expression: '0 7 * * 6',
        timezone: 'Mars/Olympus',
      }).success,
    ).toBe(false);

    expect(
      LinkAttachmentSchema.safeParse({
        id: 'l1',
        url: 'javascript:alert(1)',
      }).success,
    ).toBe(false);
  });

  it('validates bulk card updates including priority fields', () => {
    const bulkPriority = BulkCardUpdateSchema.parse({
      updates: [
        { cardId: 'card_01', priorityScore: 95, priorityReason: 'Due tomorrow' },
        { cardId: 'card_02', priorityScore: null, priorityReason: null },
      ],
      note: 'Morning reprioritization pass',
    });
    expect(bulkPriority.updates).toHaveLength(2);
    expect(
      BulkCardUpdateSchema.parse({
        updates: [
          {
            cardId: 'card_01',
            priorityScore: 70,
            priorityBaseScore: 30,
            priorityEscalation: 'locked',
          },
        ],
      }).updates[0],
    ).toMatchObject({
      priorityScore: 70,
      priorityBaseScore: 30,
      priorityEscalation: 'locked',
    });

    expect(
      McpBulkCardUpdateItemSchema.parse({
        cardId: 'card_01',
        priorityScore: 70,
        priorityBaseScore: 30,
        priorityEscalation: 'locked',
        priorityReason: 'Locked floor',
      }),
    ).toMatchObject({
      cardId: 'card_01',
      priorityScore: 70,
      priorityBaseScore: 30,
      priorityEscalation: 'locked',
      priorityReason: 'Locked floor',
    });

    expect(
      BulkCardUpdateSchema.safeParse({
        updates: [{ cardId: 'card_01', priorityScore: 150 }],
      }).success,
    ).toBe(false);

    const bulkCard = BulkCardUpdateSchema.parse({
      updates: [
        {
          cardId: 'card_01',
          status: 'doing',
          addTags: ['urgent'],
          removeTags: ['someday'],
        },
      ],
    });
    expect(bulkCard.updates).toHaveLength(1);
    expect(bulkCard.updates[0]?.addTags).toEqual(['urgent']);
    expect(BulkCardUpdateSchema.safeParse({ updates: [] }).success).toBe(false);
  });

  it('normalizes write-path tags and keeps mixed-case card documents readable', () => {
    expect(normalizeTag('  Groceries ')).toBe('groceries');
    expect(normalizeTags(['Groceries', ' groceries ', 'GROCERIES', 'Home', 'home'])).toEqual([
      'groceries',
      'home',
    ]);

    const created = CreateCardInputSchema.parse({
      title: 'Restock pantry',
      tags: ['Groceries', ' groceries ', 'GROCERIES', 'Home'],
    });
    expect(created.tags).toEqual(['groceries', 'home']);

    const updated = UpdateCardInputSchema.parse({
      tags: ['Errands', 'errands', '  Finance '],
    });
    expect(updated.tags).toEqual(['errands', 'finance']);

    const bulk = BulkCardUpdateSchema.parse({
      updates: [
        {
          cardId: 'card_01',
          tags: ['Groceries', 'groceries'],
          addTags: ['HOME', 'home'],
          removeTags: [' Errands '],
        },
      ],
    });
    expect(bulk.updates[0]).toMatchObject({
      tags: ['groceries'],
      addTags: ['home'],
      removeTags: ['errands'],
    });

    const hardened = BulkCardUpdateSchema.parse({
      updates: [
        {
          cardId: 'card_01',
          assignedUserIds: ['user_alex'],
          addAssignedUserIds: ['user_sam'],
          removeAssignedUserIds: ['user_old'],
          awareUserIds: ['user_sam'],
          addAwareUserIds: ['user_alex'],
          removeAwareUserIds: ['user_old'],
          deferUntil: NOW,
          pinned: true,
          rescoreRequested: true,
        },
      ],
    });
    expect(hardened.updates[0]).toMatchObject({
      assignedUserIds: ['user_alex'],
      addAssignedUserIds: ['user_sam'],
      deferUntil: NOW,
      pinned: true,
      rescoreRequested: true,
    });
    expect(
      BulkCardUpdateSchema.safeParse({ updates: [{ cardId: 'card_01', pinned: 'yes' }] }).success,
    ).toBe(false);

    const bulkComplete = BulkCompleteCardsSchema.parse({
      cardIds: ['card_01', 'card_02'],
      note: 'Done for the week',
    });
    expect(bulkComplete.cardIds).toEqual(['card_01', 'card_02']);
    expect(BulkCompleteCardsSchema.safeParse({ cardIds: [] }).success).toBe(false);

    const rename = RenameTagInputSchema.parse({
      fromTag: '  Groceries ',
      toTag: 'Shopping',
      note: 'Merge household tags',
    });
    expect(rename).toEqual({
      fromTag: 'groceries',
      toTag: 'shopping',
      note: 'Merge household tags',
    });
    expect(RenameTagInputSchema.parse({ fromTag: 'Groceries', toTag: null }).toTag).toBeNull();
    expect(RenameTagInputSchema.safeParse({ fromTag: '   ', toTag: 'home' }).success).toBe(false);
    expect(RenameTagInputSchema.safeParse({ fromTag: 'home', toTag: '   ' }).success).toBe(false);

    const legacy = CardSchema.parse({ ...validCard, tags: ['Groceries', 'Home'] });
    expect(legacy.tags).toEqual(['Groceries', 'Home']);
    expect(legacy.pinned).toBe(false);
    expect(legacy.sortOrder).toBeNull();
    expect(legacy.deferUntil).toBeNull();
    expect(legacy.followUpAt).toBeNull();
    expect(legacy.lastCompletedAt).toBeNull();
    expect(legacy.recurrence).toEqual({
      type: 'interval_after_completion',
      every: 90,
      unit: 'days',
      timezone: 'America/New_York',
    });

    expect(
      SubscriptionFiltersSchema.parse({
        eventTypes: ['card.created'],
        tags: ['Groceries', ' groceries ', 'Urgent'],
      }).tags,
    ).toEqual(['groceries', 'urgent']);
  });

  it('parses legacy v1 cards and accepts v1.1 snooze, pin, and rescore inputs', () => {
    const legacy = CardSchema.parse(validCard);
    expect(legacy.pinned).toBe(false);
    expect(legacy.sortOrder).toBeNull();
    expect(legacy.deferUntil).toBeNull();
    expect(legacy.linkedNoteIds).toEqual([]);
    expect(legacy.lastCompletedAt).toBeNull();
    expect('autoDefer' in (legacy.recurrence ?? {})).toBe(false);
    expect('leadDays' in (legacy.recurrence ?? {})).toBe(false);

    const withSnooze = CardSchema.parse({
      ...validCard,
      pinned: true,
      deferUntil: '2026-05-06T04:00:00.000Z',
      lastCompletedAt: '2026-04-01T15:00:00.000Z',
      recurrence: {
        type: 'cron',
        expression: '0 7 * * 6',
        timezone: 'America/New_York',
        autoDefer: false,
        leadDays: 2,
      },
    });
    expect(withSnooze.pinned).toBe(true);
    expect(withSnooze.deferUntil).toBe('2026-05-06T04:00:00.000Z');
    expect(withSnooze.lastCompletedAt).toBe('2026-04-01T15:00:00.000Z');
    expect(withSnooze.recurrence).toMatchObject({ autoDefer: false, leadDays: 2 });

    const created = CreateCardInputSchema.parse({
      title: 'Snooze until Friday',
      pinned: true,
      deferUntil: '2026-05-08T04:00:00.000Z',
    });
    expect(created.pinned).toBe(true);
    expect(created.deferUntil).toBe('2026-05-08T04:00:00.000Z');

    const createdDefaults = CreateCardInputSchema.parse({ title: 'Plain task' });
    expect(createdDefaults.pinned).toBe(false);
    expect(createdDefaults.deferUntil).toBeUndefined();
    expect(createdDefaults.nextActionAt).toBeUndefined();
    expect(createdDefaults.linkedNoteIds).toEqual([]);

    const updated = UpdateCardInputSchema.parse({
      pinned: false,
      deferUntil: null,
    });
    expect(updated).toMatchObject({ pinned: false, deferUntil: null });
    expect(UpdateCardInputSchema.parse({ title: 'Rename only' })).not.toHaveProperty('pinned');
    expect(UpdateCardInputSchema.parse({ title: 'Rename only' })).not.toHaveProperty('deferUntil');
    expect(UpdateCardInputSchema.parse({ title: 'Rename only' })).not.toHaveProperty('sortOrder');
    expect(UpdateCardInputSchema.parse({ sortOrder: 1500 }).sortOrder).toBe(1500);
    expect(UpdateCardInputSchema.parse({ sortOrder: null }).sortOrder).toBeNull();
    expect(UpdateCardInputSchema.parse({ linkedNoteIds: ['note-1'] }).linkedNoteIds).toEqual([
      'note-1',
    ]);
    expect(
      CardSchema.safeParse({
        ...validCard,
        linkedNoteIds: Array.from({ length: 51 }, (_, index) => `note-${index}`),
      }).success,
    ).toBe(false);
    expect(UpdateCardInputSchema.safeParse({ sortOrder: Number.POSITIVE_INFINITY }).success).toBe(
      false,
    );
    expect(CreateCardInputSchema.parse({ title: 'Ordered' }).sortOrder).toBeUndefined();
    expect(CardSchema.safeParse({ ...validCard, sortOrder: Number.NaN }).success).toBe(false);

    expect(
      RecurrenceSchema.parse({
        type: 'interval_after_completion',
        every: 7,
        unit: 'days',
        leadDays: 0,
        autoDefer: true,
      }),
    ).toMatchObject({ leadDays: 0, autoDefer: true });
    expect(
      RecurrenceSchema.safeParse({
        type: 'interval_after_completion',
        every: 7,
        unit: 'days',
        leadDays: -1,
      }).success,
    ).toBe(false);
    expect(
      RecurrenceSchema.safeParse({
        type: 'cron',
        expression: '0 7 * * 6',
        leadDays: 366,
      }).success,
    ).toBe(false);
    expect(
      RecurrenceSchema.safeParse({
        type: 'cron',
        expression: '0 7 * * 6',
        leadDays: 1.5,
      }).success,
    ).toBe(false);

    expect(RescoreCardInputSchema.parse({})).toEqual({});
    expect(RescoreCardInputSchema.parse({ ifUpdatedAt: NOW, note: 'Please rescore' })).toEqual({
      ifUpdatedAt: NOW,
      note: 'Please rescore',
    });
  });

  it('lets a blocked card carry followUpAt and derives canonical nextActionAt/nextActionReason from legacy docs', () => {
    const omitted = CardSchema.parse(validCard);
    expect(omitted.followUpAt).toBeNull();
    expect(omitted.actionableFrom).toBeNull();
    expect(omitted.nextActionAt).toBeNull();
    expect(omitted.nextActionReason).toBeNull();

    const blocked = CardSchema.parse({
      ...validCard,
      status: 'blocked',
      followUpAt: '2026-06-01T13:00:00.000Z',
      checkBackAt: '2026-05-20T13:00:00.000Z',
      checkBackNotifiedAt: '2026-05-20T13:15:00.000Z',
      waitingOn: 'External vendor — Parts quote',
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.followUpAt).toBe('2026-06-01T13:00:00.000Z');
    expect(blocked.nextActionAt).toBe('2026-06-01T13:00:00.000Z');
    expect(blocked.nextActionReason).toBe('follow_up');
    expect(blocked.waitingOn).toEqual({
      person: 'External vendor',
      reason: 'Parts quote',
      since: null,
    });

    const created = CreateCardInputSchema.parse({
      title: 'Library print pickup',
      status: 'blocked',
      followUpAt: '2026-06-01T13:00:00.000Z',
    });
    expect(created.followUpAt).toBe('2026-06-01T13:00:00.000Z');
    expect(CreateCardInputSchema.parse({ title: 'Plain task' }).nextActionAt).toBeUndefined();

    const updated = UpdateCardInputSchema.parse({
      followUpAt: '2026-06-08T13:00:00.000Z',
    });
    expect(updated.followUpAt).toBe('2026-06-08T13:00:00.000Z');
    expect(UpdateCardInputSchema.parse({ title: 'Rename only' })).not.toHaveProperty('followUpAt');
    expect(UpdateCardInputSchema.parse({ followUpAt: null }).followUpAt).toBeNull();

    const bulk = BulkCardUpdateSchema.parse({
      updates: [{ cardId: 'card_01', followUpAt: '2026-06-01T13:00:00.000Z' }],
    });
    expect(bulk.updates[0]?.followUpAt).toBe('2026-06-01T13:00:00.000Z');
  });
});

describe('Comment & Activity schemas', () => {
  it('accepts valid comments and activity entries', () => {
    const comment = CommentSchema.parse({
      id: 'cmt_01',
      cardId: 'card_01',
      actorType: 'agent',
      actorId: 'user_alex',
      agentName: 'Chief of Staff',
      platform: 'Automation Bot',
      text: 'Flagged for @sam ahead of Saturday.',
      mentions: ['user_sam'],
      createdAt: NOW,
    });
    expect(comment.mentions).toEqual(['user_sam']);
    expect(comment.mentionedAgentConnectionIds).toEqual([]);

    const legacyComment = CommentSchema.parse({
      id: 'cmt_legacy',
      cardId: 'card_01',
      actorType: 'human',
      actorId: 'user_alex',
      text: 'Older comment',
      createdAt: NOW,
    });
    expect(legacyComment.mentionedAgentConnectionIds).toEqual([]);

    expect(CreateCommentInputSchema.parse({ text: 'On it!' }).text).toBe('On it!');
    expect(CreateCommentInputSchema.safeParse({ text: '   ' }).success).toBe(false);

    for (const actorType of ['human', 'agent', 'system']) {
      expect(ActorTypeSchema.parse(actorType)).toBe(actorType);
    }

    const activity = ActivitySchema.parse({
      id: 'act_01',
      cardId: 'card_01',
      visibleToUserIds: ['user_alex', 'user_sam'],
      actorType: 'human',
      actorId: 'user_alex',
      action: 'card.status_changed',
      diff: { status: { from: 'todo', to: 'doing' } },
      note: 'Starting now',
      createdAt: NOW,
    });
    expect(activity.agentName).toBeNull();
    expect(activity.diff.status).toEqual({ from: 'todo', to: 'doing' });
  });

  it('rejects unknown actorType or empty visibleToUserIds', () => {
    expect(ActorTypeSchema.safeParse('bot').success).toBe(false);
    expect(
      ActivitySchema.safeParse({
        id: 'act_01',
        cardId: 'card_01',
        visibleToUserIds: [],
        actorType: 'human',
        actorId: 'user_alex',
        action: 'card.created',
        createdAt: NOW,
      }).success,
    ).toBe(false);
  });
});

describe('Attachment schemas', () => {
  it('accepts all allowlisted MIME types up to exact 10 MB limit', () => {
    for (const contentType of ALLOWED_ATTACHMENT_MIME_TYPES) {
      const req = UploadUrlRequestSchema.parse({
        fileName: 'receipt.dat',
        contentType,
        size: MAX_ATTACHMENT_SIZE_BYTES,
      });
      expect(req.size).toBe(10 * 1024 * 1024);
    }

    const attachment = AttachmentSchema.parse({
      id: 'att_01',
      cardId: 'card_01',
      storagePath: 'cards/card_01/att_01/invoice.pdf',
      fileName: 'invoice.pdf',
      contentType: 'application/pdf',
      size: 204800,
      uploadedBy: 'user_alex',
      createdAt: NOW,
    });
    expect(attachment.contentType).toBe('application/pdf');
  });

  it('rejects oversized attachments, zero-byte files, and disallowed MIME types', () => {
    expect(
      UploadUrlRequestSchema.safeParse({
        fileName: 'huge.jpg',
        contentType: 'image/jpeg',
        size: MAX_ATTACHMENT_SIZE_BYTES + 1,
      }).success,
    ).toBe(false);

    expect(
      UploadUrlRequestSchema.safeParse({
        fileName: 'empty.png',
        contentType: 'image/png',
        size: 0,
      }).success,
    ).toBe(false);

    for (const badMime of ['text/html', 'application/javascript', 'image/svg+xml', 'text/plain']) {
      expect(
        UploadUrlRequestSchema.safeParse({
          fileName: 'file.bin',
          contentType: badMime,
          size: 1024,
        }).success,
      ).toBe(false);
    }
  });
});

describe('Agent connection, Subscription & Event schemas', () => {
  it('validates agent connections, strict HTTPS subscriptions, and events', () => {
    const connection = AgentConnectionSchema.parse({
      id: 'conn_01',
      ownerUserId: 'user_alex',
      platform: 'Automation Bot',
      authType: 'api_key',
      keyPrefix: 'ak_abcd1234',
      revoked: false,
      rotatedAt: null,
      createdAt: NOW,
    });
    expect(connection.platform).toBe('Automation Bot');
    expect(connection.defaultAgentName).toBeNull();
    expect(connection.handle).toBeNull();
    expect(connection.oauthClientId).toBeNull();
    expect(connection.oauthApplicationId).toBeNull();
    expect(connection.lastUsedAt).toBeNull();
    expect(connection.revokedUpstream).toBe(false);

    const oauthConnection = AgentConnectionSchema.parse({
      id: 'conn-oauth-01',
      ownerUserId: 'user_alex',
      platform: 'Antigravity',
      authType: 'oauth',
      keyPrefix: null,
      oauthClientId: 'https://antigravity.google/oauth/client.json',
      oauthApplicationId: 'conn_app_example',
      lastUsedAt: NOW,
      revokedUpstream: false,
      revoked: false,
      rotatedAt: null,
      createdAt: NOW,
    });
    expect(oauthConnection.authType).toBe('oauth');
    expect(oauthConnection.oauthClientId).toBe('https://antigravity.google/oauth/client.json');
    expect(oauthConnection.oauthApplicationId).toBe('conn_app_example');
    expect(oauthConnection.lastUsedAt).toBe(NOW);

    const connectionWithAgent = AgentConnectionSchema.parse({
      id: 'conn_02',
      ownerUserId: 'user_alex',
      platform: 'Automation Bot',
      defaultAgentName: '  Chief of Staff  ',
      authType: 'api_key',
      keyPrefix: 'ak_abcd1234',
      revoked: false,
      rotatedAt: null,
      createdAt: NOW,
    });
    expect(connectionWithAgent.defaultAgentName).toBe('Chief of Staff');

    expect(CreateAgentConnectionSchema.parse({ platform: 'Chief of Staff' }).platform).toBe(
      'Chief of Staff',
    );
    expect(
      CreateAgentConnectionSchema.parse({
        platform: 'Automation Bot',
        defaultAgentName: '  Chief of Staff  ',
      }).defaultAgentName,
    ).toBe('Chief of Staff');
    expect(
      CreateAgentConnectionSchema.parse({
        platform: 'Automation Bot',
        defaultAgentName: '   ',
      }).defaultAgentName,
    ).toBeNull();
    expect(CreateAgentConnectionSchema.safeParse({ platform: '  ' }).success).toBe(false);

    expect(
      UpdateAgentConnectionSchema.parse({
        platform: 'Relay Bot',
        defaultAgentName: 'Chief of Staff',
      }),
    ).toEqual({
      platform: 'Relay Bot',
      defaultAgentName: 'Chief of Staff',
    });
    expect(UpdateAgentConnectionSchema.parse({ defaultAgentName: '' })).toEqual({
      defaultAgentName: null,
    });
    expect(UpdateAgentConnectionSchema.parse({ defaultAgentName: null })).toEqual({
      defaultAgentName: null,
    });
    expect(UpdateAgentConnectionSchema.parse({ handle: '  @Grok_Bot ' }).handle).toBe('grok_bot');
    expect(UpdateAgentConnectionSchema.parse({ handle: '' })).toEqual({ handle: null });
    expect(UpdateAgentConnectionSchema.parse({ handle: null })).toEqual({ handle: null });
    expect(
      CreateAgentConnectionSchema.parse({ platform: 'Automation Bot', handle: '@grok' }).handle,
    ).toBe('grok');
    expect(SubscriptionFiltersSchema.safeParse({ eventTypes: ['card.commented'] }).success).toBe(
      true,
    );
    expect(UpdateAgentConnectionSchema.safeParse({}).success).toBe(false);
    expect(UpdateAgentConnectionSchema.safeParse({ platform: '   ' }).success).toBe(false);

    const createSub = CreateSubscriptionSchema.parse({
      connectionId: 'conn_01',
      webhookUrl: 'https://hooks.example.test/agent-kanban',
      authType: 'hmac',
      secret: 'test-webhook-secret-123456',
      filters: {
        eventTypes: ['card.created', 'card.due_soon'],
        tags: ['groceries'],
        statuses: ['todo'],
      },
    });
    expect(createSub.active).toBe(true);

    const sub = SubscriptionSchema.parse({
      id: 'sub_01',
      ownerUserId: 'user_alex',
      connectionId: 'conn_01',
      webhookUrl: 'https://hooks.example.test/agent-kanban',
      authType: 'bearer',
      filters: {
        eventTypes: ['card.commented'],
        mentionedUserIds: ['user_sam'],
      },
      active: true,
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(sub.authType).toBe('bearer');

    const createStandardSub = CreateSubscriptionSchema.parse({
      webhookUrl: 'https://hooks.example.test/standard',
      authType: 'standard_webhooks',
      secret: 'whsec_test-standard-secret-123456',
      filters: {
        eventTypes: ['card.created'],
      },
    });
    expect(createStandardSub.authType).toBe('standard_webhooks');

    const standardSub = SubscriptionSchema.parse({
      id: 'sub_02',
      ownerUserId: 'user_alex',
      connectionId: null,
      webhookUrl: 'https://hooks.example.test/standard',
      authType: 'standard_webhooks',
      filters: {
        eventTypes: ['card.created'],
      },
      active: true,
      lastDelivery: {
        status: 'pending',
        attemptCount: 1,
        lastAttemptAt: NOW,
        nextAttemptAt: NOW,
        lastError: 'HTTP 400',
      },
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(standardSub.authType).toBe('standard_webhooks');
    expect(standardSub.lastDelivery?.lastError).toBe('HTTP 400');

    const event = EventSchema.parse({
      id: 'evt_01',
      type: 'card.created',
      cardId: 'card_01',
      visibleToUserIds: ['user_alex', 'user_sam'],
      actor: {
        actorType: 'human',
        actorId: 'user_alex',
      },
      note: 'Added from mobile',
      payload: { status: 'todo', tags: ['groceries'] },
      createdAt: NOW,
    });
    expect(event.deliveries).toEqual({});
    expect(event.actor.agentName).toBeNull();
    expect(event.cardId).toBe('card_01');

    const bulkEvent = EventSchema.parse({
      id: 'evt_bulk',
      type: 'cards.bulk_updated',
      cardId: null,
      visibleToUserIds: ['user_alex', 'user_sam'],
      actor: {
        actorType: 'human',
        actorId: 'user_alex',
      },
      payload: { cardIds: ['card_01', 'card_02'], count: 2 },
      createdAt: NOW,
    });
    expect(bulkEvent.cardId).toBeNull();
    expect(bulkEvent.type).toBe('cards.bulk_updated');

    for (const evtType of [
      'card.created',
      'card.updated',
      'card.status_changed',
      'card.commented',
      'card.completed',
      'card.due_soon',
      'card.overdue',
      'card.unsnoozed',
      'card.check_back_due',
      'card.follow_up_due',
      'card.rescore_requested',
      'cards.bulk_updated',
    ]) {
      expect(EventTypeSchema.parse(evtType)).toBe(evtType);
    }
    expect(EventTypeSchema.safeParse('card.snoozed').success).toBe(false);
    expect(EventTypeSchema.parse('card.follow_up_due')).toBe('card.follow_up_due');
    expect(
      EventSchema.safeParse({
        id: 'evt_missing',
        type: 'card.created',
        visibleToUserIds: ['user_alex'],
        actor: { actorType: 'human', actorId: 'user_alex' },
        createdAt: NOW,
      }).success,
    ).toBe(false);
  });

  it('rejects non-HTTPS webhook URLs in strict schemas and invalid subscription fields', () => {
    expect(
      CreateSubscriptionSchema.safeParse({
        webhookUrl: 'http://hooks.example.test/agent-kanban',
        authType: 'bearer',
        secret: 'test-webhook-secret-123456',
        filters: { eventTypes: ['card.created'] },
      }).success,
    ).toBe(false);

    expect(
      CreateSubscriptionSchema.safeParse({
        webhookUrl: 'http://127.0.0.1:4567/hook',
        authType: 'bearer',
        secret: 'test-webhook-secret-123456',
        filters: { eventTypes: ['card.created'] },
      }).success,
    ).toBe(false);

    expect(UpdateSubscriptionSchema.parse({ connectionId: 'conn_01' })).toEqual({
      connectionId: 'conn_01',
    });
    expect(UpdateSubscriptionSchema.parse({ connectionId: null })).toEqual({
      connectionId: null,
    });
    expect(UpdateSubscriptionSchema.parse({ active: false }).connectionId).toBeUndefined();
    expect(UpdateSubscriptionSchema.safeParse({ connectionId: '' }).success).toBe(false);

    expect(
      UpdateSubscriptionSchema.safeParse({
        webhookUrl: 'http://hooks.example.test/hook',
      }).success,
    ).toBe(false);

    expect(
      SubscriptionSchema.safeParse({
        id: 'sub_01',
        ownerUserId: 'user_alex',
        webhookUrl: 'http://hooks.example.test/hook',
        authType: 'hmac',
        filters: { eventTypes: ['card.created'] },
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    // Emulator schema permits localhost/127.0.0.1 HTTP, still rejects external HTTP
    expect(
      CreateSubscriptionEmulatorSchema.safeParse({
        webhookUrl: 'http://127.0.0.1:4567/hook',
        authType: 'hmac',
        secret: 'test-webhook-secret-123456',
        filters: { eventTypes: ['card.created'] },
      }).success,
    ).toBe(true);

    expect(
      SubscriptionEmulatorSchema.safeParse({
        id: 'sub_01',
        ownerUserId: 'user_alex',
        webhookUrl: 'http://localhost:4567/hook',
        authType: 'bearer',
        filters: { eventTypes: ['card.created'] },
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(true);

    expect(
      SubscriptionEmulatorSchema.safeParse({
        id: 'sub_01',
        ownerUserId: 'user_alex',
        webhookUrl: 'http://hooks.example.test/hook',
        authType: 'bearer',
        filters: { eventTypes: ['card.created'] },
        createdAt: NOW,
        updatedAt: NOW,
      }).success,
    ).toBe(false);

    expect(
      CreateSubscriptionEmulatorSchema.safeParse({
        webhookUrl: 'http://hooks.example.test/hook',
        authType: 'hmac',
        secret: 'test-webhook-secret-123456',
        filters: { eventTypes: ['card.created'] },
      }).success,
    ).toBe(false);

    // Empty eventTypes or too-short secret
    expect(
      CreateSubscriptionSchema.safeParse({
        webhookUrl: 'https://hooks.example.test/hook',
        authType: 'hmac',
        secret: 'short',
        filters: { eventTypes: ['card.created'] },
      }).success,
    ).toBe(false);

    expect(
      CreateSubscriptionSchema.safeParse({
        webhookUrl: 'https://hooks.example.test/hook',
        authType: 'hmac',
        secret: 'test-webhook-secret-123456',
        filters: { eventTypes: [] },
      }).success,
    ).toBe(false);
  });
});

describe('Push schemas', () => {
  it('validates subscribe, delete, and config response shapes', () => {
    expect(
      CreatePushSubscriptionInputSchema.parse({
        endpoint: 'https://push.example.test/sub/abc123',
        keys: {
          p256dh: 'test-p256dh-key',
          auth: 'test-auth-key',
        },
      }),
    ).toEqual({
      endpoint: 'https://push.example.test/sub/abc123',
      keys: {
        p256dh: 'test-p256dh-key',
        auth: 'test-auth-key',
      },
      expirationTime: null,
    });

    expect(
      CreatePushSubscriptionInputSchema.safeParse({
        endpoint: 'http://push.example.test/sub/insecure',
        keys: { p256dh: 'test-p256dh-key', auth: 'test-auth-key' },
      }).success,
    ).toBe(false);

    expect(
      CreatePushSubscriptionInputSchema.safeParse({
        endpoint: 'https://push.example.test/sub/abc123',
        keys: { p256dh: 'test-p256dh-key', auth: 'test-auth-key' },
        extraField: 'not-allowed',
      }).success,
    ).toBe(false);

    expect(
      DeletePushSubscriptionInputSchema.parse({
        endpoint: 'https://push.example.test/sub/abc123',
      }),
    ).toEqual({
      endpoint: 'https://push.example.test/sub/abc123',
    });

    expect(
      PushConfigResponseSchema.parse({
        configured: false,
        publicKey: null,
        subscriptionCount: 0,
        unreadCount: 0,
      }),
    ).toEqual({
      configured: false,
      publicKey: null,
      subscriptionCount: 0,
      unreadCount: 0,
    });
  });
});

describe('Checklist item positioning and reorder schemas', () => {
  it('validates optional placement fields on CreateChecklistItemInputSchema', () => {
    expect(
      CreateChecklistItemInputSchema.parse({
        text: 'First task',
        position: 0,
      }),
    ).toMatchObject({ text: 'First task', position: 0 });

    expect(
      CreateChecklistItemInputSchema.parse({
        text: 'After disposal',
        afterItemId: 'item-disposal',
      }),
    ).toMatchObject({ text: 'After disposal', afterItemId: 'item-disposal' });

    expect(
      CreateChecklistItemInputSchema.parse({
        text: 'Before shower',
        beforeItemId: 'item-shower',
      }),
    ).toMatchObject({ text: 'Before shower', beforeItemId: 'item-shower' });

    expect(
      CreateChecklistItemInputSchema.safeParse({
        text: 'Bad negative',
        position: -1,
      }).success,
    ).toBe(false);

    expect(
      CreateChecklistItemInputSchema.safeParse({
        text: 'Bad float',
        position: 1.5,
      }).success,
    ).toBe(false);

    expect(
      CreateChecklistItemInputSchema.safeParse({
        text: 'Too many placements',
        position: 0,
        afterItemId: 'item-a',
      }).success,
    ).toBe(false);

    expect(
      CreateChecklistItemInputSchema.safeParse({
        text: 'Conflicting anchors',
        afterItemId: 'item-a',
        beforeItemId: 'item-b',
      }).success,
    ).toBe(false);

    expect(
      CreateChecklistItemInputSchema.safeParse({
        text: 'Position and before',
        position: 1,
        beforeItemId: 'item-b',
      }).success,
    ).toBe(false);
  });

  it('validates full-permutation and single-item modes on ReorderChecklistItemsInputSchema', () => {
    expect(
      ReorderChecklistItemsInputSchema.parse({
        itemIds: ['item-b', 'item-a', 'item-c'],
      }),
    ).toEqual({ itemIds: ['item-b', 'item-a', 'item-c'] });

    expect(
      ReorderChecklistItemsInputSchema.parse({
        itemId: 'item-c',
        position: 0,
      }),
    ).toEqual({ itemId: 'item-c', position: 0 });

    expect(
      ReorderChecklistItemsInputSchema.parse({
        itemId: 'item-c',
        afterItemId: 'item-a',
      }),
    ).toEqual({ itemId: 'item-c', afterItemId: 'item-a' });

    expect(
      ReorderChecklistItemsInputSchema.parse({
        itemId: 'item-c',
        beforeItemId: 'item-b',
      }),
    ).toEqual({ itemId: 'item-c', beforeItemId: 'item-b' });

    // Empty input is rejected; empty itemIds is valid for an empty checklist (exact permutation checked by handler)
    expect(ReorderChecklistItemsInputSchema.safeParse({}).success).toBe(false);
    expect(ReorderChecklistItemsInputSchema.safeParse({ itemIds: [] }).success).toBe(true);

    // Mixing itemIds with single-item fields
    expect(
      ReorderChecklistItemsInputSchema.safeParse({
        itemIds: ['item-a', 'item-b'],
        itemId: 'item-a',
        position: 0,
      }).success,
    ).toBe(false);
    expect(
      ReorderChecklistItemsInputSchema.safeParse({
        itemIds: ['item-a', 'item-b'],
        afterItemId: 'item-a',
      }).success,
    ).toBe(false);

    // Missing or multiple placement fields in single-item mode
    expect(ReorderChecklistItemsInputSchema.safeParse({ itemId: 'item-a' }).success).toBe(false);
    expect(
      ReorderChecklistItemsInputSchema.safeParse({
        itemId: 'item-a',
        position: 0,
        afterItemId: 'item-b',
      }).success,
    ).toBe(false);
    expect(
      ReorderChecklistItemsInputSchema.safeParse({
        itemId: 'item-a',
        afterItemId: 'item-b',
        beforeItemId: 'item-c',
      }).success,
    ).toBe(false);

    // Self-relative anchors
    expect(
      ReorderChecklistItemsInputSchema.safeParse({
        itemId: 'item-a',
        afterItemId: 'item-a',
      }).success,
    ).toBe(false);
    expect(
      ReorderChecklistItemsInputSchema.safeParse({
        itemId: 'item-a',
        beforeItemId: 'item-a',
      }).success,
    ).toBe(false);

    // Invalid position values
    expect(
      ReorderChecklistItemsInputSchema.safeParse({
        itemId: 'item-a',
        position: -2,
      }).success,
    ).toBe(false);
    expect(
      ReorderChecklistItemsInputSchema.safeParse({
        itemId: 'item-a',
        position: 0.5,
      }).success,
    ).toBe(false);
  });
});

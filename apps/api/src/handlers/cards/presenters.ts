import type { Firestore } from 'firebase-admin/firestore';
import {
  ActivitySchema,
  computeCardAttention,
  describeRecurrence,
  extractDueCalendarDate,
  type Activity,
  type Card,
  type CompactCard,
  type PublicCard,
} from '@agent-kanban/shared';
import { AppError } from '../../lib/errors.js';
import { assertCardVisible, parseStoredCard } from '../../lib/visibility.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import { effectivePriorityForCard, readClock, type CardReadClock } from './sorting.js';

export { assertCardVisible, parseStoredCard };

export function parseStoredActivity(id: string, rawData: Record<string, unknown>): Activity {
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
  const resolved = readClock(clock);
  const effective = effectivePriorityForCard(card, resolved);
  return {
    ...publicCard,
    linkedNoteIds: card.linkedNoteIds.filter((id) => visibleNoteIds.has(id)),
    priorityScore: effective.priorityScore,
    priorityBaseScore: effective.priorityBaseScore,
    priorityEscalation: effective.priorityEscalation,
    priorityEscalationReason: effective.priorityEscalationReason,
    priorityBreakdown: effective.priorityBreakdown,
    cadence: card.recurrence !== null ? describeRecurrence(card.recurrence) : null,
    attention: computeCardAttention(card, resolved),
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
  const resolved = readClock(clock);
  const effective = effectivePriorityForCard(card, resolved);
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
    nextActionAt: card.nextActionAt,
    nextActionReason: card.nextActionReason,
    pinned: card.pinned,
    waitingOn: card.waitingOn,
    attention: computeCardAttention(card, resolved),
    tags: card.tags,
    assignedUserIds: card.assignedUserIds,
    trelloShortLink: card.trelloShortLink,
    ...(card.recurrence !== null ? { cadence: describeRecurrence(card.recurrence) } : {}),
    updatedAt: card.updatedAt,
  };
}

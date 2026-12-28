import crypto from 'node:crypto';
import {
  CardSchema,
  CreateCardInputSchema,
  applyChecklistDueRollup,
  buildSearchTokens,
  collectWaitingOnWarnings,
  normalizeTags,
  resolveCardWaitingOnWrite,
  resolveChecklistItemMarks,
  resolveCreatePriorityFloor,
  type CardWriteWarning,
  type Checklist,
  type LinkAttachment,
  type PublicCard,
} from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import { buildActivityEntry, writeActivityInTransaction } from '../../services/activity.js';
import { writeEventInTransaction } from '../../services/events.js';
import { runIdempotentTransaction } from '../../services/idempotency.js';
import { prepareCardNoteLinkWrites } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import { resolveUserIdentifiers } from '../users.js';
import {
  buildCardUrl,
  dedupeStrings,
  resolveDueWrite,
  resolveResurfaceWriteOrThrow,
  type CreateCardHandlerOptions,
} from './deps.js';
import { toPublicCard } from './presenters.js';
import {
  compareTrelloMatchPreference,
  loadTrelloShortLinkCandidates,
  extractTrelloShortLink,
  resolveNormalizedTrelloShortLink,
} from './trello.js';

export async function createCardHandler(
  auth: AuthContext,
  rawInput: unknown,
  options: CreateCardHandlerOptions = {},
): Promise<{
  status: number;
  body: { id: string; cardUrl: string; card: PublicCard; warnings?: CardWriteWarning[] };
  replayed: boolean;
}> {
  const input = parseWithSchema(CreateCardInputSchema, rawInput, 'Invalid card creation payload');
  const db = options.db ?? getDb();
  const now = (options.now ?? (() => new Date()))();
  const resolvedAssignedUserIds =
    input.assignedUserIds !== undefined
      ? await resolveUserIdentifiers(input.assignedUserIds, db)
      : [auth.userId];
  const resolvedAwareUserIds = await resolveUserIdentifiers(input.awareUserIds, db);

  return runIdempotentTransaction(db, {
    scope: 'cards.create',
    ownerUserId: auth.ownerUserId,
    idempotencyKey: options.idempotencyKey,
    now,
    execute: async (tx) => {
      const nowIso = now.toISOString();
      const cardId = `card-${crypto.randomUUID()}`;

      const assignedUserIds = dedupeStrings(resolvedAssignedUserIds);
      const awareUserIds = dedupeStrings(resolvedAwareUserIds);
      const visibleToUserIds = dedupeStrings([...assignedUserIds, ...awareUserIds]);

      if (visibleToUserIds.length === 0) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'At least one assigned or aware user is required for card visibility',
        );
      }

      const tags = normalizeTags(input.tags);
      const links: LinkAttachment[] = input.links.map((link) => ({
        id: `lnk-${crypto.randomUUID()}`,
        url: link.url,
        label: link.label ?? null,
        createdAt: nowIso,
      }));
      const checklists: Checklist[] = input.checklists.map((chk) => ({
        id: `chk-${crypto.randomUUID()}`,
        title: chk.title,
        items: chk.items.map((item) => {
          const marks = resolveChecklistItemMarks(
            { checked: false, declined: false },
            { checked: item.checked, declined: item.declined },
          );
          return {
            id: `chki-${crypto.randomUUID()}`,
            text: item.text,
            checked: marks.checked,
            declined: marks.declined,
            due: item.due ?? null,
          };
        }),
      }));

      const trelloUrl = input.trelloUrl ?? null;
      const trelloShortLink = resolveNormalizedTrelloShortLink(trelloUrl, input.trelloShortLink);

      if (trelloShortLink !== null) {
        const candidates = await loadTrelloShortLinkCandidates(db, trelloShortLink, (query) =>
          tx.get(query),
        );
        const duplicateMatches = candidates.filter((candidate) => {
          if (!candidate.visibleToUserIds.includes(auth.ownerUserId)) {
            return false;
          }
          const candidateShortLink =
            candidate.trelloShortLink ?? extractTrelloShortLink(candidate.trelloUrl);
          return candidateShortLink === trelloShortLink;
        });
        if (duplicateMatches.length > 0) {
          duplicateMatches.sort(compareTrelloMatchPreference);
          const existing = duplicateMatches[0]!;
          throw new AppError(
            409,
            'DUPLICATE_TRELLO_CARD',
            `A card already exists for Trello shortLink "${trelloShortLink}" (existing cardId: ${existing.id})`,
            {
              existingCardId: existing.id,
              trelloShortLink,
              cardUrl: buildCardUrl(existing.id, options.publicOrigin),
            },
          );
        }
      }

      const searchTokens = buildSearchTokens({
        title: input.title,
        description: input.description,
        checklists,
      });
      const tz = options.householdTimezone ?? getConfig().householdTimezone;
      const hasExplicitDue =
        rawInput !== null &&
        typeof rawInput === 'object' &&
        Object.prototype.hasOwnProperty.call(rawInput, 'due') &&
        (rawInput as Record<string, unknown>).due !== undefined;
      const writtenDue = resolveDueWrite({
        due: hasExplicitDue ? input.due : undefined,
        dueInDays: input.dueInDays,
        dueHasTime: input.dueHasTime,
        existingDue: null,
        existingDueHasTime: false,
        now,
        timeZone: tz,
      });
      const normalizedDue = applyChecklistDueRollup(
        [],
        checklists,
        writtenDue.due,
        writtenDue.dueHasTime,
        { dueFirm: input.dueFirm },
      );
      const createdPriority = resolveCreatePriorityFloor({
        priorityScore: input.priorityScore,
        priorityBaseScore: input.priorityBaseScore,
        priorityEscalation: input.priorityEscalation,
      });
      const waitingOn = resolveCardWaitingOnWrite({
        input: input.waitingOn,
        existing: null,
        status: input.status,
        archived: false,
        nowIso,
      });
      const resurface = resolveResurfaceWriteOrThrow({
        status: input.status,
        archived: false,
        waitingOn,
        existing: null,
        nextActionAt: input.nextActionAt,
        nextActionInDays: input.nextActionInDays,
        nextActionReason: input.nextActionReason,
        deferUntil: input.deferUntil,
        followUpAt: input.followUpAt,
        checkBackAt: input.checkBackAt,
        actionableFrom: input.actionableFrom,
        now,
        timeZone: tz,
      });
      const warnings = collectWaitingOnWarnings({
        waitingOn,
        nextActionAt: resurface.nextActionAt,
        status: input.status,
        archived: false,
        shouldWarn: waitingOn !== null,
      });

      const linkPlan = await prepareCardNoteLinkWrites({
        tx,
        db,
        auth,
        cardId,
        existingNoteIds: [],
        requestedNoteIds: input.linkedNoteIds,
        now,
      });

      const card = CardSchema.parse({
        id: cardId,
        title: input.title,
        description: input.description,
        status: input.status,
        tags,
        assignedUserIds,
        awareUserIds,
        visibleToUserIds,
        priorityScore: createdPriority.priorityScore,
        priorityReason: input.priorityReason,
        priorityEscalation: createdPriority.priorityEscalation,
        priorityEscalatedNotifiedAt: null,
        due: normalizedDue.due,
        dueFirm: input.dueFirm,
        dueHasTime: normalizedDue.dueHasTime,
        nextActionAt: resurface.nextActionAt,
        nextActionReason: resurface.nextActionReason,
        actionableFrom: resurface.actionableFrom,
        recurrence: input.recurrence,
        pinned: input.pinned,
        sortOrder: input.sortOrder ?? null,
        deferUntil: resurface.deferUntil,
        followUpAt: resurface.followUpAt,
        waitingOn,
        checkBackAt: resurface.checkBackAt,
        checkBackNotifiedAt: null,
        lastCompletedAt: null,
        links,
        linkedNoteIds: linkPlan.nextNoteIds,
        checklists,
        commentCount: 0,
        archived: false,
        enteredStatusAt: nowIso,
        lastTouchedAt: nowIso,
        createdBy: auth.userId,
        createdAt: nowIso,
        updatedAt: nowIso,
        searchTokens,
        trelloUrl,
        trelloShortLink,
        dueSoonNotifiedAt: null,
        overdueNotifiedAt: null,
      });

      const activity = buildActivityEntry({
        cardId: card.id,
        visibleToUserIds: card.visibleToUserIds,
        auth,
        action: 'card.created',
        diff: {},
        note: input.note ?? null,
        createdAt: nowIso,
      });

      tx.set(db.collection('cards').doc(card.id), card);
      linkPlan.write(tx);
      writeActivityInTransaction(tx, db, activity);
      writeEventInTransaction(tx, db, {
        type: 'card.created',
        card,
        auth,
        note: input.note ?? null,
        timezone: tz,
        createdAt: nowIso,
      });

      return {
        status: 201,
        body: {
          id: card.id,
          cardUrl: buildCardUrl(card.id, options.publicOrigin),
          card: toPublicCard(card, new Set(linkPlan.nextNoteIds), { now, timeZone: tz }),
          ...(warnings.length > 0 ? { warnings } : {}),
        },
      };
    },
  });
}

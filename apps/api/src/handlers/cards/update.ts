import {
  CardSchema,
  EntityIdSchema,
  UpdateCardInputSchema,
  buildSearchTokens,
  collectWaitingOnWarnings,
  normalizeTags,
  resolveCardWaitingOnWrite,
  resolvePriorityFloorWrite,
  type CardWriteWarning,
  type LinkAttachment,
  type PublicCard,
} from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import { loadVisibleCardInTransaction } from '../../lib/visibility.js';
import {
  buildActivityEntry,
  computeFieldDiff,
  writeActivityInTransaction,
} from '../../services/activity.js';
import { writeEventInTransaction } from '../../services/events.js';
import { prepareCardNoteLinkWrites } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import { resolveUserIdentifiers } from '../users.js';
import {
  TRACKED_CARD_DIFF_FIELDS,
  dedupeStrings,
  isLinkOnlyCardUpdate,
  nextMonotonicIso,
  resolveDueWrite,
  resolveResurfaceWriteOrThrow,
  type HandlerDeps,
} from './deps.js';
import { presentPublicCard } from './presenters.js';
import { resolveSortOrder } from './sorting.js';
import { extractTrelloShortLink } from './trello.js';

export async function updateCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard; warnings?: CardWriteWarning[] }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(UpdateCardInputSchema, rawInput, 'Invalid card update payload');
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const resolvedAssignedUserIds =
    input.assignedUserIds !== undefined
      ? await resolveUserIdentifiers(input.assignedUserIds, db)
      : undefined;
  const resolvedAwareUserIds =
    input.awareUserIds !== undefined
      ? await resolveUserIdentifiers(input.awareUserIds, db)
      : undefined;

  const updated = await db.runTransaction(async (tx) => {
    const { cardRef, card: existing } = await loadVisibleCardInTransaction(
      tx,
      db,
      auth.ownerUserId,
      cardId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    const txNow = getNow();
    const nowIso = nextMonotonicIso(existing.updatedAt, txNow);
    const title = input.title ?? existing.title;
    const description = input.description ?? existing.description;
    const status = input.status ?? existing.status;
    const tags = input.tags !== undefined ? normalizeTags(input.tags) : existing.tags;
    const assignedUserIds =
      resolvedAssignedUserIds !== undefined
        ? dedupeStrings(resolvedAssignedUserIds)
        : existing.assignedUserIds;
    const awareUserIds =
      resolvedAwareUserIds !== undefined
        ? dedupeStrings(resolvedAwareUserIds)
        : existing.awareUserIds;
    const visibleToUserIds = dedupeStrings([...assignedUserIds, ...awareUserIds]);

    if (visibleToUserIds.length === 0) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        'At least one assigned or aware user is required for card visibility',
      );
    }

    const tz = deps.householdTimezone ?? getConfig().householdTimezone;
    const normalizedDue = resolveDueWrite({
      due: input.due,
      dueInDays: input.dueInDays,
      dueHasTime: input.dueHasTime,
      existingDue: existing.due,
      existingDueHasTime: existing.dueHasTime,
      now: txNow,
      timeZone: tz,
    });
    const dueChanged =
      normalizedDue.due !== existing.due || normalizedDue.dueHasTime !== existing.dueHasTime;
    const due = normalizedDue.due;
    const trelloUrl = input.trelloUrl !== undefined ? input.trelloUrl : existing.trelloUrl;
    let trelloShortLink =
      input.trelloShortLink !== undefined ? input.trelloShortLink : existing.trelloShortLink;

    if (
      input.trelloUrl !== undefined &&
      input.trelloUrl !== existing.trelloUrl &&
      input.trelloUrl !== null &&
      input.trelloShortLink === undefined &&
      existing.trelloShortLink === null
    ) {
      trelloShortLink = extractTrelloShortLink(input.trelloUrl);
    }

    const existingLinksById = new Map(existing.links.map((lnk) => [lnk.id, lnk]));
    const links: LinkAttachment[] =
      input.links !== undefined
        ? input.links.map((item) => {
            const matchedLink = item.id ? existingLinksById.get(item.id) : undefined;
            return {
              id: matchedLink ? matchedLink.id : `lnk-${crypto.randomUUID()}`,
              url: item.url,
              label: item.label ?? null,
              createdAt: matchedLink?.createdAt ?? nowIso,
            };
          })
        : existing.links;

    const priorityWrite = resolvePriorityFloorWrite({
      storedFloor: existing.priorityScore,
      storedMode: existing.priorityEscalation,
      storedNotifiedAt: existing.priorityEscalatedNotifiedAt,
      ...(input.priorityScore !== undefined ? { sentPriorityScore: input.priorityScore } : {}),
      ...(input.priorityBaseScore !== undefined
        ? { sentPriorityBaseScore: input.priorityBaseScore }
        : {}),
      ...(input.priorityEscalation !== undefined
        ? { sentPriorityEscalation: input.priorityEscalation }
        : {}),
      due: existing.due,
      dueFirm: existing.dueFirm,
      dueHasTime: existing.dueHasTime,
      status: existing.status,
      archived: existing.archived,
      now: txNow,
      timeZone: tz,
      dueChanged,
    });
    const archived = input.archived !== undefined ? input.archived : existing.archived;
    const waitingOn = resolveCardWaitingOnWrite({
      input: input.waitingOn,
      existing: existing.waitingOn,
      status,
      archived,
      nowIso,
    });
    const resurface = resolveResurfaceWriteOrThrow({
      status,
      previousStatus: existing.status,
      archived,
      waitingOn,
      waitingOnExplicitlyCleared: input.waitingOn !== undefined && waitingOn === null,
      existing: {
        nextActionAt: existing.nextActionAt,
        nextActionReason: existing.nextActionReason,
        checkBackNotifiedAt: existing.checkBackNotifiedAt,
      },
      nextActionAt: input.nextActionAt,
      nextActionInDays: input.nextActionInDays,
      nextActionReason: input.nextActionReason,
      deferUntil: input.deferUntil,
      followUpAt: input.followUpAt,
      checkBackAt: input.checkBackAt,
      actionableFrom: input.actionableFrom,
      now: txNow,
      timeZone: tz,
    });
    const warnings = collectWaitingOnWarnings({
      waitingOn,
      nextActionAt: resurface.nextActionAt,
      status,
      archived,
      shouldWarn: input.waitingOn !== undefined || resurface.clearedExplicitly,
    });
    const linkOnly = isLinkOnlyCardUpdate(input);
    let linkedNoteIds = existing.linkedNoteIds;
    let writeNoteLinks: (() => void) | null = null;
    if (input.linkedNoteIds !== undefined) {
      const prepared = await prepareCardNoteLinkWrites({
        tx,
        db,
        auth,
        cardId,
        existingNoteIds: existing.linkedNoteIds,
        requestedNoteIds: input.linkedNoteIds,
        now: txNow,
      });
      linkedNoteIds = prepared.nextNoteIds;
      writeNoteLinks = () => {
        prepared.write(tx);
      };
    }

    const nextCard = CardSchema.parse({
      ...existing,
      title,
      description,
      status,
      tags,
      assignedUserIds,
      awareUserIds,
      visibleToUserIds,
      priorityScore: priorityWrite.priorityScore,
      priorityReason:
        input.priorityReason !== undefined ? input.priorityReason : existing.priorityReason,
      priorityEscalation: priorityWrite.priorityEscalation,
      priorityEscalatedNotifiedAt: priorityWrite.priorityEscalatedNotifiedAt,
      due,
      dueFirm: input.dueFirm !== undefined ? input.dueFirm : existing.dueFirm,
      dueHasTime: normalizedDue.dueHasTime,
      nextActionAt: resurface.nextActionAt,
      nextActionReason: resurface.nextActionReason,
      actionableFrom: resurface.actionableFrom,
      recurrence: input.recurrence !== undefined ? input.recurrence : existing.recurrence,
      pinned: input.pinned !== undefined ? input.pinned : existing.pinned,
      sortOrder: resolveSortOrder({
        existing: existing.sortOrder,
        explicit: input.sortOrder,
        statusChanged: status !== existing.status,
        archived: input.archived === true,
      }),
      deferUntil: resurface.deferUntil,
      followUpAt: resurface.followUpAt,
      waitingOn,
      checkBackAt: resurface.checkBackAt,
      checkBackNotifiedAt: resurface.checkBackChanged ? null : existing.checkBackNotifiedAt,
      archived,
      links,
      linkedNoteIds,
      trelloUrl,
      trelloShortLink,
      enteredStatusAt: status !== existing.status ? nowIso : existing.enteredStatusAt,
      lastTouchedAt: linkOnly ? existing.lastTouchedAt : nowIso,
      updatedAt: nowIso,
      searchTokens: buildSearchTokens({
        title,
        description,
        checklists: existing.checklists,
      }),
      dueSoonNotifiedAt: dueChanged ? null : existing.dueSoonNotifiedAt,
      overdueNotifiedAt: dueChanged ? null : existing.overdueNotifiedAt,
    });

    const diff = computeFieldDiff(existing, nextCard, TRACKED_CARD_DIFF_FIELDS);
    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: 'card.updated',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeNoteLinks?.();
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.updated',
      card: nextCard,
      auth,
      payload: { diff },
      note: input.note ?? null,
      timezone: tz,
      createdAt: nowIso,
    });

    return { nextCard, warnings, now: txNow, timeZone: tz };
  });

  const card = await presentPublicCard(db, auth.ownerUserId, updated.nextCard, {
    now: updated.now,
    timeZone: updated.timeZone,
  });
  return {
    card,
    ...(updated.warnings.length > 0 ? { warnings: updated.warnings } : {}),
  };
}

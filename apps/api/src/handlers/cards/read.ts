import { EntityIdSchema, type PublicCard } from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import { loadVisibleCard } from '../../lib/visibility.js';
import type { AuthContext } from '../../types/express.js';
import type { HandlerDeps } from './deps.js';
import { presentPublicCard } from './presenters.js';

export async function getCardByIdHandler(
  auth: AuthContext,
  rawCardId: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const db = deps.db ?? getDb();
  const clock = {
    now: (deps.now ?? (() => new Date()))(),
    timeZone: deps.householdTimezone ?? getConfig().householdTimezone,
  };

  const { card: visibleCard } = await loadVisibleCard(db, auth.ownerUserId, cardId);
  return {
    card: await presentPublicCard(db, auth.ownerUserId, visibleCard, clock),
  };
}

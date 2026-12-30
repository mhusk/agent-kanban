import { Router } from 'express';
import { getConfig, type AppConfig } from '../config.js';
import {
  confirmAttachmentUploadHandler,
  createAttachmentUploadUrlHandler,
  deleteCardAttachmentHandler,
  getAttachmentDownloadUrlHandler,
  listCardAttachmentsHandler,
  renameCardAttachmentHandler,
  resolveEmulatorApiBaseUrl,
} from '../handlers/attachments.js';
import {
  archiveCardHandler,
  changeCardStatusHandler,
  completeCardHandler,
  createCardHandler,
  getCardByIdHandler,
  getCardByTrelloHandler,
  listCardActivityHandler,
  listCardsHandler,
  listGlobalActivityHandler,
  listRecurringCardsHandler,
  rescoreCardHandler,
  searchCardsHandler,
  updateCardHandler,
} from '../handlers/cards.js';
import {
  addCardLinkHandler,
  addChecklistItemHandler,
  createChecklistHandler,
  deleteCardLinkHandler,
  deleteChecklistHandler,
  deleteChecklistItemHandler,
  reorderChecklistItemsHandler,
  updateChecklistHandler,
  updateChecklistItemHandler,
} from '../handlers/checklists.js';
import { addCardShipmentHandler, removeCardShipmentHandler } from '../handlers/shipments.js';
import { createCardCommentHandler, listCardCommentsHandler } from '../handlers/comments.js';
import {
  bulkCompleteCardsHandler,
  bulkUpdateCardsHandler,
  bulkUpdatePrioritiesHandler,
  smartQueryCardsHandler,
  workspaceSnapshotHandler,
} from '../handlers/priorities.js';
import { resolvePublicOrigin } from '../lib/origin.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { normalizeIdempotencyKey } from '../services/idempotency.js';
import { asyncRoute, requireReqAuth, sendIdempotent } from './routeUtils.js';

export function createCardsRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );

  router.post(
    '/cards',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const config = configOverride ?? getConfig();
      const result = await createCardHandler(auth, req.body, {
        idempotencyKey,
        publicOrigin: resolvePublicOrigin(req, config),
        householdTimezone: config.householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.get(
    '/cards',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await listCardsHandler(auth, req.query, { householdTimezone });
      res.status(200).json(result);
    }),
  );

  // Registered before /cards/:id so "by-trello" and "search" are not captured as card IDs.
  router.get(
    '/cards/by-trello',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await getCardByTrelloHandler(auth, req.query, { householdTimezone });
      res.status(200).json(result);
    }),
  );

  router.get(
    '/cards/search',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await searchCardsHandler(auth, req.query, { householdTimezone });
      res.status(200).json(result);
    }),
  );

  router.get(
    '/cards/smart',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await smartQueryCardsHandler(auth, req.query, { householdTimezone });
      res.status(200).json(result);
    }),
  );

  // Registered before /cards/:id so "recurring" is not captured as a card ID.
  router.get(
    '/cards/recurring',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await listRecurringCardsHandler(auth, req.query, { householdTimezone });
      res.status(200).json(result);
    }),
  );

  router.patch(
    '/cards/priorities',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await bulkUpdatePrioritiesHandler(auth, req.body, {
        idempotencyKey,
        householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.patch(
    '/cards/bulk',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await bulkUpdateCardsHandler(auth, req.body, {
        idempotencyKey,
        householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.post(
    '/cards/bulk/complete',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await bulkCompleteCardsHandler(auth, req.body, {
        idempotencyKey,
        householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.get(
    '/workspace/snapshot',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await workspaceSnapshotHandler(auth, {
        householdTimezone,
        query: req.query,
      });
      res.status(200).json(result);
    }),
  );

  router.get(
    '/cards/:id',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await getCardByIdHandler(auth, req.params.id, { householdTimezone });
      res.status(200).json(result);
    }),
  );

  router.patch(
    '/cards/:id',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await updateCardHandler(auth, req.params.id, req.body, {
        householdTimezone,
      });
      res.status(200).json(result);
    }),
  );

  router.post(
    '/cards/:id/status',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await changeCardStatusHandler(auth, req.params.id, req.body, {
        householdTimezone,
      });
      res.status(200).json(result);
    }),
  );

  router.post(
    '/cards/:id/archive',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await archiveCardHandler(auth, req.params.id, req.body, {
        householdTimezone,
      });
      res.status(200).json(result);
    }),
  );

  router.post(
    '/cards/:id/complete',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await completeCardHandler(auth, req.params.id, req.body, {
        idempotencyKey,
        householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.post(
    '/cards/:id/rescore',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await rescoreCardHandler(auth, req.params.id, req.body, {
        householdTimezone,
      });
      res.status(200).json(result);
    }),
  );

  router.get(
    '/cards/:id/comments',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listCardCommentsHandler(auth, req.params.id);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/cards/:id/comments',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await createCardCommentHandler(auth, req.params.id, req.body, {
        idempotencyKey,
        householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.get(
    '/cards/:id/activity',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listCardActivityHandler(auth, req.params.id, req.query);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/cards/:id/checklists',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await createChecklistHandler(auth, req.params.id, req.body, {
        idempotencyKey,
        householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.patch(
    '/cards/:id/checklists/:checklistId',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await updateChecklistHandler(
        auth,
        req.params.id,
        req.params.checklistId,
        req.body,
        {
          idempotencyKey,
          householdTimezone,
        },
      );
      sendIdempotent(res, result);
    }),
  );

  router.delete(
    '/cards/:id/checklists/:checklistId',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await deleteChecklistHandler(
        auth,
        req.params.id,
        req.params.checklistId,
        req.body,
        {
          idempotencyKey,
          householdTimezone,
        },
      );
      sendIdempotent(res, result);
    }),
  );

  router.post(
    '/cards/:id/checklists/:checklistId/items',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await addChecklistItemHandler(
        auth,
        req.params.id,
        req.params.checklistId,
        req.body,
        {
          idempotencyKey,
          householdTimezone,
        },
      );
      sendIdempotent(res, result);
    }),
  );

  router.post(
    '/cards/:id/checklists/:checklistId/items/reorder',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await reorderChecklistItemsHandler(
        auth,
        req.params.id,
        req.params.checklistId,
        req.body,
        {
          idempotencyKey,
          householdTimezone,
        },
      );
      sendIdempotent(res, result);
    }),
  );

  router.patch(
    '/cards/:id/checklists/:checklistId/items/:itemId',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await updateChecklistItemHandler(
        auth,
        req.params.id,
        req.params.checklistId,
        req.params.itemId,
        req.body,
        {
          idempotencyKey,
          householdTimezone,
        },
      );
      sendIdempotent(res, result);
    }),
  );

  router.delete(
    '/cards/:id/checklists/:checklistId/items/:itemId',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await deleteChecklistItemHandler(
        auth,
        req.params.id,
        req.params.checklistId,
        req.params.itemId,
        req.body,
        {
          idempotencyKey,
          householdTimezone,
        },
      );
      sendIdempotent(res, result);
    }),
  );

  router.post(
    '/cards/:id/links',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await addCardLinkHandler(auth, req.params.id, req.body, {
        idempotencyKey,
        householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.post(
    '/cards/:id/shipments',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await addCardShipmentHandler(auth, req.params.id, req.body);
      res.status(201).json(result);
    }),
  );

  router.delete(
    '/cards/:id/shipments/:trackingNumber',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await removeCardShipmentHandler(
        auth,
        req.params.id,
        req.params.trackingNumber,
        req.body,
      );
      res.status(200).json(result);
    }),
  );

  router.delete(
    '/cards/:id/links/:linkId',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const householdTimezone = (configOverride ?? getConfig()).householdTimezone;
      const result = await deleteCardLinkHandler(auth, req.params.id, req.params.linkId, req.body, {
        idempotencyKey,
        householdTimezone,
      });
      sendIdempotent(res, result);
    }),
  );

  router.get(
    '/activity',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listGlobalActivityHandler(auth, req.query);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/cards/:id/attachments/upload-url',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await createAttachmentUploadUrlHandler(auth, req.params.id, req.body, {
        ...(configOverride ? { config: configOverride } : {}),
        emulatorBaseUrl: resolveEmulatorApiBaseUrl(req),
      });
      res.status(201).json(result);
    }),
  );

  router.post(
    '/cards/:id/attachments/:attachmentId/confirm',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await confirmAttachmentUploadHandler(
        auth,
        req.params.id,
        req.params.attachmentId,
        configOverride ? { config: configOverride } : undefined,
      );
      res.status(201).json(result);
    }),
  );

  router.get(
    '/cards/:id/attachments',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listCardAttachmentsHandler(
        auth,
        req.params.id,
        configOverride ? { config: configOverride } : undefined,
      );
      res.status(200).json(result);
    }),
  );

  router.get(
    '/cards/:id/attachments/:attachmentId/download-url',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await getAttachmentDownloadUrlHandler(
        auth,
        req.params.id,
        req.params.attachmentId,
        {
          ...(configOverride ? { config: configOverride } : {}),
          emulatorBaseUrl: resolveEmulatorApiBaseUrl(req),
        },
      );
      res.status(200).json(result);
    }),
  );

  router.patch(
    '/cards/:id/attachments/:attachmentId',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await renameCardAttachmentHandler(
        auth,
        req.params.id,
        req.params.attachmentId,
        req.body,
        configOverride ? { config: configOverride } : undefined,
      );
      res.status(200).json(result);
    }),
  );

  router.delete(
    '/cards/:id/attachments/:attachmentId',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await deleteCardAttachmentHandler(
        auth,
        req.params.id,
        req.params.attachmentId,
        configOverride ? { config: configOverride } : undefined,
      );
      res.status(200).json(result);
    }),
  );

  return router;
}

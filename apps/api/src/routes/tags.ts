import { Router } from 'express';
import type { AppConfig } from '../config.js';
import { listTagsHandler, renameTagHandler } from '../handlers/tags.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { normalizeIdempotencyKey } from '../services/idempotency.js';
import { asyncRoute, requireReqAuth, sendIdempotent } from './routeUtils.js';

export function createTagsRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );

  router.get(
    '/tags',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listTagsHandler(auth, req.query);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/tags/rename',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const result = await renameTagHandler(auth, req.body, { idempotencyKey });
      sendIdempotent(res, result);
    }),
  );

  return router;
}

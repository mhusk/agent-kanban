import { Router } from 'express';
import type { AppConfig } from '../config.js';
import { listEventsHandler } from '../handlers/events.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncRoute, requireReqAuth } from './routeUtils.js';

export function createEventsRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );

  router.get(
    '/events',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listEventsHandler(auth, req.query);
      res.status(200).json(result);
    }),
  );

  return router;
}

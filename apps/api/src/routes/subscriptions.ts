import { Router } from 'express';
import type { AppConfig } from '../config.js';
import {
  createSubscriptionHandler,
  deleteSubscriptionHandler,
  listSubscriptionsHandler,
  updateSubscriptionHandler,
} from '../handlers/subscriptions.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncRoute, requireReqAuth } from './routeUtils.js';

export function createSubscriptionsRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );
  const deps = configOverride ? { config: configOverride } : undefined;

  router.get(
    '/subscriptions',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listSubscriptionsHandler(auth, deps);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/subscriptions',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await createSubscriptionHandler(auth, req.body, deps);
      res.status(201).json(result);
    }),
  );

  router.patch(
    '/subscriptions/:id',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await updateSubscriptionHandler(auth, req.params.id, req.body, deps);
      res.status(200).json(result);
    }),
  );

  router.delete(
    '/subscriptions/:id',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await deleteSubscriptionHandler(auth, req.params.id, deps);
      res.status(200).json(result);
    }),
  );

  return router;
}

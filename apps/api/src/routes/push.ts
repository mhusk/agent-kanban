import { Router } from 'express';
import type { AppConfig } from '../config.js';
import { createAuthMiddleware, requireHumanAuth } from '../middleware/auth.js';
import {
  ackPushUnread,
  deletePushSubscription,
  getPushConfig,
  sendTestPush,
  upsertPushSubscription,
} from '../services/webPush.js';
import { asyncRoute, requireReqAuth } from './routeUtils.js';

export function createPushRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );
  const deps = configOverride ? { config: configOverride } : undefined;

  router.get(
    '/push/config',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await getPushConfig(auth, deps);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/push/subscriptions',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await upsertPushSubscription(auth, req.body, deps);
      res.status(200).json(result);
    }),
  );

  router.delete(
    '/push/subscriptions',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await deletePushSubscription(auth, req.body, deps);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/push/ack',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await ackPushUnread(auth, deps);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/push/test',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await sendTestPush(auth, deps);
      res.status(200).json(result);
    }),
  );

  return router;
}

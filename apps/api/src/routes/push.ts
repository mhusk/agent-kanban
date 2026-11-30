import { Router, type NextFunction, type Request, type Response } from 'express';
import type { AppConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { createAuthMiddleware, requireHumanAuth } from '../middleware/auth.js';
import {
  ackPushUnread,
  deletePushSubscription,
  getPushConfig,
  sendTestPush,
  upsertPushSubscription,
} from '../services/webPush.js';
import type { AuthContext } from '../types/express.js';

function requireReqAuth(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  return req.auth;
}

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
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const auth = requireReqAuth(req);
          const result = await getPushConfig(auth, deps);
          res.status(200).json(result);
        } catch (error) {
          next(error);
        }
      })();
    },
  );

  router.post(
    '/push/subscriptions',
    requireAuth,
    requireHumanAuth,
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const auth = requireReqAuth(req);
          const result = await upsertPushSubscription(auth, req.body, deps);
          res.status(200).json(result);
        } catch (error) {
          next(error);
        }
      })();
    },
  );

  router.delete(
    '/push/subscriptions',
    requireAuth,
    requireHumanAuth,
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const auth = requireReqAuth(req);
          const result = await deletePushSubscription(auth, req.body, deps);
          res.status(200).json(result);
        } catch (error) {
          next(error);
        }
      })();
    },
  );

  router.post(
    '/push/ack',
    requireAuth,
    requireHumanAuth,
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const auth = requireReqAuth(req);
          const result = await ackPushUnread(auth, deps);
          res.status(200).json(result);
        } catch (error) {
          next(error);
        }
      })();
    },
  );

  router.post(
    '/push/test',
    requireAuth,
    requireHumanAuth,
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const auth = requireReqAuth(req);
          const result = await sendTestPush(auth, deps);
          res.status(200).json(result);
        } catch (error) {
          next(error);
        }
      })();
    },
  );

  return router;
}

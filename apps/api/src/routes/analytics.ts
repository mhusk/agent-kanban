import { Router, type NextFunction, type Request, type Response } from 'express';
import type { AppConfig } from '../config.js';
import { weeklyAnalyticsHandler } from '../handlers/analytics.js';
import { AppError } from '../lib/errors.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import type { AuthContext } from '../types/express.js';

function requireReqAuth(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  return req.auth;
}

export function createAnalyticsRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );
  const householdTimezone = configOverride?.householdTimezone;

  router.get(
    '/analytics/weekly',
    requireAuth,
    (req: Request, res: Response, next: NextFunction) => {
      void (async () => {
        try {
          const auth = requireReqAuth(req);
          const result = await weeklyAnalyticsHandler(auth, req.query, {
            ...(householdTimezone !== undefined ? { householdTimezone } : {}),
          });
          res.status(200).json(result);
        } catch (error) {
          next(error);
        }
      })();
    },
  );

  return router;
}

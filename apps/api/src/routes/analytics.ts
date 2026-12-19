import { Router } from 'express';
import type { AppConfig } from '../config.js';
import { weeklyAnalyticsHandler } from '../handlers/analytics.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { asyncRoute, requireReqAuth } from './routeUtils.js';

export function createAnalyticsRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );
  const householdTimezone = configOverride?.householdTimezone;

  router.get(
    '/analytics/weekly',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await weeklyAnalyticsHandler(auth, req.query, {
        ...(householdTimezone !== undefined ? { householdTimezone } : {}),
      });
      res.status(200).json(result);
    }),
  );

  return router;
}

import { Router } from 'express';
import type { AppConfig } from '../config.js';
import {
  createAgentConnectionHandler,
  listAgentConnectionsHandler,
  reenableAgentConnectionHandler,
  revokeAgentConnectionHandler,
  rotateAgentConnectionHandler,
  updateAgentConnectionHandler,
} from '../handlers/agentConnections.js';
import { createAuthMiddleware, requireHumanAuth } from '../middleware/auth.js';
import { asyncRoute, requireReqAuth } from './routeUtils.js';

export function createAgentConnectionsRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );

  router.get(
    '/agent-connections',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listAgentConnectionsHandler(auth);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/agent-connections',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await createAgentConnectionHandler(auth, req.body);
      res.status(201).json(result);
    }),
  );

  router.patch(
    '/agent-connections/:id',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await updateAgentConnectionHandler(auth, req.params.id, req.body);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/agent-connections/:id/rotate',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await rotateAgentConnectionHandler(auth, req.params.id);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/agent-connections/:id/reenable',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await reenableAgentConnectionHandler(auth, req.params.id);
      res.status(200).json(result);
    }),
  );

  router.delete(
    '/agent-connections/:id',
    requireAuth,
    requireHumanAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await revokeAgentConnectionHandler(
        auth,
        req.params.id,
        configOverride ? { config: configOverride } : undefined,
      );
      res.status(200).json(result);
    }),
  );

  return router;
}

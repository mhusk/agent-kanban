import { Router } from 'express';
import type { AppConfig } from '../config.js';
import {
  archiveNoteHandler,
  createNoteHandler,
  exportNotesHandler,
  getNoteHandler,
  listNotesHandler,
  searchNotesHandler,
  updateNoteHandler,
} from '../handlers/notes.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { normalizeIdempotencyKey } from '../services/idempotency.js';
import { asyncRoute, requireReqAuth, sendIdempotent } from './routeUtils.js';

export function createNotesRouter(configOverride?: AppConfig): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(
    configOverride ? { getConfigFn: () => configOverride } : undefined,
  );

  router.get(
    '/notes',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await listNotesHandler(auth, req.query);
      res.status(200).json(result);
    }),
  );

  router.get(
    '/notes/search',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await searchNotesHandler(auth, req.query);
      res.status(200).json(result);
    }),
  );

  router.get(
    '/notes/export',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await exportNotesHandler(auth, req.query);
      res.status(200).json(result);
    }),
  );

  router.get(
    '/notes/:id',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await getNoteHandler(auth, req.params.id);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/notes',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const idempotencyKey = normalizeIdempotencyKey(req.header('idempotency-key'));
      const result = await createNoteHandler(auth, req.body, { idempotencyKey });
      sendIdempotent(res, result);
    }),
  );

  router.patch(
    '/notes/:id',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await updateNoteHandler(auth, req.params.id, req.body);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/notes/:id/archive',
    requireAuth,
    asyncRoute(async (req, res) => {
      const auth = requireReqAuth(req);
      const result = await archiveNoteHandler(auth, req.params.id, req.body);
      res.status(200).json(result);
    }),
  );

  return router;
}

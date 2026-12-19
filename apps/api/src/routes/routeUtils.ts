import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { AppError } from '../lib/errors.js';
import type { AuthContext } from '../types/express.js';

/**
 * Returns the authenticated caller set by the auth middleware, or throws 401.
 * Use inside route handlers that are mounted behind `requireAuth`.
 */
export function requireReqAuth(req: Request): AuthContext {
  if (!req.auth) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  return req.auth;
}

/**
 * Wraps an async Express handler so a thrown error or rejected promise is
 * passed to `next(error)` and reaches the shared error middleware.
 * Express 4 does not do this on its own.
 */
export function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

/** Body and status returned by idempotent write handlers. */
export interface IdempotentResult {
  status: number;
  body: unknown;
  replayed: boolean;
}

/**
 * Sends an idempotent handler result, adding `X-Idempotent-Replay: true`
 * when the response was replayed from a stored idempotency record.
 */
export function sendIdempotent(res: Response, result: IdempotentResult): void {
  if (result.replayed) {
    res.setHeader('X-Idempotent-Replay', 'true');
  }
  res.status(result.status).json(result.body);
}

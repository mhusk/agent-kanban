import crypto from 'node:crypto';
import type { Ship24Snapshot } from '@agent-kanban/shared';
import { parseShip24WebhookPayload } from '@agent-kanban/shared';
import { logCaughtError } from '../lib/errorLog.js';

export interface Ship24WebhookRequest {
  header(name: string): string | undefined;
  body: unknown;
}

export interface Ship24WebhookResponse {
  status(code: number): Ship24WebhookResponse;
  json(body: unknown): void;
}

export interface Ship24WebhookDeps {
  readSecret: () => string | null;
  apply: (snapshot: Ship24Snapshot) => Promise<void>;
}

/**
 * Compares the Bearer token to the webhook secret.
 * Both sides are hashed first so the compare does not depend on token length.
 */
export function bearerSecretMatches(authorization: string | undefined, secret: string): boolean {
  if (authorization === undefined || secret.length === 0) {
    return false;
  }
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  const presented = match?.[1];
  if (presented === undefined) {
    return false;
  }
  const presentedHash = crypto.createHash('sha256').update(presented).digest();
  const secretHash = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(presentedHash, secretHash);
}

function readJsonBody(body: unknown): unknown {
  if (typeof body !== 'string') {
    return body ?? {};
  }
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return {};
  }
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return {};
  }
}

export async function handleShip24Webhook(
  req: Ship24WebhookRequest,
  res: Ship24WebhookResponse,
  deps: Ship24WebhookDeps,
): Promise<void> {
  const secret = deps.readSecret();
  const authorization = req.header('authorization');
  if (secret === null || !bearerSecretMatches(authorization, secret)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const snapshots = parseShip24WebhookPayload(readJsonBody(req.body)).slice(0, 50);
  if (snapshots.length === 0) {
    res.status(200).json({ received: true });
    return;
  }

  try {
    for (const snapshot of snapshots) {
      await deps.apply(snapshot);
    }
    res.status(200).json({ received: true });
  } catch (error) {
    logCaughtError('Ship24 webhook processing failed', error, {
      method: 'POST',
      route: '/webhooks/ship24',
    });
    res.status(500).json({ error: 'Processing failed' });
  }
}

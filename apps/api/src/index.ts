import { defineSecret } from 'firebase-functions/params';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { EventSchema, type Event } from '@agent-kanban/shared';
import { createApp } from './app.js';
import { getConfig } from './config.js';
import { handleShip24Webhook } from './handlers/ship24Webhook.js';
import { logCaughtError, safeLogId } from './lib/errorLog.js';
import { getDb } from './lib/firebase.js';
import { readBoundSecret, ship24ApiKey, ship24WebhookSecret } from './lib/ship24Secrets.js';
import { runDailyMaintenance } from './jobs/dailyMaintenance.js';
import { runDueScanner } from './jobs/dueScanner.js';
import { applyShip24Snapshot, runShip24Poll } from './services/ship24Sync.js';
import {
  dispatchEventWebhooks,
  processDueWebhookRetries,
  WEBHOOK_RETRY_SCHEDULE,
} from './services/webhookDispatcher.js';
import { dispatchEventPush } from './services/webPush.js';

const webhookEncryptionKey = defineSecret('WEBHOOK_ENCRYPTION_KEY');
const vapidPrivateKey = defineSecret('VAPID_PRIVATE_KEY');

// Validate environment configuration & strict emulator auth guard at startup.
getConfig();

const app = createApp();

export const api = onRequest(
  {
    region: 'us-central1',
    memory: '512MiB',
    // 512MiB is assigned 1 CPU on 2nd gen, so concurrency stays at the default of 80.
    // Two instances cover the web UI and agents, including an overlapping cold start.
    // No minimum is set, so the function still scales to zero.
    maxInstances: 2,
    secrets: [webhookEncryptionKey, vapidPrivateKey, ship24ApiKey],
  },
  app,
);

export const ship24Webhook = onRequest(
  {
    region: 'us-central1',
    memory: '256MiB',
    maxInstances: 2,
    invoker: 'public',
    secrets: [ship24WebhookSecret],
  },
  async (req, res) => {
    await handleShip24Webhook(
      {
        header: (name) => req.get(name),
        body: req.body,
      },
      res,
      {
        readSecret: () => readBoundSecret(ship24WebhookSecret),
        apply: async (snapshot) => {
          await applyShip24Snapshot(getDb(), snapshot);
        },
      },
    );
  },
);

export async function processCreatedEvent(
  event: Event,
  deps: {
    dispatchWebhooks?: (event: Event) => Promise<unknown>;
    dispatchPush?: (event: Event) => Promise<unknown>;
  } = {},
): Promise<void> {
  const runWebhooks = deps.dispatchWebhooks ?? dispatchEventWebhooks;
  const runPush = deps.dispatchPush ?? dispatchEventPush;
  await runWebhooks(event);
  try {
    await runPush(event);
  } catch (error) {
    const eventId = safeLogId(event.id) ?? 'unknown';
    logCaughtError(`Push dispatch failed for event ${eventId}`, error);
  }
}

export const onEventCreated = onDocumentCreated(
  {
    document: 'events/{eventId}',
    region: 'us-central1',
    memory: '256MiB',
    secrets: [webhookEncryptionKey, vapidPrivateKey],
  },
  async (snapEvent) => {
    const rawData = snapEvent.data?.data();
    if (!rawData) {
      return;
    }
    const parsed = EventSchema.safeParse({
      ...rawData,
      id: snapEvent.params.eventId,
    });
    if (!parsed.success) {
      const eventId = safeLogId(snapEvent.params.eventId) ?? 'unknown';
      logCaughtError(`Invalid event document ${eventId}`, parsed.error);
      return;
    }
    await processCreatedEvent(parsed.data);
  },
);

export const retryWebhooks = onSchedule(
  {
    schedule: WEBHOOK_RETRY_SCHEDULE,
    region: 'us-central1',
    memory: '256MiB',
    secrets: [webhookEncryptionKey],
  },
  async () => {
    await processDueWebhookRetries(new Date());
  },
);

export const scanDueCards = onSchedule(
  {
    schedule: 'every 15 minutes',
    region: 'us-central1',
    memory: '256MiB',
  },
  async () => {
    await runDueScanner(new Date());
  },
);

export const pollShip24 = onSchedule(
  {
    schedule: '15 9 * * *',
    timeZone: 'UTC',
    region: 'us-central1',
    memory: '256MiB',
    timeoutSeconds: 180,
    secrets: [ship24ApiKey],
  },
  async () => {
    await runShip24Poll(new Date());
  },
);

export const dailyMaintenance = onSchedule(
  {
    schedule: '0 8 * * *',
    region: 'us-central1',
    memory: '256MiB',
  },
  async () => {
    await runDailyMaintenance(new Date());
  },
);

import type { Application } from 'express';
import { defineSecret } from 'firebase-functions/params';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { EventSchema, type Event } from '@agent-kanban/shared';
import { createApp } from './app.js';
import { getConfig } from './config.js';
import { logCaughtError, safeLogId } from './lib/errorLog.js';
import { ship24ApiKey, ship24WebhookSecret } from './lib/ship24Secrets.js';
import { runDailyMaintenance } from './jobs/dailyMaintenance.js';
import { runDueScanner } from './jobs/dueScanner.js';
import { runShip24Poll } from './services/ship24Sync.js';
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

// Lazily build Express so scheduled and event-triggered functions in this bundle
// do not pay router construction overhead on cold start.
let cachedApp: Application | null = null;
function getApiApp(): Application {
  if (cachedApp === null) {
    cachedApp = createApp();
  }
  return cachedApp;
}

export const api = onRequest(
  {
    region: 'us-central1',
    memory: '512MiB',
    // 512MiB is assigned 1 CPU on 2nd gen, so concurrency stays at the default of 80.
    // Two instances cover the web UI and agents, including an overlapping cold start.
    // No minimum is set, so the function still scales to zero.
    maxInstances: 2,
    secrets: [webhookEncryptionKey, vapidPrivateKey, ship24ApiKey, ship24WebhookSecret],
  },
  (req, res) => {
    getApiApp()(req, res);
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
    cpu: 'gcf_gen1',
    concurrency: 1,
    maxInstances: 2,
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

export interface QuarterHourMaintenanceDeps {
  scanDue?: (now: Date) => Promise<unknown>;
  retryWebhooks?: (now: Date) => Promise<unknown>;
  logError?: (context: string, error: unknown) => void;
}

export async function runQuarterHourMaintenance(
  now: Date = new Date(),
  deps: QuarterHourMaintenanceDeps = {},
): Promise<void> {
  const scanDue = deps.scanDue ?? ((at) => runDueScanner(at));
  const retryWebhooks = deps.retryWebhooks ?? ((at) => processDueWebhookRetries(at));
  const logError = deps.logError ?? logCaughtError;
  let hasError = false;
  let firstError: unknown = null;

  try {
    await scanDue(now);
  } catch (error) {
    logError('Due card scan failed', error);
    hasError = true;
    firstError = error;
  }

  try {
    await retryWebhooks(now);
  } catch (error) {
    logError('Webhook retry sweep failed', error);
    if (!hasError) {
      hasError = true;
      firstError = error;
    }
  }

  if (hasError) {
    throw firstError;
  }
}

export const scanDueCards = onSchedule(
  {
    schedule: WEBHOOK_RETRY_SCHEDULE,
    region: 'us-central1',
    memory: '256MiB',
    cpu: 'gcf_gen1',
    concurrency: 1,
    maxInstances: 1,
    secrets: [webhookEncryptionKey],
  },
  async () => {
    await runQuarterHourMaintenance(new Date());
  },
);

export interface DailyJobsDeps {
  runMaintenance?: (now: Date) => Promise<unknown>;
  pollShip24?: (now: Date) => Promise<unknown>;
  logError?: (context: string, error: unknown) => void;
}

export async function runDailyJobs(
  now: Date = new Date(),
  deps: DailyJobsDeps = {},
): Promise<void> {
  const runMaintenance = deps.runMaintenance ?? ((at) => runDailyMaintenance(at));
  const pollShip24 = deps.pollShip24 ?? ((at) => runShip24Poll(at));
  const logError = deps.logError ?? logCaughtError;
  let hasError = false;
  let firstError: unknown = null;

  try {
    await runMaintenance(now);
  } catch (error) {
    logError('Daily maintenance failed', error);
    hasError = true;
    firstError = error;
  }

  try {
    await pollShip24(now);
  } catch (error) {
    logError('Ship24 poll failed', error);
    if (!hasError) {
      hasError = true;
      firstError = error;
    }
  }

  if (hasError) {
    throw firstError;
  }
}

export const dailyMaintenance = onSchedule(
  {
    schedule: '0 8 * * *',
    timeZone: 'UTC',
    region: 'us-central1',
    memory: '256MiB',
    cpu: 'gcf_gen1',
    concurrency: 1,
    maxInstances: 1,
    timeoutSeconds: 180,
    secrets: [ship24ApiKey],
  },
  async () => {
    await runDailyJobs(new Date());
  },
);

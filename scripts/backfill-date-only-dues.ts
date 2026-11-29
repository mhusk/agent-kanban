import { pathToFileURL } from 'node:url';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { extractDueCalendarDate, isIsoDateOnly } from '@agent-kanban/shared';

export interface BackfillDueChange {
  from: string;
  to: string;
}

export interface BackfillArgs {
  apply: boolean;
  projectId?: string;
  help: boolean;
}

const USAGE_TEXT = `Usage:
  pnpm exec tsx scripts/backfill-date-only-dues.ts [--project <firebaseProjectId>] [--apply]

By default this script runs in dry-run mode and logs cards that would be updated.
Pass --apply to write normalized plain YYYY-MM-DD due strings to Firestore.

Environment variable fallbacks:
  FIREBASE_PROJECT_ID / GCLOUD_PROJECT / FIRESTORE_EMULATOR_HOST
`;

export function parseBackfillArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): BackfillArgs {
  let apply = false;
  let help = false;
  let projectId = env.FIREBASE_PROJECT_ID?.trim() || env.GCLOUD_PROJECT?.trim() || undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--project') {
      const val = argv[i + 1];
      if (!val || val.startsWith('--')) {
        throw new Error('Missing value for flag --project');
      }
      projectId = val;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { apply, projectId, help };
}

/**
 * Computes whether a stored card with `dueHasTime: false` has a legacy timestamp
 * `due` that should be normalized to plain `YYYY-MM-DD`.
 */
export function computeBackfillDueUpdate(card: {
  due?: unknown;
  dueHasTime?: unknown;
}): BackfillDueChange | null {
  if (card.dueHasTime !== false || typeof card.due !== 'string') {
    return null;
  }

  const trimmed = card.due.trim();
  if (trimmed.length === 0 || isIsoDateOnly(trimmed)) {
    return null;
  }

  const to = extractDueCalendarDate(trimmed, false, 'UTC');
  return { from: trimmed, to };
}

export async function backfillDateOnlyDues(
  db: Firestore,
  options: { apply?: boolean; log?: (line: string) => void } = {},
): Promise<{ scanned: number; matched: number; updated: number }> {
  const apply = options.apply ?? false;
  const log = options.log ?? ((line: string) => console.log(line));
  const snap = await db.collection('cards').get();

  let matched = 0;
  let updated = 0;
  let batch = db.batch();
  let batchCount = 0;

  for (const doc of snap.docs) {
    const data = doc.data();
    const change = computeBackfillDueUpdate({
      due: data.due,
      dueHasTime: data.dueHasTime,
    });
    if (!change) {
      continue;
    }

    matched += 1;
    log(`${apply ? 'UPDATE' : 'DRY_RUN'} ${doc.id}: ${change.from} -> ${change.to}`);

    if (apply) {
      batch.update(doc.ref, { due: change.to });
      batchCount += 1;
      updated += 1;
      if (batchCount >= 400) {
        await batch.commit();
        batch = db.batch();
        batchCount = 0;
      }
    }
  }

  if (apply && batchCount > 0) {
    await batch.commit();
  }

  log(
    `Backfill complete (mode=${apply ? 'apply' : 'dry-run'}): scanned=${snap.size} matched=${matched} updated=${updated}`,
  );
  return { scanned: snap.size, matched, updated };
}

function initTargetFirestore(projectId?: string): Firestore {
  const isEmulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST?.trim());
  const resolvedProjectId = projectId ?? (isEmulator ? 'demo-agent-kanban' : undefined);

  if (!isEmulator && !resolvedProjectId) {
    throw new Error(
      'Missing Firebase project ID. Provide --project <id> or set FIREBASE_PROJECT_ID (or FIRESTORE_EMULATOR_HOST for local emulator).',
    );
  }

  const app =
    getApps().length > 0
      ? getApp()
      : initializeApp(resolvedProjectId ? { projectId: resolvedProjectId } : undefined);
  const db = getFirestore(app);
  db.settings({ ignoreUndefinedProperties: true });
  return db;
}

async function main(): Promise<void> {
  const args = parseBackfillArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE_TEXT);
    return;
  }

  const db = initTargetFirestore(args.projectId);
  await backfillDateOnlyDues(db, { apply: args.apply });
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((error: unknown) => {
    console.error('Backfill failed:', error instanceof Error ? error.message : error);
    console.error('');
    console.error(USAGE_TEXT);
    process.exitCode = 1;
  });
}

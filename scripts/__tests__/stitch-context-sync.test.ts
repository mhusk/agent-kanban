import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DRY_RUN_PLACEHOLDER_WORKSPACE_ID,
  FIRESTORE_TELEMETRY_DATA_SOURCE,
  FIRESTORE_TELEMETRY_SCHEMA,
  FIRESTORE_TELEMETRY_STREAM,
  PRODUCTION_LOGS_DATA_SOURCE,
  PRODUCTION_LOGS_SCHEMA,
  PRODUCTION_LOGS_STREAM,
  aggregateProductionLogs,
  aggregateTimeSeries,
  analyzeFirestoreIndexes,
  buildFirestoreTelemetryPayload,
  buildProductionLogsPayload,
  collectFirestoreMetrics,
  computePercentile,
  discoverApiRoutes,
  extractContextList,
  findMatchingContextId,
  parseCliArgs,
  runContextSync,
  syncContextToStitch,
} from '../stitch-context-sync.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const TEST_WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitch-context-sync-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('parseCliArgs', () => {
  it('uses defaults and env fallbacks', () => {
    const opts = parseCliArgs([], {});
    expect(opts.dryRun).toBe(false);
    expect(opts.workspace).toBe('');
    expect(opts.lookbackDays).toBe(7);
    expect(opts.ttlDays).toBe(14);
  });

  it('parses CLI flags overriding environment variables', () => {
    const opts = parseCliArgs(
      [
        '--dry-run',
        '--skip-gcp',
        '--workspace',
        'ws-custom',
        '--project=proj-1',
        '--days',
        '14',
        '--ttl-days=30',
      ],
      { STITCH_WORKSPACE_ID: 'ws-env', GCP_PROJECT_ID: 'proj-env' },
    );
    expect(opts.dryRun).toBe(true);
    expect(opts.skipGcp).toBe(true);
    expect(opts.workspace).toBe('ws-custom');
    expect(opts.project).toBe('proj-1');
    expect(opts.lookbackDays).toBe(14);
    expect(opts.ttlDays).toBe(30);
  });

  it('rejects unknown arguments and invalid numeric values', () => {
    expect(() => parseCliArgs(['--unknown-flag'], {})).toThrow(/Unknown CLI argument/);
    expect(() => parseCliArgs(['--days', '0'], {})).toThrow(/Invalid --days/);
  });
});

describe('discoverApiRoutes', () => {
  it('discovers production and emulator routes from the real repository', () => {
    const routes = discoverApiRoutes(REPO_ROOT);
    const keys = new Set(routes.map((r) => r.key));

    expect(keys.has('GET /api/health')).toBe(true);
    expect(keys.has('POST /webhooks/ship24')).toBe(true);
    expect(keys.has('POST /mcp')).toBe(true);
    expect(keys.has('GET /api/cards')).toBe(true);
    expect(keys.has('GET /api/cards/:id')).toBe(true);
    expect(keys.has('GET /api/analytics/weekly')).toBe(true);
    expect(keys.has('GET /.well-known/oauth-protected-resource')).toBe(true);

    const emulatorRoutes = routes.filter((r) => r.emulatorOnly);
    expect(emulatorRoutes.some((r) => r.route === '/api/emulator/storage')).toBe(true);
    expect(emulatorRoutes.some((r) => r.sourceFile.endsWith('devAuth.ts'))).toBe(true);
  });
});

describe('analyzeFirestoreIndexes', () => {
  it('analyzes declared indexes and queries in the real repository', () => {
    const analysis = analyzeFirestoreIndexes(REPO_ROOT);
    expect(analysis.declaredIndexCount).toBeGreaterThan(0);
    expect(analysis.extractedQueryCount).toBeGreaterThan(0);
    // scanByUpdatedAt indexes on cards and notes should be matched (not flagged unused)
    const unusedSigs = new Set(analysis.potentiallyUnusedIndexes.map((i) => i.signature));
    expect(
      unusedSigs.has('cards|visibleToUserIds:CONTAINS,archived:ASCENDING,updatedAt:DESCENDING'),
    ).toBe(false);
    expect(
      unusedSigs.has('notes|visibleToUserIds:CONTAINS,archived:ASCENDING,updatedAt:DESCENDING'),
    ).toBe(false);
  });

  it('detects missing composite indexes, unused declared indexes, and unbounded scans in a fixture', () => {
    const dir = createTempDir();
    fs.mkdirSync(path.join(dir, 'firebase'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'apps', 'api', 'src', 'handlers'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'firebase', 'firestore.indexes.json'),
      JSON.stringify({
        indexes: [
          {
            collectionGroup: 'cards',
            queryScope: 'COLLECTION',
            fields: [
              { fieldPath: 'visibleToUserIds', arrayConfig: 'CONTAINS' },
              { fieldPath: 'archived', order: 'ASCENDING' },
              { fieldPath: 'updatedAt', order: 'DESCENDING' },
            ],
          },
          {
            collectionGroup: 'legacyItems',
            queryScope: 'COLLECTION',
            fields: [
              { fieldPath: 'status', order: 'ASCENDING' },
              { fieldPath: 'createdAt', order: 'DESCENDING' },
            ],
          },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(dir, 'apps', 'api', 'src', 'handlers', 'sample.ts'),
      `
      export async function run(db: any, userId: string) {
        // Covered by declared index
        await visibleCardsQuery(db, userId)
          .where('archived', '==', false)
          .orderBy('updatedAt', 'desc')
          .limit(20)
          .get();

        // Missing composite index + unbounded scan
        await db.collection('tasks')
          .where('ownerId', '==', userId)
          .orderBy('dueAt', 'asc')
          .get();

        // Full unbounded collection scan
        await db.collection('users').get();
      }
      `,
    );

    const analysis = analyzeFirestoreIndexes(dir);
    expect(analysis.declaredIndexCount).toBe(2);
    expect(analysis.potentiallyMissingIndexes).toHaveLength(1);
    expect(analysis.potentiallyMissingIndexes[0]?.collectionGroup).toBe('tasks');
    expect(analysis.potentiallyUnusedIndexes).toHaveLength(1);
    expect(analysis.potentiallyUnusedIndexes[0]?.collectionGroup).toBe('legacyItems');
    expect(analysis.unboundedScanCount).toBe(2);
  });
});

describe('aggregateProductionLogs', () => {
  it('computes error rates, latency percentiles, MCP stats, error groups, and zero-traffic routes', () => {
    const definedRoutes = [
      {
        method: 'GET',
        route: '/api/cards',
        key: 'GET /api/cards',
        sourceFile: 'cards.ts',
        emulatorOnly: false,
      },
      {
        method: 'POST',
        route: '/mcp',
        key: 'POST /mcp',
        sourceFile: 'mcp.ts',
        emulatorOnly: false,
      },
      {
        method: 'DELETE',
        route: '/api/unused',
        key: 'DELETE /api/unused',
        sourceFile: 'unused.ts',
        emulatorOnly: false,
      },
      {
        method: 'POST',
        route: '/api/dev/token',
        key: 'POST /api/dev/token',
        sourceFile: 'devAuth.ts',
        emulatorOnly: true,
      },
    ];

    const requestEntries = [
      {
        jsonPayload: {
          message: 'request',
          method: 'GET',
          route: '/api/cards',
          status: 200,
          latencyMs: 40,
          surface: 'web_ui',
          actorType: 'human',
        },
      },
      {
        jsonPayload: {
          message: 'request',
          method: 'GET',
          route: '/api/cards',
          status: 200,
          latencyMs: 120,
          surface: 'mobile_ui',
          actorType: 'human',
        },
      },
      {
        jsonPayload: {
          message: 'request',
          method: 'GET',
          route: '/api/cards',
          status: 404,
          latencyMs: 30,
          surface: 'api',
          actorType: 'agent',
        },
      },
      {
        jsonPayload: {
          message: 'request',
          method: 'GET',
          route: '/api/cards',
          status: 500,
          latencyMs: 800,
          surface: 'web_ui',
          actorType: 'human',
        },
      },
      {
        jsonPayload: {
          message: 'request',
          method: 'POST',
          route: '/mcp',
          status: 200,
          latencyMs: 250,
          surface: 'mcp',
          actorType: 'agent',
          mcpMethod: 'tools/call',
          mcpTool: 'list_cards',
          mcpOutcome: 'ok',
          mcpDurationMs: 210,
        },
      },
      {
        jsonPayload: {
          message: 'request',
          method: 'POST',
          route: '/mcp',
          status: 200,
          latencyMs: 310,
          surface: 'mcp',
          actorType: 'agent',
          mcpMethod: 'tools/call',
          mcpTool: 'list_cards',
          mcpOutcome: 'INTERNAL_ERROR',
          mcpDurationMs: 290,
        },
      },
      {
        jsonPayload: {
          message: 'request',
          method: 'GET',
          route: '/wp-login.php',
          status: 404,
          latencyMs: 5,
          surface: 'api',
          actorType: 'anonymous',
        },
      },
    ];

    const errorEntries = [
      {
        timestamp: '2026-12-26T10:00:00.000Z',
        jsonPayload: {
          message: 'Unhandled API error',
          route: '/api/cards',
          errorName: 'FirestoreError',
          errorCode: 'DEADLINE_EXCEEDED',
          errorMessage: 'Failed for alex@example.test with Bearer secret-token-123',
        },
      },
    ];

    const agg = aggregateProductionLogs({
      requestEntries,
      errorEntries,
      definedRoutes,
      windowStart: '2026-12-20T00:00:00.000Z',
      windowEnd: '2026-12-27T00:00:00.000Z',
    });

    expect(agg.summary.totalRequests).toBe(7);
    expect(agg.summary.statusCounts).toEqual({ '2xx': 4, '3xx': 0, '4xx': 2, '5xx': 1 });
    expect(agg.summary.errorRate4xx).toBeCloseTo(2 / 7, 4);
    expect(agg.summary.errorRate5xx).toBeCloseTo(1 / 7, 4);
    expect(agg.summary.zeroTrafficRouteCount).toBe(1);
    expect(agg.zeroTrafficRoutes).toEqual([
      { method: 'DELETE', route: '/api/unused', sourceFile: 'unused.ts' },
    ]);
    expect(agg.unmatchedObservedRoutes).toHaveLength(1);
    expect(agg.unmatchedObservedRoutes[0]?.endpoint).toBe('GET /wp-login.php');

    expect(agg.slowestEndpoints[0]?.endpoint).toBe('GET /api/cards');
    expect(agg.slowestEndpoints[0]?.p95LatencyMs).toBe(800);

    expect(agg.mcpTools).toHaveLength(1);
    expect(agg.mcpTools[0]).toMatchObject({
      tool: 'list_cards',
      callCount: 2,
      errorCount: 1,
      errorRate: 0.5,
    });

    expect(agg.errorGroups).toHaveLength(1);
    expect(agg.errorGroups[0]?.sampleMessage).not.toContain('alex@example.test');
    expect(agg.errorGroups[0]?.sampleMessage).not.toContain('secret-token-123');
    expect(agg.errorGroups[0]?.sampleMessage).toContain('[redacted-email]');
    expect(agg.errorGroups[0]?.sampleMessage).toContain('Bearer [redacted]');
  });

  it('computes nearest-rank percentiles accurately', () => {
    expect(computePercentile([], 95)).toBeNull();
    expect(computePercentile([10, 20, 30, 40, 100], 50)).toBe(30);
    expect(computePercentile([10, 20, 30, 40, 100], 95)).toBe(100);
  });
});

describe('Cloud Monitoring aggregation & graceful degradation', () => {
  it('aggregates int64Value and doubleValue points', () => {
    const agg = aggregateTimeSeries(
      [
        {
          points: [
            { value: { int64Value: '1000' } },
            { value: { int64Value: '2500' } },
            { value: { doubleValue: 500.4 } },
          ],
        },
      ],
      7,
    );
    expect(agg.total).toBe(4000);
    expect(agg.peakDaily).toBe(2500);
    expect(agg.pointCount).toBe(3);
    expect(agg.dailyAverage).toBeCloseTo(4000.4 / 7, 1);
  });

  it('skips cleanly when credentials or project ID are missing', async () => {
    const res = await collectFirestoreMetrics({
      projectId: '',
      accessToken: null,
      windowStart: '2026-12-20T00:00:00.000Z',
      windowEnd: '2026-12-27T00:00:00.000Z',
      lookbackDays: 7,
    });
    expect(res.status).toBe('skipped');
    expect(res.readToWriteRatio).toBeNull();
  });

  it('handles partial metric failures gracefully and computes readToWriteRatio', async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const urlStr = String(url);
      if (urlStr.includes('read_count')) {
        return new Response(
          JSON.stringify({ timeSeries: [{ points: [{ value: { int64Value: '700' } }] }] }),
          { status: 200 },
        );
      }
      if (urlStr.includes('write_count')) {
        return new Response(
          JSON.stringify({ timeSeries: [{ points: [{ value: { int64Value: '100' } }] }] }),
          { status: 200 },
        );
      }
      return new Response('Metric not found', { status: 404 });
    });

    const res = await collectFirestoreMetrics({
      projectId: 'demo-project',
      accessToken: 'fake-token',
      windowStart: '2026-12-20T00:00:00.000Z',
      windowEnd: '2026-12-27T00:00:00.000Z',
      lookbackDays: 7,
      fetchFn: mockFetch as typeof fetch,
    });

    expect(res.status).toBe('ok');
    expect(res.metrics.reads?.total).toBe(700);
    expect(res.metrics.writes?.total).toBe(100);
    expect(res.readToWriteRatio).toBe(7);
    expect(res.warnings.length).toBe(2);
    expect(res.metrics.deletes?.total).toBeNull();
  });
});

describe('payload builders and Stitch CLI upsert', () => {
  it('formats production logs and Firestore payloads with required schema fields', () => {
    const now = new Date('2026-12-27T09:00:00.000Z');
    const agg = aggregateProductionLogs({
      requestEntries: [],
      errorEntries: [],
      definedRoutes: [],
      windowStart: '2026-12-20T09:00:00.000Z',
      windowEnd: now.toISOString(),
      telemetryStatus: 'skipped',
    });

    const logsPayload = buildProductionLogsPayload({
      aggregatedLogs: agg,
      lookbackDays: 7,
      ttlDays: 14,
      now,
    });
    expect(logsPayload.dataSource).toBe(PRODUCTION_LOGS_DATA_SOURCE);
    expect(logsPayload.schema).toBe(PRODUCTION_LOGS_SCHEMA);
    expect(logsPayload.annotations.stream).toBe(PRODUCTION_LOGS_STREAM);
    expect(logsPayload.annotations.managedBy).toBe('stitch-context-sync');
    expect(logsPayload.expireTime).toBe('2027-01-10T09:00:00.000Z');
    expect(typeof logsPayload.description).toBe('string');

    const fsPayload = buildFirestoreTelemetryPayload({
      indexAnalysis: {
        declaredIndexCount: 2,
        extractedQueryCount: 5,
        declaredIndexes: [],
        potentiallyMissingIndexes: [],
        potentiallyUnusedIndexes: [],
        unboundedScans: [],
        unboundedScanCount: 0,
      },
      monitoringMetrics: {
        status: 'skipped',
        metrics: {},
        readToWriteRatio: null,
        warnings: [],
      },
      windowStart: '2026-12-20T09:00:00.000Z',
      windowEnd: now.toISOString(),
      lookbackDays: 7,
      ttlDays: 14,
      now,
    });
    expect(fsPayload.dataSource).toBe(FIRESTORE_TELEMETRY_DATA_SOURCE);
    expect(fsPayload.schema).toBe(FIRESTORE_TELEMETRY_SCHEMA);
    expect(fsPayload.annotations.stream).toBe(FIRESTORE_TELEMETRY_STREAM);
    expect(fsPayload.expireTime).toBe('2027-01-10T09:00:00.000Z');
  });

  it('extracts context lists and matches by annotation or dataSource', () => {
    const list = extractContextList({
      data: {
        contexts: [
          {
            name: 'workspaces/ws-1/contexts/ctx-logs-1',
            dataSource: PRODUCTION_LOGS_DATA_SOURCE,
            annotations: { managedBy: 'stitch-context-sync', stream: PRODUCTION_LOGS_STREAM },
          },
          {
            id: 'ctx-fs-2',
            dataSource: FIRESTORE_TELEMETRY_DATA_SOURCE,
          },
        ],
      },
    });
    expect(list).toHaveLength(2);
    expect(
      findMatchingContextId(list, {
        stream: PRODUCTION_LOGS_STREAM,
        dataSource: PRODUCTION_LOGS_DATA_SOURCE,
      }),
    ).toBe('ctx-logs-1');
    expect(
      findMatchingContextId(list, {
        stream: FIRESTORE_TELEMETRY_STREAM,
        dataSource: FIRESTORE_TELEMETRY_DATA_SOURCE,
      }),
    ).toBe('ctx-fs-2');
    expect(findMatchingContextId(list, { stream: 'other', dataSource: 'other' })).toBeNull();
  });

  it('validates with --dry-run then creates when absent or edits when present', () => {
    const payload = {
      dataSource: PRODUCTION_LOGS_DATA_SOURCE,
      description: 'Test snapshot',
      schema: PRODUCTION_LOGS_SCHEMA,
      annotations: { managedBy: 'stitch-context-sync', stream: PRODUCTION_LOGS_STREAM },
      expireTime: '2027-01-10T09:00:00.000Z',
      data: { ok: true },
    };

    // 1. Create path (no matching context)
    const createCalls: string[][] = [];
    const createResult = syncContextToStitch({
      workspace: TEST_WORKSPACE_ID,
      payload,
      stream: PRODUCTION_LOGS_STREAM,
      dryRun: false,
      existingContexts: [],
      runStitch: (args) => {
        createCalls.push(args);
        return { success: true, data: { id: 'ctx-new-1' } };
      },
    });

    expect(createResult.action).toBe('created');
    expect(createResult.contextId).toBe('ctx-new-1');
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0]?.slice(0, 6)).toEqual([
      'create',
      'context',
      '-w',
      TEST_WORKSPACE_ID,
      '--dry-run',
      '--json',
    ]);
    expect(createCalls[1]?.slice(0, 5)).toEqual([
      'create',
      'context',
      '-w',
      TEST_WORKSPACE_ID,
      '--json',
    ]);

    // 2. Edit path (matching existing context)
    const editCalls: string[][] = [];
    const editResult = syncContextToStitch({
      workspace: TEST_WORKSPACE_ID,
      payload,
      stream: PRODUCTION_LOGS_STREAM,
      dryRun: false,
      existingContexts: [
        {
          id: 'ctx-existing-9',
          dataSource: PRODUCTION_LOGS_DATA_SOURCE,
          annotations: { managedBy: 'stitch-context-sync', stream: PRODUCTION_LOGS_STREAM },
        },
      ],
      runStitch: (args) => {
        editCalls.push(args);
        return { success: true };
      },
    });

    expect(editResult.action).toBe('updated');
    expect(editResult.contextId).toBe('ctx-existing-9');
    expect(editCalls).toHaveLength(2);
    expect(editCalls[0]?.slice(0, 7)).toEqual([
      'edit',
      'context',
      'ctx-existing-9',
      '-w',
      TEST_WORKSPACE_ID,
      '--dry-run',
      '--json',
    ]);
    expect(editCalls[1]?.slice(0, 6)).toEqual([
      'edit',
      'context',
      'ctx-existing-9',
      '-w',
      TEST_WORKSPACE_ID,
      '--json',
    ]);
  });

  it('requires STITCH_WORKSPACE_ID in live mode', async () => {
    const payload = {
      dataSource: PRODUCTION_LOGS_DATA_SOURCE,
      description: 'Test snapshot',
      schema: PRODUCTION_LOGS_SCHEMA,
      annotations: { managedBy: 'stitch-context-sync', stream: PRODUCTION_LOGS_STREAM },
      expireTime: '2027-01-10T09:00:00.000Z',
      data: { ok: true },
    };
    const runStitch = vi.fn(() => ({ success: true }));

    expect(() =>
      syncContextToStitch({
        workspace: '',
        payload,
        stream: PRODUCTION_LOGS_STREAM,
        dryRun: false,
        runStitch,
      }),
    ).toThrow(/STITCH_WORKSPACE_ID/);

    await expect(
      runContextSync({
        dryRun: false,
        workspace: '',
        project: '',
        repoRoot: REPO_ROOT,
        runStitch,
      }),
    ).rejects.toThrow(/STITCH_WORKSPACE_ID/);

    expect(runStitch).not.toHaveBeenCalled();
  });

  it('runs end-to-end --dry-run without STITCH_API_KEY or GCP credentials', async () => {
    const calls: string[][] = [];
    const summary = await runContextSync({
      dryRun: true,
      workspace: '',
      project: '',
      repoRoot: REPO_ROOT,
      now: new Date('2026-12-27T09:00:00.000Z'),
      runStitch: (args) => {
        calls.push(args);
        return { success: true };
      },
    });

    expect(summary.dryRun).toBe(true);
    expect(summary.workspace).toBe(DRY_RUN_PLACEHOLDER_WORKSPACE_ID);
    expect(summary.schemaVerified).toBe(true);
    expect(summary.results).toHaveLength(2);
    expect(summary.results.every((r) => r.action === 'dry-run')).toBe(true);
    // 1 schema check + 2 dry-run validations, zero live find/create/edit calls
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual(['create', 'context', '--schema']);
    expect(calls[1]).toContain('--dry-run');
    expect(calls[1]).toContain(DRY_RUN_PLACEHOLDER_WORKSPACE_ID);
    expect(calls[2]).toContain('--dry-run');
    expect(calls[2]).toContain(DRY_RUN_PLACEHOLDER_WORKSPACE_ID);
  });
});

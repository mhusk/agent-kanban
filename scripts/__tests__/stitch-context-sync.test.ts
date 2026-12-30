import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ERROR_LOG_FUNCTIONS,
  DEFAULT_MAX_LOGGING_PAGES,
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
  buildFunctionLogFilter,
  buildProductionLogsPayload,
  collectFirestoreMetrics,
  computePercentile,
  discoverApiRoutes,
  extractContextList,
  fetchCloudLoggingEntries,
  findMatchingContextId,
  isExpectedClientError,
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
    expect(opts.errorFunctions).toEqual(DEFAULT_ERROR_LOG_FUNCTIONS);
    expect(opts.maxLoggingPages).toBe(DEFAULT_MAX_LOGGING_PAGES);
  });

  it('parses CLI flags overriding environment variables', () => {
    const opts = parseCliArgs(
      [
        '--dry-run',
        '--skip-gcp',
        '--workspace',
        'ws-custom',
        '--project=proj-1',
        '--error-functions',
        'api,scanDueCards',
        '--max-logging-pages=12',
        '--days',
        '14',
        '--ttl-days=30',
      ],
      {
        STITCH_WORKSPACE_ID: 'ws-env',
        GCP_PROJECT_ID: 'proj-env',
        CLOUD_ERROR_FUNCTIONS: 'api,dailyMaintenance',
        STITCH_MAX_LOGGING_PAGES: '8',
      },
    );
    expect(opts.dryRun).toBe(true);
    expect(opts.skipGcp).toBe(true);
    expect(opts.workspace).toBe('ws-custom');
    expect(opts.project).toBe('proj-1');
    expect(opts.errorFunctions).toEqual(['api', 'scanDueCards']);
    expect(opts.maxLoggingPages).toBe(12);
    expect(opts.lookbackDays).toBe(14);
    expect(opts.ttlDays).toBe(30);
  });

  it('reads CLOUD_ERROR_FUNCTIONS and STITCH_MAX_LOGGING_PAGES from environment', () => {
    const opts = parseCliArgs([], {
      CLOUD_ERROR_FUNCTIONS: 'api, onEventCreated , api',
      STITCH_MAX_LOGGING_PAGES: '15',
    });
    expect(opts.errorFunctions).toEqual(['api', 'onEventCreated']);
    expect(opts.maxLoggingPages).toBe(15);
  });

  it('rejects unknown arguments and invalid numeric values', () => {
    expect(() => parseCliArgs(['--unknown-flag'], {})).toThrow(/Unknown CLI argument/);
    expect(() => parseCliArgs(['--days', '0'], {})).toThrow(/Invalid --days/);
    expect(() => parseCliArgs(['--max-logging-pages', '0'], {})).toThrow(
      /Invalid --max-logging-pages/,
    );
    expect(() => parseCliArgs(['--max-logging-pages=2.5'], {})).toThrow(
      /Invalid --max-logging-pages/,
    );
    expect(() => parseCliArgs(['--error-functions=,,,'], {})).toThrow(/Invalid --error-functions/);
  });
});

describe('buildFunctionLogFilter & fetchCloudLoggingEntries', () => {
  it('builds Cloud Logging filters for single and multiple Cloud Functions', () => {
    expect(buildFunctionLogFilter(['api'])).toBe(
      '(resource.labels.service_name="api" OR resource.labels.function_name="api")',
    );
    const multi = buildFunctionLogFilter(DEFAULT_ERROR_LOG_FUNCTIONS);
    for (const fn of ['api', 'onEventCreated', 'scanDueCards', 'dailyMaintenance']) {
      expect(multi).toContain(`resource.labels.service_name="${fn}"`);
      expect(multi).toContain(`resource.labels.function_name="${fn}"`);
    }
  });

  it('returns truncated: false when pagination completes within maxPages', async () => {
    let call = 0;
    const mockFetch = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response(
          JSON.stringify({ entries: [{ id: 1 }, { id: 2 }], nextPageToken: 'tok-2' }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ entries: [{ id: 3 }] }), { status: 200 });
    });

    const res = await fetchCloudLoggingEntries({
      projectId: 'demo-project',
      accessToken: 'fake-token',
      filter: 'severity>=ERROR',
      maxPages: 2,
      fetchFn: mockFetch as typeof fetch,
    });

    expect(res.entries).toHaveLength(3);
    expect(res.truncated).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('sets truncated: true when nextPageToken remains on the final page', async () => {
    let call = 0;
    const mockFetch = vi.fn(async () => {
      call += 1;
      return new Response(
        JSON.stringify({ entries: [{ id: call }], nextPageToken: `tok-${call + 1}` }),
        { status: 200 },
      );
    });

    const res = await fetchCloudLoggingEntries({
      projectId: 'demo-project',
      accessToken: 'fake-token',
      filter: 'jsonPayload.message="request"',
      maxPages: 2,
      fetchFn: mockFetch as typeof fetch,
    });

    expect(res.entries).toHaveLength(2);
    expect(res.truncated).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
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

  it('tallies exact statusCodeCounts and separates expected MCP 405/401 from actionable 4xx', () => {
    expect(isExpectedClientError({ method: 'GET', route: '/mcp', status: 405 })).toBe(true);
    expect(isExpectedClientError({ method: 'HEAD', route: '/mcp', status: 405 })).toBe(true);
    expect(isExpectedClientError({ method: 'DELETE', route: '/mcp', status: 405 })).toBe(true);
    expect(isExpectedClientError({ method: 'POST', route: '/mcp', status: 401 })).toBe(true);
    expect(isExpectedClientError({ method: 'POST', route: '/mcp', status: 400 })).toBe(false);
    expect(isExpectedClientError({ method: 'GET', route: '/api/cards', status: 401 })).toBe(false);
    expect(
      isExpectedClientError({ method: 'GET', route: '/.well-known/poppy.json', status: 404 }),
    ).toBe(false);

    const makeReq = (method: string, route: string, status: number, count: number) =>
      Array.from({ length: count }, () => ({
        jsonPayload: {
          message: 'request',
          method,
          route,
          status,
          latencyMs: 12,
          surface: route === '/mcp' ? 'mcp' : 'system',
          actorType: 'anonymous',
        },
      }));

    // Reproduces the 7-day production sample (103 4xx across 3,349 total requests)
    const requestEntries = [
      ...makeReq('POST', '/mcp', 200, 3246),
      ...makeReq('GET', '/mcp', 405, 91),
      ...makeReq('HEAD', '/mcp', 405, 1),
      ...makeReq('POST', '/mcp', 401, 9),
      ...makeReq('GET', '/.well-known/poppy.json', 404, 2),
    ];

    const agg = aggregateProductionLogs({
      requestEntries,
      errorEntries: [],
      definedRoutes: [],
      windowStart: '2026-12-21T00:00:00.000Z',
      windowEnd: '2026-12-28T00:00:00.000Z',
    });

    expect(agg.summary.totalRequests).toBe(3349);
    expect(agg.summary.statusCounts).toEqual({ '2xx': 3246, '3xx': 0, '4xx': 103, '5xx': 0 });
    expect(agg.summary.statusCodeCounts).toEqual({
      '200': 3246,
      '401': 9,
      '404': 2,
      '405': 92,
    });
    expect(agg.summary.expected4xxCount).toBe(101);
    expect(agg.summary.actionable4xxCount).toBe(2);
    expect(agg.summary.errorRate4xx).toBeCloseTo(103 / 3349, 4);
    expect(agg.summary.actionableErrorRate4xx).toBeCloseTo(2 / 3349, 4);

    const byKey = new Map(agg.endpoints.map((ep) => [ep.key, ep]));
    expect(byKey.get('GET /mcp')).toMatchObject({
      statusCodeCounts: { '405': 91 },
      status4xxCount: 91,
      expected4xxCount: 91,
      actionable4xxCount: 0,
      actionableErrorRate4xx: 0,
    });
    expect(byKey.get('HEAD /mcp')).toMatchObject({
      statusCodeCounts: { '405': 1 },
      expected4xxCount: 1,
      actionable4xxCount: 0,
    });
    expect(byKey.get('POST /mcp')).toMatchObject({
      statusCodeCounts: { '200': 3246, '401': 9 },
      status4xxCount: 9,
      expected4xxCount: 9,
      actionable4xxCount: 0,
    });
    expect(byKey.get('GET /.well-known/poppy.json')).toMatchObject({
      statusCodeCounts: { '404': 2 },
      status4xxCount: 2,
      expected4xxCount: 0,
      actionable4xxCount: 2,
      actionableErrorRate4xx: 1,
    });
  });

  it('attributes error logs and counts per Cloud Function while preserving PII/secret redaction', () => {
    const errorEntries = [
      {
        timestamp: '2026-12-26T10:00:00.000Z',
        resource: { labels: { service_name: 'oneventcreated' } },
        jsonPayload: {
          message: 'Push dispatch failed',
          errorName: 'WebPushError',
          errorMessage: 'Delivery failed for alex@example.test using ak_secret12345678',
        },
      },
      {
        timestamp: '2026-12-26T11:00:00.000Z',
        resource: { labels: { function_name: 'scanDueCards' } },
        jsonPayload: {
          message: 'Due card scan failed',
          errorName: 'FirestoreError',
          errorCode: 'UNAVAILABLE',
        },
      },
      {
        timestamp: '2026-12-26T12:00:00.000Z',
        resource: { labels: { service_name: 'dailyMaintenance' } },
        textPayload: 'Ship24 poll failed with Bearer tok-secret-xyz',
      },
    ];

    const agg = aggregateProductionLogs({
      requestEntries: [],
      errorEntries,
      definedRoutes: [],
      windowStart: '2026-12-21T00:00:00.000Z',
      windowEnd: '2026-12-28T00:00:00.000Z',
    });

    expect(agg.summary.errorLogCount).toBe(3);
    expect(agg.summary.errorCountsByFunction).toEqual({
      api: 0,
      onEventCreated: 1,
      scanDueCards: 1,
      dailyMaintenance: 1,
    });
    expect(agg.errorGroups).toHaveLength(3);

    const byFn = new Map(agg.errorGroups.map((g) => [g.functionName, g]));
    expect(byFn.get('onEventCreated')?.sampleMessage).toContain('[redacted-email]');
    expect(byFn.get('onEventCreated')?.sampleMessage).toContain('[redacted-api-key]');
    expect(byFn.get('onEventCreated')?.sampleMessage).not.toContain('alex@example.test');
    expect(byFn.get('onEventCreated')?.sampleMessage).not.toContain('ak_secret12345678');
    expect(byFn.get('scanDueCards')?.errorCode).toBe('UNAVAILABLE');
    expect(byFn.get('dailyMaintenance')?.sampleMessage).toContain('Bearer [redacted]');
    expect(byFn.get('dailyMaintenance')?.sampleMessage).not.toContain('tok-secret-xyz');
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

  it('includes a truncation warning in production-logs description when logs are truncated', () => {
    const now = new Date('2026-12-28T09:00:00.000Z');
    const agg = aggregateProductionLogs({
      requestEntries: [],
      errorEntries: [],
      definedRoutes: [],
      windowStart: '2026-12-21T09:00:00.000Z',
      windowEnd: now.toISOString(),
      requestLogsTruncated: true,
      errorLogsTruncated: false,
    });

    const payload = buildProductionLogsPayload({
      aggregatedLogs: agg,
      lookbackDays: 7,
      ttlDays: 14,
      now,
    });

    expect(payload.data.summary.requestLogsTruncated).toBe(true);
    expect(payload.data.summary.errorLogsTruncated).toBe(false);
    expect(payload.description).toMatch(/WARNING: request logs truncated at page cap/);
  });

  it('queries request logs for api and error logs across all four Cloud Functions in runContextSync', async () => {
    const loggingBodies: Array<{ filter: string }> = [];
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes('logging.googleapis.com')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { filter: string };
        loggingBodies.push(parsed);
        if (parsed.filter.includes('jsonPayload.message="request"')) {
          return new Response(
            JSON.stringify({
              entries: [
                {
                  jsonPayload: {
                    message: 'request',
                    method: 'GET',
                    route: '/mcp',
                    status: 405,
                    latencyMs: 10,
                    surface: 'mcp',
                    actorType: 'anonymous',
                  },
                },
              ],
              nextPageToken: 'more-requests',
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            entries: [
              {
                timestamp: '2026-12-27T08:00:00.000Z',
                resource: { labels: { service_name: 'scanDueCards' } },
                jsonPayload: { message: 'Due card scan failed', errorName: 'Error' },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ timeSeries: [] }), { status: 200 });
    });

    const summary = await runContextSync({
      dryRun: true,
      project: 'demo-project',
      maxLoggingPages: 1,
      repoRoot: REPO_ROOT,
      now: new Date('2026-12-28T09:00:00.000Z'),
      getAccessToken: async () => 'fake-token',
      fetchFn: mockFetch as typeof fetch,
      runStitch: () => ({ success: true }),
    });

    expect(loggingBodies).toHaveLength(2);
    const reqFilter = loggingBodies.find((b) =>
      b.filter.includes('jsonPayload.message="request"'),
    )?.filter;
    const errFilter = loggingBodies.find((b) => b.filter.includes('severity>=ERROR'))?.filter;

    expect(reqFilter).toContain('resource.labels.service_name="api"');
    expect(reqFilter).not.toContain('onEventCreated');
    for (const fn of DEFAULT_ERROR_LOG_FUNCTIONS) {
      expect(errFilter).toContain(`resource.labels.service_name="${fn}"`);
      expect(errFilter).toContain(`resource.labels.function_name="${fn}"`);
    }

    const logsPayload = summary.payloads['production-logs'];
    expect(logsPayload.data.summary.requestLogsTruncated).toBe(true);
    expect(logsPayload.data.summary.errorLogsTruncated).toBe(false);
    expect(logsPayload.data.summary.errorCountsByFunction).toEqual({
      api: 0,
      onEventCreated: 0,
      scanDueCards: 1,
      dailyMaintenance: 0,
    });
    expect(logsPayload.data.summary.actionable4xxCount).toBe(0);
    expect(logsPayload.description).toMatch(/WARNING: request logs truncated at page cap/);
  });
});

describe('firebase.json Hosting rewrites', () => {
  it('rewrites only the three exact OAuth /.well-known/* routes to api ahead of the SPA fallback', () => {
    const firebaseConfig = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'firebase.json'), 'utf8'),
    ) as {
      hosting: {
        rewrites: Array<{
          source: string;
          destination?: string;
          function?: { functionId: string; region: string };
        }>;
      };
    };

    const rewrites = firebaseConfig.hosting.rewrites;
    const sources = rewrites.map((r) => r.source);

    expect(sources).not.toContain('/.well-known/**');

    const catchAllIndex = rewrites.findIndex(
      (r) => r.source === '**' && r.destination === '/index.html',
    );
    expect(catchAllIndex).toBeGreaterThan(-1);

    for (const oauthPath of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server',
    ]) {
      const idx = rewrites.findIndex((r) => r.source === oauthPath);
      expect(idx).toBeGreaterThan(-1);
      expect(idx).toBeLessThan(catchAllIndex);
      expect(rewrites[idx]?.function).toEqual({ functionId: 'api', region: 'us-central1' });
    }
  });
});

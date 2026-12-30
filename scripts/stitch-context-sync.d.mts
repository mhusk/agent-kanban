export const DRY_RUN_PLACEHOLDER_WORKSPACE_ID: string;
export const DEFAULT_LOOKBACK_DAYS: number;
export const DEFAULT_TTL_DAYS: number;
export const DEFAULT_CLOUD_FUNCTION: string;
export const DEFAULT_ERROR_LOG_FUNCTIONS: string[];
export const DEFAULT_CLOUD_REGION: string;
export const DEFAULT_REPO_SLUG: string;
export const DEFAULT_MAX_LOGGING_PAGES: number;

export const PRODUCTION_LOGS_DATA_SOURCE: string;
export const PRODUCTION_LOGS_STREAM: string;
export const PRODUCTION_LOGS_SCHEMA: string;

export const FIRESTORE_TELEMETRY_DATA_SOURCE: string;
export const FIRESTORE_TELEMETRY_STREAM: string;
export const FIRESTORE_TELEMETRY_SCHEMA: string;

export interface DiscoveredRoute {
  method: string;
  route: string;
  key: string;
  sourceFile: string;
  emulatorOnly: boolean;
}

export interface CliOptions {
  dryRun: boolean;
  skipGcp: boolean;
  workspace: string;
  project: string;
  functionName: string;
  errorFunctions: string[];
  region: string;
  lookbackDays: number;
  ttlDays: number;
  maxLoggingPages: number;
  repoRoot: string;
  stitchBin: string;
  outputPath: string;
  help?: boolean;
}

export interface EndpointStats {
  method: string;
  route: string;
  key: string;
  requestCount: number;
  statusCodeCounts: Record<string, number>;
  status4xxCount: number;
  expected4xxCount: number;
  actionable4xxCount: number;
  status5xxCount: number;
  errorRate4xx: number;
  actionableErrorRate4xx: number;
  errorRate5xx: number;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  maxLatencyMs: number | null;
}

export interface AggregatedProductionLogs {
  window: { start: string; end: string };
  telemetryStatus: 'ok' | 'skipped' | 'error';
  telemetryNote?: string;
  summary: {
    totalRequests: number;
    statusCounts: { '2xx': number; '3xx': number; '4xx': number; '5xx': number };
    statusCodeCounts: Record<string, number>;
    expected4xxCount: number;
    actionable4xxCount: number;
    errorRate4xx: number;
    actionableErrorRate4xx: number;
    errorRate5xx: number;
    errorLogCount: number;
    errorCountsByFunction: Record<string, number>;
    requestLogsTruncated: boolean;
    errorLogsTruncated: boolean;
    definedProductionRouteCount: number;
    definedEmulatorRouteCount: number;
    observedDefinedRouteCount: number;
    zeroTrafficRouteCount: number;
  };
  surfaceCounts: Record<string, number>;
  actorTypeCounts: Record<string, number>;
  endpoints: EndpointStats[];
  slowestEndpoints: Array<{
    endpoint: string;
    requestCount: number;
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    p99LatencyMs: number | null;
    maxLatencyMs: number | null;
  }>;
  mcpTools: Array<{
    tool: string;
    callCount: number;
    errorCount: number;
    errorRate: number;
    p95DurationMs: number | null;
    outcomes: Record<string, number>;
  }>;
  errorGroups: Array<{
    functionName: string;
    route: string;
    tool: string | null;
    errorName: string;
    errorCode: string | null;
    count: number;
    sampleMessage: string;
    lastSeenAt: string | null;
  }>;
  zeroTrafficRoutes: Array<{ method: string; route: string; sourceFile: string }>;
  unmatchedObservedRoutes: Array<{
    endpoint: string;
    requestCount: number;
    status4xxCount: number;
    status5xxCount: number;
  }>;
  definedRoutes: Array<{ method: string; route: string; sourceFile: string }>;
}

export interface FirestoreIndexAnalysis {
  declaredIndexCount: number;
  extractedQueryCount: number;
  declaredIndexes: Array<{
    collectionGroup: string;
    queryScope: string;
    fields: Array<{ fieldPath: string; order?: string; arrayConfig?: string }>;
  }>;
  potentiallyMissingIndexes: Array<{
    collectionGroup: string;
    arrayContainsFields: string[];
    equalityFields: string[];
    rangeFields: string[];
    orderBys: Array<{ field: string; direction: string }>;
    sourceFile: string;
    line: number;
  }>;
  potentiallyUnusedIndexes: Array<{
    collectionGroup: string;
    queryScope: string;
    fields: Array<{ fieldPath: string; order?: string; arrayConfig?: string }>;
    signature: string;
  }>;
  unboundedScans: Array<{
    collectionGroup: string;
    sourceFile: string;
    line: number;
    pattern: string;
  }>;
  unboundedScanCount: number;
}

export interface StitchContextPayload<TData = Record<string, unknown>> {
  dataSource: string;
  description: string;
  schema: string;
  annotations: Record<string, string>;
  expireTime: string;
  data: TData;
}

export type ProductionLogsPayloadData = AggregatedProductionLogs & {
  generatedAt: string;
  functionName: string;
  errorFunctions: string[];
  region: string;
  lookbackDays: number;
};

export interface SyncResultItem {
  action: 'dry-run' | 'created' | 'updated';
  contextId: string | null;
  stream: string;
  dataSource: unknown;
  description: unknown;
  validation: Record<string, unknown>;
  response?: Record<string, unknown>;
}

export function buildFunctionLogFilter(functionNames: string[]): string;
export function isExpectedClientError(params: {
  method: string;
  route: string;
  status: number;
}): boolean;
export function parseCliArgs(argv: string[], env?: NodeJS.ProcessEnv): CliOptions;
export function discoverApiRoutes(repoRoot: string): DiscoveredRoute[];
export function computePercentile(sortedValues: number[], percentile: number): number | null;
export function aggregateProductionLogs(params: {
  requestEntries: Array<Record<string, unknown>>;
  errorEntries: Array<Record<string, unknown>>;
  definedRoutes: DiscoveredRoute[];
  windowStart: string;
  windowEnd: string;
  telemetryStatus?: 'ok' | 'skipped' | 'error';
  telemetryNote?: string;
  errorFunctions?: string[];
  requestLogsTruncated?: boolean;
  errorLogsTruncated?: boolean;
}): AggregatedProductionLogs;
export function analyzeFirestoreIndexes(repoRoot: string): FirestoreIndexAnalysis;
export function resolveGcpAccessToken(env?: NodeJS.ProcessEnv): Promise<string | null>;
export function fetchCloudLoggingEntries(params: {
  projectId: string;
  accessToken: string;
  filter: string;
  maxPages?: number;
  pageSize?: number;
  fetchFn?: typeof fetch;
}): Promise<{ entries: Array<Record<string, unknown>>; truncated: boolean }>;
export function fetchCloudMonitoringMetric(params: {
  projectId: string;
  accessToken: string;
  metricType: string;
  windowStart: string;
  windowEnd: string;
  lookbackDays: number;
  fetchFn?: typeof fetch;
}): Promise<{ total: number; dailyAverage: number; peakDaily: number; pointCount: number }>;
export function aggregateTimeSeries(
  timeSeries: Array<{
    points?: Array<{ value?: { int64Value?: string; doubleValue?: number } }>;
  }>,
  lookbackDays: number,
): { total: number; dailyAverage: number; peakDaily: number; pointCount: number };
export function collectFirestoreMetrics(params: {
  projectId: string;
  accessToken: string | null;
  windowStart: string;
  windowEnd: string;
  lookbackDays: number;
  fetchFn?: typeof fetch;
}): Promise<{
  status: string;
  note?: string;
  metrics: Record<
    string,
    {
      metricType: string;
      total: number | null;
      dailyAverage: number | null;
      peakDaily: number | null;
      pointCount: number;
      error?: string;
    }
  >;
  readToWriteRatio: number | null;
  warnings: string[];
}>;
export function buildProductionLogsPayload(params: {
  aggregatedLogs: AggregatedProductionLogs;
  lookbackDays: number;
  ttlDays: number;
  now?: Date;
  functionName?: string;
  errorFunctions?: string[];
  region?: string;
}): StitchContextPayload<ProductionLogsPayloadData>;
export function buildFirestoreTelemetryPayload(params: {
  indexAnalysis: FirestoreIndexAnalysis;
  monitoringMetrics: Awaited<ReturnType<typeof collectFirestoreMetrics>>;
  windowStart: string;
  windowEnd: string;
  lookbackDays: number;
  ttlDays: number;
  now?: Date;
}): StitchContextPayload;
export function resolveStitchCommand(overrideBin?: string): { cmd: string; prefixArgs: string[] };
export function defaultRunStitch(
  args: string[],
  options?: { stitchBin?: string; env?: NodeJS.ProcessEnv },
): Record<string, unknown>;
export function extractContextList(response: unknown): Array<Record<string, unknown>>;
export function findMatchingContextId(
  contexts: Array<Record<string, unknown>>,
  matchers: { stream: string; dataSource: string },
): string | null;
export function syncContextToStitch(params: {
  workspace?: string;
  payload: StitchContextPayload;
  stream: string;
  dryRun: boolean;
  existingContexts?: Array<Record<string, unknown>>;
  runStitch?: (args: string[]) => Record<string, unknown>;
}): SyncResultItem;
export function runContextSync(options: {
  dryRun: boolean;
  skipGcp?: boolean;
  workspace?: string;
  project: string;
  functionName?: string;
  errorFunctions?: string[];
  region?: string;
  lookbackDays?: number;
  ttlDays?: number;
  maxLoggingPages?: number;
  repoRoot?: string;
  stitchBin?: string;
  outputPath?: string;
  now?: Date;
  fetchFn?: typeof fetch;
  getAccessToken?: () => Promise<string | null>;
  runStitch?: (args: string[]) => Record<string, unknown>;
}): Promise<{
  workspace: string;
  dryRun: boolean;
  window: { start: string; end: string };
  schemaVerified: boolean;
  results: SyncResultItem[];
  payloads: {
    'production-logs': StitchContextPayload<ProductionLogsPayloadData>;
    'firestore-telemetry': StitchContextPayload;
    [key: string]: StitchContextPayload<unknown>;
  };
}>;

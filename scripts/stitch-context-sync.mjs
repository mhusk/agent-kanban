import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DRY_RUN_PLACEHOLDER_WORKSPACE_ID = '00000000-0000-0000-0000-000000000000';
export const DEFAULT_LOOKBACK_DAYS = 7;
export const DEFAULT_TTL_DAYS = 14;
export const DEFAULT_CLOUD_FUNCTION = 'api';
export const DEFAULT_ERROR_LOG_FUNCTIONS = [
  'api',
  'onEventCreated',
  'scanDueCards',
  'dailyMaintenance',
];
export const DEFAULT_CLOUD_REGION = 'us-central1';
export const DEFAULT_REPO_SLUG = 'mhusk/agent-kanban';
export const DEFAULT_MAX_LOGGING_PAGES = 20;

export const PRODUCTION_LOGS_DATA_SOURCE = 'gcp-cloud-logging';
export const PRODUCTION_LOGS_STREAM = 'production-logs';
export const PRODUCTION_LOGS_SCHEMA = 'agent-kanban.production-logs.v1';

export const FIRESTORE_TELEMETRY_DATA_SOURCE = 'gcp-firestore-telemetry';
export const FIRESTORE_TELEMETRY_STREAM = 'firestore-telemetry';
export const FIRESTORE_TELEMETRY_SCHEMA = 'agent-kanban.firestore-telemetry.v1';

const MANAGED_BY_ANNOTATION = 'stitch-context-sync';
const MAX_LOGGING_PAGES = DEFAULT_MAX_LOGGING_PAGES;
const LOGGING_PAGE_SIZE = 1000;
const MAX_SAMPLE_ERRORS = 20;
const MAX_SLOWEST_ENDPOINTS = 20;
const MAX_UNBOUNDED_SCANS = 50;

const FIRESTORE_METRIC_TYPES = [
  { key: 'reads', type: 'firestore.googleapis.com/document/read_count' },
  { key: 'writes', type: 'firestore.googleapis.com/document/write_count' },
  { key: 'deletes', type: 'firestore.googleapis.com/document/delete_count' },
  { key: 'ttlDeletions', type: 'firestore.googleapis.com/document/ttl_deletion_count' },
];

/**
 * Parses a comma-separated list or array of Cloud Function names into a deduplicated array.
 * @param {string | string[]} raw
 * @returns {string[]}
 */
function normalizeFunctionList(raw) {
  const parts = Array.isArray(raw) ? raw : String(raw).split(',');
  const seen = new Set();
  const result = [];
  for (const part of parts) {
    const trimmed = String(part).trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/**
 * Builds a Cloud Logging resource filter matching one or more Cloud Function names
 * across both 2nd-gen (`service_name`) and 1st-gen (`function_name`) labels.
 * @param {string[]} functionNames
 * @returns {string}
 */
export function buildFunctionLogFilter(functionNames) {
  const names = normalizeFunctionList(functionNames);
  if (names.length === 0) {
    throw new Error('At least one Cloud Function name is required to build a log filter.');
  }
  const clauses = names.flatMap((name) => [
    `resource.labels.service_name=${JSON.stringify(name)}`,
    `resource.labels.function_name=${JSON.stringify(name)}`,
  ]);
  return `(${clauses.join(' OR ')})`;
}

/**
 * Parses CLI arguments for stitch-context-sync.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 */
export function parseCliArgs(argv, env = process.env) {
  const envErrorFunctions =
    typeof env.CLOUD_ERROR_FUNCTIONS === 'string' && env.CLOUD_ERROR_FUNCTIONS.trim().length > 0
      ? normalizeFunctionList(env.CLOUD_ERROR_FUNCTIONS)
      : [...DEFAULT_ERROR_LOG_FUNCTIONS];

  const options = {
    dryRun: false,
    skipGcp: false,
    workspace: env.STITCH_WORKSPACE_ID || env.STITCH_WORKSPACE || '',
    project: env.GCP_PROJECT_ID || env.FIREBASE_PROJECT_ID || env.GOOGLE_CLOUD_PROJECT || '',
    functionName: env.CLOUD_FUNCTION_NAME || DEFAULT_CLOUD_FUNCTION,
    errorFunctions: envErrorFunctions,
    region: env.CLOUD_FUNCTION_REGION || DEFAULT_CLOUD_REGION,
    lookbackDays: Number(env.STITCH_LOOKBACK_DAYS || DEFAULT_LOOKBACK_DAYS),
    ttlDays: Number(env.STITCH_TTL_DAYS || DEFAULT_TTL_DAYS),
    maxLoggingPages: Number(env.STITCH_MAX_LOGGING_PAGES || DEFAULT_MAX_LOGGING_PAGES),
    repoRoot: process.cwd(),
    stitchBin: env.STITCH_BIN || '',
    outputPath: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--skip-gcp') {
      options.skipGcp = true;
    } else if (arg === '--workspace' && argv[i + 1]) {
      options.workspace = argv[++i];
    } else if (arg.startsWith('--workspace=')) {
      options.workspace = arg.slice('--workspace='.length);
    } else if (arg === '--project' && argv[i + 1]) {
      options.project = argv[++i];
    } else if (arg.startsWith('--project=')) {
      options.project = arg.slice('--project='.length);
    } else if (arg === '--error-functions' && argv[i + 1]) {
      options.errorFunctions = normalizeFunctionList(argv[++i]);
    } else if (arg.startsWith('--error-functions=')) {
      options.errorFunctions = normalizeFunctionList(arg.slice('--error-functions='.length));
    } else if (arg === '--days' && argv[i + 1]) {
      options.lookbackDays = Number(argv[++i]);
    } else if (arg.startsWith('--days=')) {
      options.lookbackDays = Number(arg.slice('--days='.length));
    } else if (arg === '--ttl-days' && argv[i + 1]) {
      options.ttlDays = Number(argv[++i]);
    } else if (arg.startsWith('--ttl-days=')) {
      options.ttlDays = Number(arg.slice('--ttl-days='.length));
    } else if (arg === '--max-logging-pages' && argv[i + 1]) {
      options.maxLoggingPages = Number(argv[++i]);
    } else if (arg.startsWith('--max-logging-pages=')) {
      options.maxLoggingPages = Number(arg.slice('--max-logging-pages='.length));
    } else if (arg === '--repo-root' && argv[i + 1]) {
      options.repoRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith('--repo-root=')) {
      options.repoRoot = path.resolve(arg.slice('--repo-root='.length));
    } else if (arg === '--stitch-bin' && argv[i + 1]) {
      options.stitchBin = argv[++i];
    } else if (arg.startsWith('--stitch-bin=')) {
      options.stitchBin = arg.slice('--stitch-bin='.length);
    } else if (arg === '--output' && argv[i + 1]) {
      options.outputPath = path.resolve(argv[++i]);
    } else if (arg.startsWith('--output=')) {
      options.outputPath = path.resolve(arg.slice('--output='.length));
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (!Number.isFinite(options.lookbackDays) || options.lookbackDays < 1) {
    throw new Error(`Invalid --days value: ${options.lookbackDays}`);
  }
  if (!Number.isFinite(options.ttlDays) || options.ttlDays < 1) {
    throw new Error(`Invalid --ttl-days value: ${options.ttlDays}`);
  }
  if (!Number.isInteger(options.maxLoggingPages) || options.maxLoggingPages < 1) {
    throw new Error(`Invalid --max-logging-pages value: ${options.maxLoggingPages}`);
  }
  if (options.errorFunctions.length === 0) {
    throw new Error('Invalid --error-functions value: must specify at least one function name');
  }

  return options;
}

/**
 * Joins an Express mount prefix and sub-route path cleanly.
 * @param {string} prefix
 * @param {string} subPath
 */
function joinRoutePath(prefix, subPath) {
  const cleanPrefix = prefix.replace(/\/+$/, '');
  const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  const combined = `${cleanPrefix}${cleanSub}`.replace(/\/+/g, '/');
  return combined.length > 1 ? combined.replace(/\/+$/, '') : combined;
}

/**
 * Statically extracts defined Express HTTP routes from apps/api/src/app.ts and apps/api/src/routes/*.ts.
 * @param {string} repoRoot
 */
export function discoverApiRoutes(repoRoot) {
  const appFile = path.join(repoRoot, 'apps', 'api', 'src', 'app.ts');
  const routesDir = path.join(repoRoot, 'apps', 'api', 'src', 'routes');
  if (!fs.existsSync(appFile)) {
    return [];
  }

  const appSource = fs.readFileSync(appFile, 'utf8');
  const routes = [];
  const seen = new Set();

  const addRoute = (method, routePath, sourceFile, emulatorOnly = false) => {
    const upperMethod = method.toUpperCase();
    const normalizedPath = joinRoutePath('', routePath);
    const key = `${upperMethod} ${normalizedPath}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    routes.push({
      method: upperMethod,
      route: normalizedPath,
      key,
      sourceFile,
      emulatorOnly,
    });
  };

  // 1. Direct routes registered on `app` in app.ts (e.g. app.get('/api/health', ...))
  const directRouteRegex = /\bapp\.(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]/g;
  let match = directRouteRegex.exec(appSource);
  while (match !== null) {
    const [, method, routePath] = match;
    const isEmulator = routePath.startsWith('/api/emulator/');
    addRoute(method, routePath, 'apps/api/src/app.ts', isEmulator);
    match = directRouteRegex.exec(appSource);
  }

  // 2. Map imported router factory functions to their route files and mount prefixes.
  const factoryToFile = new Map();
  const importRegex =
    /import\s+\{[^}]*\b(create[A-Za-z0-9]+Router)\b[^}]*\}\s+from\s+['"]\.\/routes\/([^'"]+)['"]/g;
  match = importRegex.exec(appSource);
  while (match !== null) {
    const [, factoryName, rawFile] = match;
    const tsFile = rawFile.replace(/\.js$/, '.ts');
    factoryToFile.set(factoryName, tsFile);
    match = importRegex.exec(appSource);
  }

  const mountRegex =
    /\bapp\.use\s*\(\s*(?:['"`]([^'"`]+)['"`]\s*,\s*)?(create[A-Za-z0-9]+Router)\s*\(/g;
  match = mountRegex.exec(appSource);
  while (match !== null) {
    const [, mountPrefix = '', factoryName] = match;
    const routeFileName = factoryToFile.get(factoryName);
    if (!routeFileName) {
      match = mountRegex.exec(appSource);
      continue;
    }
    const routeFilePath = path.join(routesDir, routeFileName);
    if (!fs.existsSync(routeFilePath)) {
      match = mountRegex.exec(appSource);
      continue;
    }
    const routeSource = fs.readFileSync(routeFilePath, 'utf8');
    const relSource = path.posix.join('apps/api/src/routes', routeFileName);
    const isEmulatorRouter = routeFileName === 'devAuth.ts';

    const routerCallRegex = /\brouter\.(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)['"`]/g;
    let routeMatch = routerCallRegex.exec(routeSource);
    while (routeMatch !== null) {
      const [, method, subPath] = routeMatch;
      addRoute(method, joinRoutePath(mountPrefix, subPath), relSource, isEmulatorRouter);
      routeMatch = routerCallRegex.exec(routeSource);
    }

    match = mountRegex.exec(appSource);
  }

  routes.sort((a, b) => a.key.localeCompare(b.key));
  return routes;
}

/**
 * Computes a percentile (0..100) from a sorted numeric array using nearest-rank.
 * @param {number[]} sortedValues
 * @param {number} percentile
 */
export function computePercentile(sortedValues, percentile) {
  if (sortedValues.length === 0) {
    return null;
  }
  const rank = Math.ceil((percentile / 100) * sortedValues.length) - 1;
  const idx = Math.max(0, Math.min(sortedValues.length - 1, rank));
  return Math.round(sortedValues[idx] * 100) / 100;
}

/**
 * Redacts potential secrets/emails from error messages before including in snapshots.
 * @param {string} text
 */
function sanitizeLogMessage(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return text
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\bak_[A-Za-z0-9_-]{8,}\b/g, '[redacted-api-key]')
    .slice(0, 240);
}

/**
 * Determines whether a 4xx HTTP response is an expected protocol response rather than an
 * actionable client error:
 * - HTTP 405 on GET, HEAD, or DELETE /mcp (stateless Streamable HTTP MCP accepts POST only)
 * - HTTP 401 on POST /mcp (OAuth discovery challenge returning WWW-Authenticate)
 * @param {{ method: string; route: string; status: number }} params
 * @returns {boolean}
 */
export function isExpectedClientError({ method, route, status }) {
  const upperMethod = typeof method === 'string' ? method.toUpperCase() : '';
  if (route === '/mcp' && status === 405) {
    return upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'DELETE';
  }
  if (route === '/mcp' && status === 401 && upperMethod === 'POST') {
    return true;
  }
  return false;
}

/**
 * Returns a copy of a status-code count map with keys sorted numerically.
 * @param {Record<string, number>} counts
 * @returns {Record<string, number>}
 */
function sortStatusCodeCounts(counts) {
  /** @type {Record<string, number>} */
  const sorted = {};
  for (const key of Object.keys(counts).sort((a, b) => Number(a) - Number(b))) {
    sorted[key] = counts[key];
  }
  return sorted;
}

/**
 * Extracts the source Cloud Function name from a Cloud Logging entry's resource labels.
 * Canonicalizes casing against known function names (Cloud Run Gen2 lowercases `service_name`).
 * @param {Record<string, unknown>} entry
 * @param {Map<string, string>} canonicalByLower
 * @returns {string}
 */
function extractLogFunctionName(entry, canonicalByLower) {
  const resource = /** @type {Record<string, unknown> | undefined} */ (entry.resource);
  const labels = /** @type {Record<string, unknown> | undefined} */ (resource?.labels);
  const raw =
    typeof labels?.service_name === 'string' && labels.service_name.trim().length > 0
      ? labels.service_name.trim()
      : typeof labels?.function_name === 'string' && labels.function_name.trim().length > 0
        ? labels.function_name.trim()
        : '';
  if (!raw) {
    return 'unknown';
  }
  return canonicalByLower.get(raw.toLowerCase()) ?? raw;
}

/**
 * Aggregates Cloud Logging entries and cross-references against statically defined API routes.
 * @param {{
 *   requestEntries: Array<Record<string, unknown>>;
 *   errorEntries: Array<Record<string, unknown>>;
 *   definedRoutes: Array<{ method: string; route: string; key: string; sourceFile: string; emulatorOnly: boolean }>;
 *   windowStart: string;
 *   windowEnd: string;
 *   telemetryStatus?: 'ok' | 'skipped' | 'error';
 *   telemetryNote?: string;
 *   errorFunctions?: string[];
 *   requestLogsTruncated?: boolean;
 *   errorLogsTruncated?: boolean;
 * }} params
 */
export function aggregateProductionLogs({
  requestEntries,
  errorEntries,
  definedRoutes,
  windowStart,
  windowEnd,
  telemetryStatus = 'ok',
  telemetryNote = '',
  errorFunctions = DEFAULT_ERROR_LOG_FUNCTIONS,
  requestLogsTruncated = false,
  errorLogsTruncated = false,
}) {
  let totalRequests = 0;
  let status2xx = 0;
  let status3xx = 0;
  let status4xx = 0;
  let status5xx = 0;
  let expected4xxCount = 0;

  /** @type {Record<string, number>} */
  const rawStatusCodeCounts = {};
  const endpointMap = new Map();
  const surfaceCounts = {};
  const actorTypeCounts = {};
  const mcpToolMap = new Map();

  for (const entry of requestEntries) {
    const payload = /** @type {Record<string, unknown>} */ (entry.jsonPayload ?? entry);
    if (!payload || typeof payload !== 'object') {
      continue;
    }
    const method = typeof payload.method === 'string' ? payload.method.toUpperCase() : 'UNKNOWN';
    const route = typeof payload.route === 'string' ? payload.route : 'unknown';
    const status = typeof payload.status === 'number' ? payload.status : Number(payload.status);
    const latencyMs =
      typeof payload.latencyMs === 'number' ? payload.latencyMs : Number(payload.latencyMs);

    totalRequests += 1;
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      const codeKey = String(status);
      rawStatusCodeCounts[codeKey] = (rawStatusCodeCounts[codeKey] ?? 0) + 1;
    }
    const isExpected4xx =
      status >= 400 && status < 500 && isExpectedClientError({ method, route, status });
    if (status >= 200 && status < 300) status2xx += 1;
    else if (status >= 300 && status < 400) status3xx += 1;
    else if (status >= 400 && status < 500) {
      status4xx += 1;
      if (isExpected4xx) {
        expected4xxCount += 1;
      }
    } else if (status >= 500) status5xx += 1;

    const surface = typeof payload.surface === 'string' ? payload.surface : 'unknown';
    surfaceCounts[surface] = (surfaceCounts[surface] ?? 0) + 1;

    const actorType = typeof payload.actorType === 'string' ? payload.actorType : 'unknown';
    actorTypeCounts[actorType] = (actorTypeCounts[actorType] ?? 0) + 1;

    const key = `${method} ${route}`;
    let stats = endpointMap.get(key);
    if (!stats) {
      stats = {
        method,
        route,
        key,
        count: 0,
        status4xx: 0,
        expected4xx: 0,
        status5xx: 0,
        /** @type {Record<string, number>} */
        statusCodeCounts: {},
        latencies: [],
      };
      endpointMap.set(key, stats);
    }
    stats.count += 1;
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      const codeKey = String(status);
      stats.statusCodeCounts[codeKey] = (stats.statusCodeCounts[codeKey] ?? 0) + 1;
    }
    if (status >= 400 && status < 500) {
      stats.status4xx += 1;
      if (isExpected4xx) {
        stats.expected4xx += 1;
      }
    }
    if (status >= 500) stats.status5xx += 1;
    if (Number.isFinite(latencyMs) && latencyMs >= 0) {
      stats.latencies.push(latencyMs);
    }

    if (payload.mcpMethod === 'tools/call' && typeof payload.mcpTool === 'string') {
      const toolName = payload.mcpTool;
      let toolStats = mcpToolMap.get(toolName);
      if (!toolStats) {
        toolStats = {
          tool: toolName,
          count: 0,
          errorCount: 0,
          outcomes: {},
          durations: [],
        };
        mcpToolMap.set(toolName, toolStats);
      }
      toolStats.count += 1;
      const outcome = typeof payload.mcpOutcome === 'string' ? payload.mcpOutcome : 'UNKNOWN';
      toolStats.outcomes[outcome] = (toolStats.outcomes[outcome] ?? 0) + 1;
      if (outcome !== 'ok') {
        toolStats.errorCount += 1;
      }
      const dur =
        typeof payload.mcpDurationMs === 'number'
          ? payload.mcpDurationMs
          : Number(payload.mcpDurationMs);
      if (Number.isFinite(dur) && dur >= 0) {
        toolStats.durations.push(dur);
      }
    }
  }

  const actionable4xxCount = status4xx - expected4xxCount;

  const endpointStats = [];
  for (const stats of endpointMap.values()) {
    stats.latencies.sort((a, b) => a - b);
    const avgMs =
      stats.latencies.length > 0
        ? Math.round(
            (stats.latencies.reduce((sum, v) => sum + v, 0) / stats.latencies.length) * 100,
          ) / 100
        : null;
    const epActionable4xx = stats.status4xx - stats.expected4xx;
    endpointStats.push({
      method: stats.method,
      route: stats.route,
      key: stats.key,
      requestCount: stats.count,
      statusCodeCounts: sortStatusCodeCounts(stats.statusCodeCounts),
      status4xxCount: stats.status4xx,
      expected4xxCount: stats.expected4xx,
      actionable4xxCount: epActionable4xx,
      status5xxCount: stats.status5xx,
      errorRate4xx:
        stats.count > 0 ? Math.round((stats.status4xx / stats.count) * 10000) / 10000 : 0,
      actionableErrorRate4xx:
        stats.count > 0 ? Math.round((epActionable4xx / stats.count) * 10000) / 10000 : 0,
      errorRate5xx:
        stats.count > 0 ? Math.round((stats.status5xx / stats.count) * 10000) / 10000 : 0,
      avgLatencyMs: avgMs,
      p50LatencyMs: computePercentile(stats.latencies, 50),
      p95LatencyMs: computePercentile(stats.latencies, 95),
      p99LatencyMs: computePercentile(stats.latencies, 99),
      maxLatencyMs: stats.latencies.length > 0 ? stats.latencies[stats.latencies.length - 1] : null,
    });
  }

  endpointStats.sort((a, b) => b.requestCount - a.requestCount || a.key.localeCompare(b.key));

  const slowestEndpoints = [...endpointStats]
    .filter((ep) => ep.p95LatencyMs !== null)
    .sort(
      (a, b) =>
        (b.p95LatencyMs ?? 0) - (a.p95LatencyMs ?? 0) ||
        (b.maxLatencyMs ?? 0) - (a.maxLatencyMs ?? 0),
    )
    .slice(0, MAX_SLOWEST_ENDPOINTS)
    .map((ep) => ({
      endpoint: ep.key,
      requestCount: ep.requestCount,
      p50LatencyMs: ep.p50LatencyMs,
      p95LatencyMs: ep.p95LatencyMs,
      p99LatencyMs: ep.p99LatencyMs,
      maxLatencyMs: ep.maxLatencyMs,
    }));

  const mcpTools = [...mcpToolMap.values()]
    .map((t) => {
      t.durations.sort((a, b) => a - b);
      return {
        tool: t.tool,
        callCount: t.count,
        errorCount: t.errorCount,
        errorRate: t.count > 0 ? Math.round((t.errorCount / t.count) * 10000) / 10000 : 0,
        p95DurationMs: computePercentile(t.durations, 95),
        outcomes: t.outcomes,
      };
    })
    .sort((a, b) => b.callCount - a.callCount || a.tool.localeCompare(b.tool));

  // Cross-reference defined production routes vs observed routes
  const prodRoutes = definedRoutes.filter((r) => !r.emulatorOnly);
  const definedProdKeys = new Set(prodRoutes.map((r) => r.key));
  const observedKeys = new Set(endpointMap.keys());

  const zeroTrafficRoutes =
    telemetryStatus === 'ok'
      ? prodRoutes
          .filter((r) => !observedKeys.has(r.key))
          .map((r) => ({ method: r.method, route: r.route, sourceFile: r.sourceFile }))
      : [];

  const unmatchedObservedRoutes = endpointStats
    .filter((ep) => !definedProdKeys.has(ep.key))
    .map((ep) => ({
      endpoint: ep.key,
      requestCount: ep.requestCount,
      status4xxCount: ep.status4xxCount,
      status5xxCount: ep.status5xxCount,
    }));

  // Summarize ERROR-severity log entries across all monitored Cloud Functions
  const monitoredFunctions = normalizeFunctionList(errorFunctions);
  const canonicalByLower = new Map(monitoredFunctions.map((fn) => [fn.toLowerCase(), fn]));
  /** @type {Record<string, number>} */
  const errorCountsByFunction = {};
  for (const fn of monitoredFunctions) {
    errorCountsByFunction[fn] = 0;
  }

  const errorGroupMap = new Map();
  for (const entry of errorEntries) {
    const payload = /** @type {Record<string, unknown>} */ (entry.jsonPayload ?? {});
    const sourceFunction = extractLogFunctionName(entry, canonicalByLower);
    errorCountsByFunction[sourceFunction] = (errorCountsByFunction[sourceFunction] ?? 0) + 1;

    const rawMsg =
      typeof payload.message === 'string'
        ? payload.message
        : typeof entry.textPayload === 'string'
          ? entry.textPayload
          : 'Unknown error';
    const route = typeof payload.route === 'string' ? payload.route : 'unknown';
    const tool = typeof payload.tool === 'string' ? payload.tool : null;
    const errorName = typeof payload.errorName === 'string' ? payload.errorName : 'Error';
    const errorCode = typeof payload.errorCode === 'string' ? payload.errorCode : null;
    const groupKey = `${sourceFunction}|${route}|${tool ?? ''}|${errorName}|${errorCode ?? ''}`;
    let group = errorGroupMap.get(groupKey);
    if (!group) {
      group = {
        functionName: sourceFunction,
        route,
        tool,
        errorName,
        errorCode,
        count: 0,
        sampleMessage: sanitizeLogMessage(
          typeof payload.errorMessage === 'string' ? payload.errorMessage : rawMsg,
        ),
        lastSeenAt: typeof entry.timestamp === 'string' ? entry.timestamp : null,
      };
      errorGroupMap.set(groupKey, group);
    }
    group.count += 1;
    if (
      typeof entry.timestamp === 'string' &&
      (!group.lastSeenAt || entry.timestamp > group.lastSeenAt)
    ) {
      group.lastSeenAt = entry.timestamp;
    }
  }

  const errorGroups = [...errorGroupMap.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_SAMPLE_ERRORS);

  return {
    window: { start: windowStart, end: windowEnd },
    telemetryStatus,
    ...(telemetryNote ? { telemetryNote } : {}),
    summary: {
      totalRequests,
      statusCounts: {
        '2xx': status2xx,
        '3xx': status3xx,
        '4xx': status4xx,
        '5xx': status5xx,
      },
      statusCodeCounts: sortStatusCodeCounts(rawStatusCodeCounts),
      expected4xxCount,
      actionable4xxCount,
      errorRate4xx: totalRequests > 0 ? Math.round((status4xx / totalRequests) * 10000) / 10000 : 0,
      actionableErrorRate4xx:
        totalRequests > 0 ? Math.round((actionable4xxCount / totalRequests) * 10000) / 10000 : 0,
      errorRate5xx: totalRequests > 0 ? Math.round((status5xx / totalRequests) * 10000) / 10000 : 0,
      errorLogCount: errorEntries.length,
      errorCountsByFunction,
      requestLogsTruncated: Boolean(requestLogsTruncated),
      errorLogsTruncated: Boolean(errorLogsTruncated),
      definedProductionRouteCount: prodRoutes.length,
      definedEmulatorRouteCount: definedRoutes.length - prodRoutes.length,
      observedDefinedRouteCount:
        telemetryStatus === 'ok' ? prodRoutes.length - zeroTrafficRoutes.length : 0,
      zeroTrafficRouteCount: zeroTrafficRoutes.length,
    },
    surfaceCounts,
    actorTypeCounts,
    endpoints: endpointStats,
    slowestEndpoints,
    mcpTools,
    errorGroups,
    zeroTrafficRoutes,
    unmatchedObservedRoutes,
    definedRoutes: prodRoutes.map((r) => ({
      method: r.method,
      route: r.route,
      sourceFile: r.sourceFile,
    })),
  };
}

/**
 * Recursively lists TypeScript files under a directory, excluding tests.
 * @param {string} dir
 * @returns {string[]}
 */
function listApiSourceFiles(dir) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listApiSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      results.push(full);
    }
  }
  return results;
}

/**
 * Normalizes a Firestore index definition to a canonical signature string.
 * @param {{ collectionGroup: string; fields: Array<{ fieldPath: string; order?: string; arrayConfig?: string }> }} index
 */
function indexSignature(index) {
  const fieldsPart = index.fields
    .map((f) => `${f.fieldPath}:${f.arrayConfig ? f.arrayConfig : f.order || 'ASCENDING'}`)
    .join(',');
  return `${index.collectionGroup}|${fieldsPart}`;
}

/**
 * Checks whether a declared composite index covers a query shape.
 * Firestore composite index matching:
 * - Same collectionGroup
 * - Equality / array-contains filters appear first (in any order for `==`, `in`, `array-contains`)
 * - Range filter field (if any) matches the next field, followed by orderBy fields in order & direction.
 * @param {{ collectionGroup: string; fields: Array<{ fieldPath: string; order?: string; arrayConfig?: string }> }} declaredIndex
 * @param {{ collectionGroup: string; equalityFields: string[]; arrayContainsFields: string[]; rangeFields: string[]; orderBys: Array<{ field: string; direction: string }> }} query
 */
function doesIndexCoverQuery(declaredIndex, query) {
  if (declaredIndex.collectionGroup !== query.collectionGroup) {
    return false;
  }
  const idxFields = declaredIndex.fields;
  const requiredPrefixCount = query.arrayContainsFields.length + query.equalityFields.length;
  if (idxFields.length < requiredPrefixCount) {
    return false;
  }

  // Check array-contains fields exist with CONTAINS in the prefix
  const prefix = idxFields.slice(0, requiredPrefixCount);
  for (const acField of query.arrayContainsFields) {
    if (!prefix.some((f) => f.fieldPath === acField && f.arrayConfig === 'CONTAINS')) {
      return false;
    }
  }
  for (const eqField of query.equalityFields) {
    if (!prefix.some((f) => f.fieldPath === eqField && !f.arrayConfig)) {
      return false;
    }
  }

  // Remaining index fields must satisfy range + orderBy
  const tail = idxFields.slice(requiredPrefixCount);
  if (query.orderBys.length > 0) {
    if (tail.length < query.orderBys.length) {
      return false;
    }
    for (let i = 0; i < query.orderBys.length; i += 1) {
      const ob = query.orderBys[i];
      const idxF = tail[i];
      if (!idxF || idxF.fieldPath !== ob.field || (idxF.order || 'ASCENDING') !== ob.direction) {
        return false;
      }
    }
    return true;
  }

  if (query.rangeFields.length > 0) {
    return query.rangeFields.every((rf) => tail.some((f) => f.fieldPath === rf && !f.arrayConfig));
  }

  return tail.length === 0;
}

/**
 * Determines whether a Firestore query requires a composite index (vs automatic single-field index).
 * @param {{ equalityFields: string[]; arrayContainsFields: string[]; rangeFields: string[]; orderBys: Array<{ field: string; direction: string }> }} query
 */
function requiresCompositeIndex(query) {
  const uniqueFields = new Set([
    ...query.equalityFields,
    ...query.arrayContainsFields,
    ...query.rangeFields,
    ...query.orderBys.map((o) => o.field),
  ]);
  if (uniqueFields.size <= 1) {
    return false;
  }
  // Range or orderBy combined with any filter on another field requires a composite index.
  if (query.rangeFields.length > 0 || query.orderBys.length > 0) {
    return true;
  }
  // array-contains combined with equality filter on another field requires a composite index.
  if (query.arrayContainsFields.length > 0 && query.equalityFields.length > 0) {
    return true;
  }
  // Multiple equality filters on different fields work with single-field index merge in Firestore,
  // unless an explicit composite index is declared (we still match them for index usage tracking).
  return false;
}

/**
 * Extracts Firestore query shapes and potential unbounded scans from apps/api/src/**.
 * @param {string} repoRoot
 */
export function analyzeFirestoreIndexes(repoRoot) {
  const indexesPath = path.join(repoRoot, 'firebase', 'firestore.indexes.json');
  const declaredIndexes = [];

  if (fs.existsSync(indexesPath)) {
    const raw = JSON.parse(fs.readFileSync(indexesPath, 'utf8'));
    if (Array.isArray(raw.indexes)) {
      for (const idx of raw.indexes) {
        declaredIndexes.push({
          collectionGroup: idx.collectionGroup,
          queryScope: idx.queryScope || 'COLLECTION',
          fields: Array.isArray(idx.fields) ? idx.fields : [],
          signature: indexSignature(idx),
        });
      }
    }
  }

  const srcDir = path.join(repoRoot, 'apps', 'api', 'src');
  const files = listApiSourceFiles(srcDir);
  const extractedQueries = [];
  const unboundedScans = [];

  const getLineNumber = (content, index) => content.slice(0, index).split('\n').length;

  const parseChainModifiers = (snippet) => {
    const equalityFields = [];
    const arrayContainsFields = [];
    const rangeFields = [];
    const orderBys = [];

    const whereRegex = /\.where\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*['"`]([^'"`]+)['"`]/g;
    let wMatch = whereRegex.exec(snippet);
    while (wMatch !== null) {
      const [, field, op] = wMatch;
      if (op === 'array-contains' || op === 'array-contains-any') {
        if (!arrayContainsFields.includes(field)) arrayContainsFields.push(field);
      } else if (op === '==' || op === 'in') {
        if (!equalityFields.includes(field)) equalityFields.push(field);
      } else {
        if (!rangeFields.includes(field)) rangeFields.push(field);
      }
      wMatch = whereRegex.exec(snippet);
    }

    const orderRegex = /\.orderBy\s*\(\s*['"`]([^'"`]+)['"`](?:\s*,\s*['"`](asc|desc)['"`])?/gi;
    let oMatch = orderRegex.exec(snippet);
    while (oMatch !== null) {
      const [, field, dir = 'asc'] = oMatch;
      orderBys.push({
        field,
        direction: dir.toUpperCase() === 'DESC' ? 'DESCENDING' : 'ASCENDING',
      });
      oMatch = orderRegex.exec(snippet);
    }

    const hasLimit = /\.limit\s*\(/.test(snippet);
    const hasGet = /\.get\s*\(/.test(snippet) || /\btx\.get\s*\(/.test(snippet);
    const isDocLookup = /^\s*\.doc\s*\(/.test(snippet);

    return {
      equalityFields,
      arrayContainsFields,
      rangeFields,
      orderBys,
      hasLimit,
      hasGet,
      isDocLookup,
    };
  };

  for (const filePath of files) {
    const content = fs.readFileSync(filePath, 'utf8');
    const relPath = path.relative(repoRoot, filePath).replace(/\\/g, '/');

    // Track local `const colVar = db.collection('name')` bindings in this file.
    const colVars = new Map();
    const colVarRegex =
      /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*[^;]*\.collection\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
    let varMatch = colVarRegex.exec(content);
    while (varMatch !== null) {
      colVars.set(varMatch[1], varMatch[2]);
      varMatch = colVarRegex.exec(content);
    }

    // A. scanByUpdatedAt(db.collection('<col>') | colVar, ...)
    const scanRegex =
      /scanByUpdatedAt\s*\(\s*(?:[^,]*\.collection\s*\(\s*['"`]([^'"`]+)['"`]\s*\)|([A-Za-z_$][A-Za-z0-9_$]*))/g;
    let match = scanRegex.exec(content);
    while (match !== null) {
      const collectionGroup = match[1] || colVars.get(match[2]);
      if (collectionGroup) {
        const line = getLineNumber(content, match.index);
        // scanByUpdatedAt uses both archived=='true'|'false' and archived=='all' modes.
        extractedQueries.push({
          collectionGroup,
          equalityFields: ['archived'],
          arrayContainsFields: ['visibleToUserIds'],
          rangeFields: [],
          orderBys: [{ field: 'updatedAt', direction: 'DESCENDING' }],
          sourceFile: relPath,
          line,
          helper: 'scanByUpdatedAt(archived-filtered)',
          bounded: true,
        });
        extractedQueries.push({
          collectionGroup,
          equalityFields: [],
          arrayContainsFields: ['visibleToUserIds'],
          rangeFields: [],
          orderBys: [{ field: 'updatedAt', direction: 'DESCENDING' }],
          sourceFile: relPath,
          line,
          helper: 'scanByUpdatedAt(archived-all)',
          bounded: true,
        });
      }
      match = scanRegex.exec(content);
    }

    // B. visibleCardsQuery / visibleNotesQuery / visibleCollectionQuery
    const helperRegex =
      /\b(visibleCardsQuery|visibleNotesQuery|visibleCollectionQuery)\s*\(\s*(?:[^,]*\.collection\s*\(\s*['"`]([^'"`]+)['"`]\s*\)\s*,[^)]*|[^)]*)\)/g;
    match = helperRegex.exec(content);
    while (match !== null) {
      const [, helperName, explicitCol] = match;
      let collectionGroup = null;
      if (helperName === 'visibleCardsQuery') collectionGroup = 'cards';
      else if (helperName === 'visibleNotesQuery') collectionGroup = 'notes';
      else if (explicitCol) collectionGroup = explicitCol;

      if (
        collectionGroup &&
        relPath !== 'apps/api/src/lib/visibility.ts' &&
        relPath !== 'apps/api/src/lib/boundedScan.ts'
      ) {
        const line = getLineNumber(content, match.index);
        const afterStart = match.index + match[0].length;
        const rawSnippet = content.slice(afterStart, afterStart + 500);
        const nextQueryIdx = rawSnippet.search(
          /\b(?:visibleCardsQuery|visibleNotesQuery|visibleCollectionQuery)\s*\(|\b\w+\.collection\s*\(/,
        );
        const boundedRaw = nextQueryIdx >= 0 ? rawSnippet.slice(0, nextQueryIdx) : rawSnippet;
        const stmtEnd = boundedRaw.indexOf('.get()');
        const effectiveSnippet =
          stmtEnd >= 0 ? boundedRaw.slice(0, stmtEnd + 6) : boundedRaw.slice(0, 320);
        const parsed = parseChainModifiers(effectiveSnippet);
        const arrayContainsFields = [
          'visibleToUserIds',
          ...parsed.arrayContainsFields.filter((f) => f !== 'visibleToUserIds'),
        ];

        extractedQueries.push({
          collectionGroup,
          equalityFields: parsed.equalityFields,
          arrayContainsFields,
          rangeFields: parsed.rangeFields,
          orderBys: parsed.orderBys,
          sourceFile: relPath,
          line,
          helper: helperName,
          bounded: parsed.hasLimit,
        });

        if (parsed.hasGet && !parsed.hasLimit) {
          unboundedScans.push({
            collectionGroup,
            sourceFile: relPath,
            line,
            pattern: `${helperName} without .limit()`,
          });
        }
      }
      match = helperRegex.exec(content);
    }

    // C. Direct .collection('<col>') queries (skipping those inside visibleCollectionQuery/scanByUpdatedAt)
    const directColRegex = /\.collection\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
    match = directColRegex.exec(content);
    while (match !== null) {
      const collectionGroup = match[1];
      const prefixContext = content.slice(Math.max(0, match.index - 40), match.index);
      if (/(?:visibleCollectionQuery|scanByUpdatedAt)\s*\(\s*[^)]*$/.test(prefixContext)) {
        match = directColRegex.exec(content);
        continue;
      }

      const afterStart = match.index + match[0].length;
      const rawSnippet = content.slice(afterStart, afterStart + 400);
      const nextColIdx = rawSnippet.search(/\.collection\s*\(/);
      const snippet = nextColIdx >= 0 ? rawSnippet.slice(0, nextColIdx) : rawSnippet;
      const semiIdx = snippet.indexOf(';');
      const tightSnippet = semiIdx >= 0 ? snippet.slice(0, semiIdx + 1) : snippet;
      const parsed = parseChainModifiers(tightSnippet);

      if (!parsed.isDocLookup) {
        const line = getLineNumber(content, match.index);
        const hasFiltersOrSort =
          parsed.equalityFields.length > 0 ||
          parsed.arrayContainsFields.length > 0 ||
          parsed.rangeFields.length > 0 ||
          parsed.orderBys.length > 0;

        if (hasFiltersOrSort) {
          extractedQueries.push({
            collectionGroup,
            equalityFields: parsed.equalityFields,
            arrayContainsFields: parsed.arrayContainsFields,
            rangeFields: parsed.rangeFields,
            orderBys: parsed.orderBys,
            sourceFile: relPath,
            line,
            helper: 'collection',
            bounded: parsed.hasLimit,
          });
          if (parsed.hasGet && !parsed.hasLimit) {
            unboundedScans.push({
              collectionGroup,
              sourceFile: relPath,
              line,
              pattern: `collection('${collectionGroup}') query without .limit()`,
            });
          }
        } else if (/^\s*\.get\s*\(/.test(tightSnippet)) {
          unboundedScans.push({
            collectionGroup,
            sourceFile: relPath,
            line,
            pattern: `full collection('${collectionGroup}').get() scan without filters or .limit()`,
          });
        }
      }

      match = directColRegex.exec(content);
    }
  }

  // Match queries against declared composite indexes
  const matchedIndexSignatures = new Set();
  const potentiallyMissingIndexes = [];
  const missingSeen = new Set();

  for (const query of extractedQueries) {
    let matched = false;
    for (const idx of declaredIndexes) {
      if (doesIndexCoverQuery(idx, query)) {
        matched = true;
        matchedIndexSignatures.add(idx.signature);
      }
    }

    if (!matched && requiresCompositeIndex(query)) {
      const missingKey = `${query.collectionGroup}|${query.arrayContainsFields.join(',')}|${query.equalityFields.join(',')}|${query.rangeFields.join(',')}|${query.orderBys.map((o) => `${o.field}:${o.direction}`).join(',')}`;
      if (!missingSeen.has(missingKey)) {
        missingSeen.add(missingKey);
        potentiallyMissingIndexes.push({
          collectionGroup: query.collectionGroup,
          arrayContainsFields: query.arrayContainsFields,
          equalityFields: query.equalityFields,
          rangeFields: query.rangeFields,
          orderBys: query.orderBys,
          sourceFile: query.sourceFile,
          line: query.line,
        });
      }
    }
  }

  const potentiallyUnusedIndexes = declaredIndexes
    .filter((idx) => !matchedIndexSignatures.has(idx.signature))
    .map((idx) => ({
      collectionGroup: idx.collectionGroup,
      queryScope: idx.queryScope,
      fields: idx.fields,
      signature: idx.signature,
    }));

  // Deduplicate unbounded scans by file + line + collection
  const scanSeen = new Set();
  const dedupedScans = [];
  for (const scan of unboundedScans) {
    const key = `${scan.sourceFile}:${scan.line}:${scan.collectionGroup}`;
    if (!scanSeen.has(key)) {
      scanSeen.add(key);
      dedupedScans.push(scan);
    }
  }

  return {
    declaredIndexCount: declaredIndexes.length,
    extractedQueryCount: extractedQueries.length,
    declaredIndexes: declaredIndexes.map((idx) => ({
      collectionGroup: idx.collectionGroup,
      queryScope: idx.queryScope,
      fields: idx.fields,
    })),
    potentiallyMissingIndexes,
    potentiallyUnusedIndexes,
    unboundedScans: dedupedScans.slice(0, MAX_UNBOUNDED_SCANS),
    unboundedScanCount: dedupedScans.length,
  };
}

/**
 * Resolves a GCP OAuth2 access token from env, ADC (firebase-admin), or gcloud CLI.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string | null>}
 */
export async function resolveGcpAccessToken(env = process.env) {
  if (env.GCP_ACCESS_TOKEN && env.GCP_ACCESS_TOKEN.trim().length > 0) {
    return env.GCP_ACCESS_TOKEN.trim();
  }
  if (env.GOOGLE_OAUTH_ACCESS_TOKEN && env.GOOGLE_OAUTH_ACCESS_TOKEN.trim().length > 0) {
    return env.GOOGLE_OAUTH_ACCESS_TOKEN.trim();
  }

  try {
    const { applicationDefault } = await import('firebase-admin/app');
    const token = await applicationDefault().getAccessToken();
    if (token && typeof token.access_token === 'string' && token.access_token.length > 0) {
      return token.access_token;
    }
  } catch {
    // Fall through to gcloud CLI fallback
  }

  try {
    const out = execFileSync('gcloud', ['auth', 'print-access-token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }).trim();
    if (out.length > 0) {
      return out;
    }
  } catch {
    // No gcloud credentials available
  }

  return null;
}

/**
 * Fetches Cloud Logging entries for a filter via the REST API.
 * Returns `{ entries, truncated }` where `truncated` is true whenever `nextPageToken`
 * remains after fetching the final allowed page.
 * @param {{
 *   projectId: string;
 *   accessToken: string;
 *   filter: string;
 *   maxPages?: number;
 *   pageSize?: number;
 *   fetchFn?: typeof fetch;
 * }} params
 * @returns {Promise<{ entries: Array<Record<string, unknown>>; truncated: boolean }>}
 */
export async function fetchCloudLoggingEntries({
  projectId,
  accessToken,
  filter,
  maxPages = MAX_LOGGING_PAGES,
  pageSize = LOGGING_PAGE_SIZE,
  fetchFn = fetch,
}) {
  const entries = [];
  let pageToken = undefined;
  let truncated = false;

  for (let page = 0; page < maxPages; page += 1) {
    const body = {
      resourceNames: [`projects/${projectId}`],
      filter,
      orderBy: 'timestamp desc',
      pageSize,
      ...(pageToken ? { pageToken } : {}),
    };

    const res = await fetchFn('https://logging.googleapis.com/v2/entries:list', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `Cloud Logging entries:list failed (HTTP ${res.status}): ${errText.slice(0, 300)}`,
      );
    }

    const data =
      /** @type {{ entries?: Array<Record<string, unknown>>; nextPageToken?: string }} */ (
        await res.json()
      );
    if (Array.isArray(data.entries)) {
      entries.push(...data.entries);
    }
    if (!data.nextPageToken) {
      break;
    }
    pageToken = data.nextPageToken;
    if (page === maxPages - 1) {
      truncated = true;
    }
  }

  return { entries, truncated };
}

/**
 * Fetches a single Cloud Monitoring timeSeries metric and aggregates totals/daily averages.
 * @param {{
 *   projectId: string;
 *   accessToken: string;
 *   metricType: string;
 *   windowStart: string;
 *   windowEnd: string;
 *   lookbackDays: number;
 *   fetchFn?: typeof fetch;
 * }} params
 */
export async function fetchCloudMonitoringMetric({
  projectId,
  accessToken,
  metricType,
  windowStart,
  windowEnd,
  lookbackDays,
  fetchFn = fetch,
}) {
  const url = new URL(
    `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(projectId)}/timeSeries`,
  );
  url.searchParams.set('filter', `metric.type="${metricType}"`);
  url.searchParams.set('interval.startTime', windowStart);
  url.searchParams.set('interval.endTime', windowEnd);
  url.searchParams.set('aggregation.alignmentPeriod', '86400s');
  url.searchParams.set('aggregation.perSeriesAligner', 'ALIGN_SUM');
  url.searchParams.set('aggregation.crossSeriesReducer', 'REDUCE_SUM');

  const res = await fetchFn(url.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Cloud Monitoring query failed for ${metricType} (HTTP ${res.status}): ${errText.slice(0, 240)}`,
    );
  }

  const data =
    /** @type {{ timeSeries?: Array<{ points?: Array<{ value?: { int64Value?: string; doubleValue?: number } }> }> }} */ (
      await res.json()
    );

  return aggregateTimeSeries(data.timeSeries ?? [], lookbackDays);
}

/**
 * Aggregates Cloud Monitoring timeSeries points into total, daily average, and peak daily value.
 * @param {Array<{ points?: Array<{ value?: { int64Value?: string; doubleValue?: number } }> }>} timeSeries
 * @param {number} lookbackDays
 */
export function aggregateTimeSeries(timeSeries, lookbackDays) {
  let total = 0;
  let peakDaily = 0;
  let pointCount = 0;

  for (const series of timeSeries) {
    const points = Array.isArray(series.points) ? series.points : [];
    for (const point of points) {
      const rawVal =
        point?.value?.int64Value !== undefined
          ? Number(point.value.int64Value)
          : typeof point?.value?.doubleValue === 'number'
            ? point.value.doubleValue
            : 0;
      if (Number.isFinite(rawVal)) {
        total += rawVal;
        if (rawVal > peakDaily) {
          peakDaily = rawVal;
        }
        pointCount += 1;
      }
    }
  }

  const days = Math.max(1, lookbackDays);
  return {
    total: Math.round(total),
    dailyAverage: Math.round((total / days) * 100) / 100,
    peakDaily: Math.round(peakDaily),
    pointCount,
  };
}

/**
 * Fetches all Firestore cost-relevant metrics from Cloud Monitoring, handling missing metrics gracefully.
 * @param {{
 *   projectId: string;
 *   accessToken: string | null;
 *   windowStart: string;
 *   windowEnd: string;
 *   lookbackDays: number;
 *   fetchFn?: typeof fetch;
 * }} params
 */
export async function collectFirestoreMetrics({
  projectId,
  accessToken,
  windowStart,
  windowEnd,
  lookbackDays,
  fetchFn = fetch,
}) {
  if (!projectId || !accessToken) {
    return {
      status: 'skipped',
      note: !projectId
        ? 'GCP project ID not configured; skipped Cloud Monitoring query.'
        : 'GCP credentials unavailable; skipped Cloud Monitoring query.',
      metrics: {},
      readToWriteRatio: null,
      warnings: [],
    };
  }

  const metrics = {};
  const warnings = [];

  for (const def of FIRESTORE_METRIC_TYPES) {
    try {
      const agg = await fetchCloudMonitoringMetric({
        projectId,
        accessToken,
        metricType: def.type,
        windowStart,
        windowEnd,
        lookbackDays,
        fetchFn,
      });
      metrics[def.key] = {
        metricType: def.type,
        ...agg,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(message);
      metrics[def.key] = {
        metricType: def.type,
        total: null,
        dailyAverage: null,
        peakDaily: null,
        pointCount: 0,
        error: message,
      };
    }
  }

  const readTotal = metrics.reads?.total;
  const writeTotal = metrics.writes?.total;
  const readToWriteRatio =
    typeof readTotal === 'number' && typeof writeTotal === 'number' && writeTotal > 0
      ? Math.round((readTotal / writeTotal) * 100) / 100
      : null;

  return {
    status: warnings.length === FIRESTORE_METRIC_TYPES.length ? 'error' : 'ok',
    metrics,
    readToWriteRatio,
    warnings,
  };
}

/**
 * Builds the Stitch context payload for the production logs stream.
 * @param {{
 *   aggregatedLogs: ReturnType<typeof aggregateProductionLogs>;
 *   lookbackDays: number;
 *   ttlDays: number;
 *   now?: Date;
 *   functionName?: string;
 *   errorFunctions?: string[];
 *   region?: string;
 * }} params
 */
export function buildProductionLogsPayload({
  aggregatedLogs,
  lookbackDays,
  ttlDays,
  now = new Date(),
  functionName = DEFAULT_CLOUD_FUNCTION,
  errorFunctions = DEFAULT_ERROR_LOG_FUNCTIONS,
  region = DEFAULT_CLOUD_REGION,
}) {
  const expireTime = new Date(now.getTime() + ttlDays * 86_400_000).toISOString();
  const s = aggregatedLogs.summary;
  const dateLabel = now.toISOString().slice(0, 10);
  const monitoredErrorFunctions = normalizeFunctionList(errorFunctions);

  const truncatedStreams = [];
  if (s.requestLogsTruncated) truncatedStreams.push('request logs');
  if (s.errorLogsTruncated) truncatedStreams.push('error logs');
  const truncationWarning =
    truncatedStreams.length > 0
      ? ` WARNING: ${truncatedStreams.join(' and ')} truncated at page cap.`
      : '';

  const description =
    aggregatedLogs.telemetryStatus === 'ok'
      ? `Weekly production API logs snapshot (${lookbackDays}d ending ${dateLabel}, function=${functionName}/${region}, errorFunctions=${monitoredErrorFunctions.join(',')}): ${s.totalRequests} requests, ${(s.errorRate4xx * 100).toFixed(2)}% 4xx (${(s.actionableErrorRate4xx * 100).toFixed(2)}% actionable), ${(s.errorRate5xx * 100).toFixed(2)}% 5xx, ${s.errorLogCount} error logs, ${s.zeroTrafficRouteCount}/${s.definedProductionRouteCount} zero-traffic routes.${truncationWarning}`
      : `Weekly production API route & logs snapshot (${lookbackDays}d ending ${dateLabel}, function=${functionName}/${region}, errorFunctions=${monitoredErrorFunctions.join(',')}): ${s.definedProductionRouteCount} defined production routes discovered (live Cloud Logging ${aggregatedLogs.telemetryStatus}).${truncationWarning}`;

  return {
    dataSource: PRODUCTION_LOGS_DATA_SOURCE,
    description,
    schema: PRODUCTION_LOGS_SCHEMA,
    annotations: {
      repo: DEFAULT_REPO_SLUG,
      stream: PRODUCTION_LOGS_STREAM,
      managedBy: MANAGED_BY_ANNOTATION,
      environment: 'production',
      functionName,
      errorFunctions: monitoredErrorFunctions.join(','),
      region,
      lookbackDays: String(lookbackDays),
    },
    expireTime,
    data: {
      generatedAt: now.toISOString(),
      functionName,
      errorFunctions: monitoredErrorFunctions,
      region,
      lookbackDays,
      ...aggregatedLogs,
    },
  };
}

/**
 * Builds the Stitch context payload for the Firestore query & index telemetry stream.
 * @param {{
 *   indexAnalysis: ReturnType<typeof analyzeFirestoreIndexes>;
 *   monitoringMetrics: Awaited<ReturnType<typeof collectFirestoreMetrics>>;
 *   windowStart: string;
 *   windowEnd: string;
 *   lookbackDays: number;
 *   ttlDays: number;
 *   now?: Date;
 * }} params
 */
export function buildFirestoreTelemetryPayload({
  indexAnalysis,
  monitoringMetrics,
  windowStart,
  windowEnd,
  lookbackDays,
  ttlDays,
  now = new Date(),
}) {
  const expireTime = new Date(now.getTime() + ttlDays * 86_400_000).toISOString();
  const dateLabel = now.toISOString().slice(0, 10);

  const readsTotal = monitoringMetrics.metrics?.reads?.total;
  const writesTotal = monitoringMetrics.metrics?.writes?.total;
  const metricsSummary =
    monitoringMetrics.status === 'ok' && typeof readsTotal === 'number'
      ? `${readsTotal} reads, ${writesTotal ?? 0} writes`
      : `Cloud Monitoring ${monitoringMetrics.status}`;

  const description = `Weekly Firestore telemetry & index snapshot (${lookbackDays}d ending ${dateLabel}): ${metricsSummary}; ${indexAnalysis.declaredIndexCount} declared indexes, ${indexAnalysis.potentiallyMissingIndexes.length} potentially missing, ${indexAnalysis.potentiallyUnusedIndexes.length} potentially unused, ${indexAnalysis.unboundedScanCount} unbounded scans.`;

  return {
    dataSource: FIRESTORE_TELEMETRY_DATA_SOURCE,
    description,
    schema: FIRESTORE_TELEMETRY_SCHEMA,
    annotations: {
      repo: DEFAULT_REPO_SLUG,
      stream: FIRESTORE_TELEMETRY_STREAM,
      managedBy: MANAGED_BY_ANNOTATION,
      environment: 'production',
      lookbackDays: String(lookbackDays),
    },
    expireTime,
    data: {
      generatedAt: now.toISOString(),
      window: { start: windowStart, end: windowEnd },
      lookbackDays,
      monitoring: monitoringMetrics,
      indexAnalysis,
    },
  };
}

/**
 * Resolves how to invoke the Stitch CLI (`stitch` if installed, else `npx --yes @google/stitch`).
 * @param {string} [overrideBin]
 */
export function resolveStitchCommand(overrideBin = '') {
  if (overrideBin) {
    return { cmd: overrideBin, prefixArgs: [] };
  }
  try {
    execFileSync('stitch', ['--version'], {
      stdio: 'ignore',
      timeout: 5_000,
    });
    return { cmd: 'stitch', prefixArgs: [] };
  } catch {
    return { cmd: 'npx', prefixArgs: ['--yes', '@google/stitch'] };
  }
}

/**
 * Executes a Stitch CLI command and parses its JSON output.
 * @param {string[]} args
 * @param {{ stitchBin?: string; env?: NodeJS.ProcessEnv }} [options]
 */
export function defaultRunStitch(args, options = {}) {
  const { cmd, prefixArgs } = resolveStitchCommand(options.stitchBin);
  const stdout = execFileSync(cmd, [...prefixArgs, ...args], {
    encoding: 'utf8',
    env: options.env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const trimmed = stdout.trim();
  if (!trimmed) {
    return {};
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return { raw: trimmed };
  }
}

/**
 * Extracts a normalized list of context records from `stitch find contexts --json` output.
 * @param {unknown} response
 */
export function extractContextList(response) {
  if (Array.isArray(response)) {
    return response;
  }
  if (!response || typeof response !== 'object') {
    return [];
  }
  const obj = /** @type {Record<string, unknown>} */ (response);
  if (Array.isArray(obj.contexts)) return obj.contexts;
  if (Array.isArray(obj.items)) return obj.items;
  if (Array.isArray(obj.data)) return obj.data;
  if (obj.data && typeof obj.data === 'object') {
    const inner = /** @type {Record<string, unknown>} */ (obj.data);
    if (Array.isArray(inner.contexts)) return inner.contexts;
    if (Array.isArray(inner.items)) return inner.items;
  }
  return [];
}

/**
 * Extracts the context ID from a Stitch context record (`id` or trailing segment of `name`).
 * @param {Record<string, unknown>} record
 */
function extractContextId(record) {
  if (typeof record.id === 'string' && record.id.trim().length > 0) {
    return record.id.trim();
  }
  if (typeof record.name === 'string' && record.name.trim().length > 0) {
    const parts = record.name.trim().split('/');
    return parts[parts.length - 1] || null;
  }
  return null;
}

/**
 * Finds an existing context ID matching by managed annotations (`stream`) or `dataSource`.
 * @param {Array<Record<string, unknown>>} contexts
 * @param {{ stream: string; dataSource: string }} matchers
 * @returns {string | null}
 */
export function findMatchingContextId(contexts, { stream, dataSource }) {
  // Prefer exact match on managedBy + stream annotations
  for (const ctx of contexts) {
    if (!ctx || typeof ctx !== 'object') continue;
    const annotations = /** @type {Record<string, unknown> | undefined} */ (ctx.annotations);
    if (
      annotations &&
      annotations.managedBy === MANAGED_BY_ANNOTATION &&
      annotations.stream === stream
    ) {
      const id = extractContextId(ctx);
      if (id) return id;
    }
  }

  // Fallback: match by dataSource
  for (const ctx of contexts) {
    if (!ctx || typeof ctx !== 'object') continue;
    if (ctx.dataSource === dataSource) {
      const id = extractContextId(ctx);
      if (id) return id;
    }
  }

  return null;
}

/**
 * Validates and optionally syncs (create or edit in place) a single context payload via Stitch CLI.
 * @param {{
 *   workspace?: string;
 *   payload: Record<string, unknown>;
 *   stream: string;
 *   dryRun: boolean;
 *   existingContexts?: Array<Record<string, unknown>>;
 *   runStitch?: typeof defaultRunStitch;
 * }} params
 */
export function syncContextToStitch({
  workspace,
  payload,
  stream,
  dryRun,
  existingContexts = [],
  runStitch = defaultRunStitch,
}) {
  const resolvedWorkspace =
    (workspace ?? '').trim() || (dryRun ? DRY_RUN_PLACEHOLDER_WORKSPACE_ID : '');
  if (!resolvedWorkspace) {
    throw new Error('STITCH_WORKSPACE_ID (--workspace) is required for live Stitch context sync.');
  }

  const payloadJson = JSON.stringify(payload);
  const existingId = dryRun
    ? null
    : findMatchingContextId(existingContexts, {
        stream,
        dataSource: String(payload.dataSource ?? ''),
      });

  // Always validate payload with Stitch CLI --dry-run before sending live data.
  const dryRunArgs = existingId
    ? ['edit', 'context', existingId, '-w', resolvedWorkspace, '--dry-run', '--json', payloadJson]
    : ['create', 'context', '-w', resolvedWorkspace, '--dry-run', '--json', payloadJson];
  const validation = runStitch(dryRunArgs);

  if (dryRun) {
    return {
      action: 'dry-run',
      contextId: null,
      stream,
      dataSource: payload.dataSource,
      description: payload.description,
      validation,
    };
  }

  if (existingId) {
    const response = runStitch([
      'edit',
      'context',
      existingId,
      '-w',
      resolvedWorkspace,
      '--json',
      payloadJson,
    ]);
    return {
      action: 'updated',
      contextId: existingId,
      stream,
      dataSource: payload.dataSource,
      description: payload.description,
      validation,
      response,
    };
  }

  const response = runStitch(['create', 'context', '-w', resolvedWorkspace, '--json', payloadJson]);
  const createdId =
    response && typeof response === 'object'
      ? extractContextId(
          /** @type {Record<string, unknown>} */ (
            /** @type {Record<string, unknown>} */ (response).data ?? response
          ),
        )
      : null;

  return {
    action: 'created',
    contextId: createdId,
    stream,
    dataSource: payload.dataSource,
    description: payload.description,
    validation,
    response,
  };
}

/**
 * Orchestrates collecting both snapshots, validating schemas, and syncing to Stitch Loop.
 * @param {{
 *   dryRun: boolean;
 *   skipGcp?: boolean;
 *   workspace?: string;
 *   project: string;
 *   functionName?: string;
 *   errorFunctions?: string[];
 *   region?: string;
 *   lookbackDays?: number;
 *   ttlDays?: number;
 *   maxLoggingPages?: number;
 *   repoRoot?: string;
 *   stitchBin?: string;
 *   outputPath?: string;
 *   now?: Date;
 *   fetchFn?: typeof fetch;
 *   getAccessToken?: () => Promise<string | null>;
 *   runStitch?: typeof defaultRunStitch;
 * }} options
 */
export async function runContextSync(options) {
  const resolvedWorkspace =
    (options.workspace ?? '').trim() || (options.dryRun ? DRY_RUN_PLACEHOLDER_WORKSPACE_ID : '');
  if (!options.dryRun && !resolvedWorkspace) {
    throw new Error('STITCH_WORKSPACE_ID (--workspace) is required for live Stitch context sync.');
  }

  const now = options.now ?? new Date();
  const lookbackDays = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
  const ttlDays = options.ttlDays ?? DEFAULT_TTL_DAYS;
  const functionName = options.functionName ?? DEFAULT_CLOUD_FUNCTION;
  const errorFunctions = normalizeFunctionList(
    options.errorFunctions ?? DEFAULT_ERROR_LOG_FUNCTIONS,
  );
  const maxLoggingPages = options.maxLoggingPages ?? DEFAULT_MAX_LOGGING_PAGES;
  const region = options.region ?? DEFAULT_CLOUD_REGION;
  const repoRoot = options.repoRoot ?? process.cwd();
  const fetchFn = options.fetchFn ?? fetch;
  const runStitch =
    options.runStitch ?? ((args) => defaultRunStitch(args, { stitchBin: options.stitchBin }));

  const windowEnd = now.toISOString();
  const windowStart = new Date(now.getTime() - lookbackDays * 86_400_000).toISOString();

  // 1. Verify Stitch CLI context schema is available (also ensures loop experiment is readable).
  const schemaCheck = runStitch(['create', 'context', '--schema']);

  // 2. Static codebase analyses (always run, no credentials required).
  const definedRoutes = discoverApiRoutes(repoRoot);
  const indexAnalysis = analyzeFirestoreIndexes(repoRoot);

  // 3. Resolve GCP access token (skipped in --skip-gcp or when no project ID is set).
  const shouldQueryGcp = !options.skipGcp && Boolean(options.project);
  const accessToken = shouldQueryGcp
    ? await (options.getAccessToken ? options.getAccessToken() : resolveGcpAccessToken())
    : null;

  // 4. Collect Cloud Logging telemetry (request logs scoped to `api`; error logs across all monitored functions).
  let requestEntries = [];
  let errorEntries = [];
  let requestLogsTruncated = false;
  let errorLogsTruncated = false;
  let loggingStatus = 'skipped';
  let loggingNote = '';

  if (!shouldQueryGcp) {
    loggingNote = options.skipGcp
      ? 'GCP telemetry explicitly skipped (--skip-gcp).'
      : 'GCP project ID not configured; skipped Cloud Logging query.';
  } else if (!accessToken) {
    loggingNote = 'GCP credentials unavailable; skipped Cloud Logging query.';
  } else {
    try {
      const requestServiceFilter = buildFunctionLogFilter([functionName]);
      const errorServiceFilter = buildFunctionLogFilter(errorFunctions);
      const timeFilter = `timestamp>="${windowStart}" AND timestamp<="${windowEnd}"`;

      const [requestResult, errorResult] = await Promise.all([
        fetchCloudLoggingEntries({
          projectId: options.project,
          accessToken,
          filter: `${requestServiceFilter} AND ${timeFilter} AND jsonPayload.message="request"`,
          maxPages: maxLoggingPages,
          fetchFn,
        }),
        fetchCloudLoggingEntries({
          projectId: options.project,
          accessToken,
          filter: `${errorServiceFilter} AND ${timeFilter} AND severity>=ERROR`,
          maxPages: maxLoggingPages,
          fetchFn,
        }),
      ]);
      requestEntries = requestResult.entries;
      requestLogsTruncated = requestResult.truncated;
      errorEntries = errorResult.entries;
      errorLogsTruncated = errorResult.truncated;
      loggingStatus = 'ok';
    } catch (error) {
      loggingStatus = 'error';
      loggingNote = error instanceof Error ? error.message : String(error);
    }
  }

  const aggregatedLogs = aggregateProductionLogs({
    requestEntries,
    errorEntries,
    definedRoutes,
    windowStart,
    windowEnd,
    telemetryStatus: /** @type {'ok' | 'skipped' | 'error'} */ (loggingStatus),
    telemetryNote: loggingNote,
    errorFunctions,
    requestLogsTruncated,
    errorLogsTruncated,
  });

  // 5. Collect Firestore Cloud Monitoring metrics.
  const monitoringMetrics = await collectFirestoreMetrics({
    projectId: options.skipGcp ? '' : options.project,
    accessToken,
    windowStart,
    windowEnd,
    lookbackDays,
    fetchFn,
  });

  // 6. Build payloads for both context streams.
  const productionLogsPayload = buildProductionLogsPayload({
    aggregatedLogs,
    lookbackDays,
    ttlDays,
    now,
    functionName,
    errorFunctions,
    region,
  });

  const firestoreTelemetryPayload = buildFirestoreTelemetryPayload({
    indexAnalysis,
    monitoringMetrics,
    windowStart,
    windowEnd,
    lookbackDays,
    ttlDays,
    now,
  });

  // 7. In live mode, list existing contexts once so we can refresh matching snapshots in place.
  let existingContexts = [];
  if (!options.dryRun) {
    const listed = runStitch(['find', 'contexts', '-w', resolvedWorkspace, '--json']);
    existingContexts = extractContextList(listed);
  }

  // 8. Validate and sync both streams.
  const results = [
    syncContextToStitch({
      workspace: resolvedWorkspace,
      payload: productionLogsPayload,
      stream: PRODUCTION_LOGS_STREAM,
      dryRun: options.dryRun,
      existingContexts,
      runStitch,
    }),
    syncContextToStitch({
      workspace: resolvedWorkspace,
      payload: firestoreTelemetryPayload,
      stream: FIRESTORE_TELEMETRY_STREAM,
      dryRun: options.dryRun,
      existingContexts,
      runStitch,
    }),
  ];

  const summary = {
    workspace: resolvedWorkspace,
    dryRun: options.dryRun,
    window: { start: windowStart, end: windowEnd },
    schemaVerified: Boolean(schemaCheck && typeof schemaCheck === 'object'),
    results,
    payloads: {
      [PRODUCTION_LOGS_STREAM]: productionLogsPayload,
      [FIRESTORE_TELEMETRY_STREAM]: firestoreTelemetryPayload,
    },
  };

  if (options.outputPath) {
    fs.writeFileSync(options.outputPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }

  return summary;
}

function printHelp() {
  console.log(`Usage: node scripts/stitch-context-sync.mjs [options]

Collects weekly production logs (Cloud Logging + API route analysis) and Firestore
telemetry (Cloud Monitoring + firestore.indexes.json analysis) and syncs them into
Stitch Loop via @google/stitch.

Options:
  --dry-run                  Run static analysis, build payloads, and validate via Stitch CLI
                             without writing live contexts or requiring STITCH_API_KEY
  --skip-gcp                 Skip live GCP Cloud Logging and Cloud Monitoring queries
  --workspace <id>           Stitch workspace ID (env: STITCH_WORKSPACE_ID; required for live runs)
  --project <id>             GCP project ID (env: GCP_PROJECT_ID or FIREBASE_PROJECT_ID)
  --error-functions <list>   Comma-separated Cloud Functions to query for severity>=ERROR logs
                             (env: CLOUD_ERROR_FUNCTIONS; default: ${DEFAULT_ERROR_LOG_FUNCTIONS.join(',')})
  --days <n>                 Lookback window in days (default: ${DEFAULT_LOOKBACK_DAYS})
  --ttl-days <n>             Context expireTime rolling TTL in days (default: ${DEFAULT_TTL_DAYS})
  --max-logging-pages <n>    Max Cloud Logging pages per query, 1,000 entries/page
                             (env: STITCH_MAX_LOGGING_PAGES; default: ${DEFAULT_MAX_LOGGING_PAGES})
  --repo-root <path>         Repository root directory (default: cwd)
  --stitch-bin <path>        Explicit path to stitch CLI binary
  --output <path>            Optional file path to write JSON summary output
  -h, --help                 Show this help message
`);
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const summary = await runContextSync(options);
  for (const item of summary.results) {
    const idLabel = item.contextId ? ` (${item.contextId})` : '';
    console.log(`[${item.action}] ${item.stream}${idLabel}: ${item.description}`);
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

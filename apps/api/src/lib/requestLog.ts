import { isUiClientSurface, type ActorType } from '@agent-kanban/shared';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { write } from 'firebase-functions/logger';
import { logCaughtError } from './errorLog.js';
import type { McpObservation } from '../types/express.js';

export const REQUEST_LOG_MESSAGE = 'request';

export const REQUEST_SURFACES = ['web_ui', 'mobile_ui', 'mcp', 'api', 'system'] as const;
export type RequestSurface = (typeof REQUEST_SURFACES)[number];

export const REQUEST_ACTOR_TYPES = ['human', 'agent', 'system', 'anonymous'] as const;
export type RequestActorType = (typeof REQUEST_ACTOR_TYPES)[number];

const SAFE_ROUTE_PATTERN = /^\/[A-Za-z0-9._~:+/-]{0,199}$/;
const SAFE_ACTOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MCP_METHOD_PATTERN = /^[a-z][a-z0-9/_-]{0,63}$/;
const MCP_TOOL_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_CAPTURE_BYTES = 65_536;
const MAX_TOOL_TEXT_CHARS = 8_000;
const MAX_LOGGED_MS = 3_600_000;

const JSON_RPC_CODES: Record<number, string> = {
  [-32700]: 'PARSE_ERROR',
  [-32600]: 'INVALID_REQUEST',
  [-32601]: 'METHOD_NOT_FOUND',
  [-32602]: 'INVALID_PARAMS',
  [-32603]: 'INTERNAL_ERROR',
};

export interface RequestLogAuth {
  actorType: ActorType;
  userId: string;
  connectionId?: string;
}

export interface RequestLogEntry {
  severity: 'INFO' | 'ERROR';
  message: typeof REQUEST_LOG_MESSAGE;
  requestId: string;
  method: string;
  route: string;
  status: number;
  latencyMs: number;
  surface: RequestSurface;
  actorType: RequestActorType;
  actorId?: string;
  mcpMethod?: string;
  mcpTool?: string;
  mcpOutcome?: string;
  mcpDurationMs?: number;
}

export function classifyRequestSurface(
  path: string,
  actorType: RequestActorType,
  clientSurfaceHeader: string | undefined,
): RequestSurface {
  if (path === '/mcp' || path.startsWith('/mcp/')) {
    return 'mcp';
  }
  if (
    path === '/api/health' ||
    path.startsWith('/.well-known/') ||
    path.startsWith('/oauth/') ||
    path.startsWith('/api/emulator/') ||
    path.startsWith('/api/dev/')
  ) {
    return 'system';
  }
  if (actorType === 'human') {
    const header = clientSurfaceHeader?.trim();
    if (header !== undefined && isUiClientSurface(header)) {
      return header;
    }
  }
  return 'api';
}

export function resolveRequestActor(auth: RequestLogAuth | undefined): {
  actorType: RequestActorType;
  actorId?: string;
} {
  if (!auth) {
    return { actorType: 'anonymous' };
  }
  switch (auth.actorType) {
    case 'human':
      return withActorId('human', auth.userId);
    case 'agent':
      return withActorId('agent', auth.connectionId);
    case 'system':
      return { actorType: 'system' };
    default: {
      const exhaustive: never = auth.actorType;
      return exhaustive;
    }
  }
}

function withActorId(
  actorType: 'human' | 'agent',
  rawId: string | undefined,
): { actorType: 'human' | 'agent'; actorId?: string } {
  if (rawId !== undefined && SAFE_ACTOR_ID_PATTERN.test(rawId)) {
    return { actorType, actorId: rawId };
  }
  return { actorType };
}

export function resolveRequestRoute(input: {
  path: string;
  baseUrl?: string;
  routePath?: unknown;
}): string {
  if (typeof input.routePath === 'string' && input.routePath.startsWith('/')) {
    const base = input.baseUrl ?? '';
    const combined = `${base}${input.routePath}`;
    if (SAFE_ROUTE_PATTERN.test(combined)) {
      return combined;
    }
  }
  const path = input.path.split('?')[0] ?? '';
  if (SAFE_ROUTE_PATTERN.test(path)) {
    return path;
  }
  return 'unknown';
}

export function readMcpRequest(body: unknown): { method?: string; tool?: string } {
  if (Array.isArray(body)) {
    if (body.length !== 1) {
      return { method: 'batch' };
    }
    return readMcpMessage(body[0]);
  }
  return readMcpMessage(body);
}

function readMcpMessage(body: unknown): { method?: string; tool?: string } {
  if (!body || typeof body !== 'object') {
    return {};
  }
  const methodRaw = (body as { method?: unknown }).method;
  const method =
    typeof methodRaw === 'string' && MCP_METHOD_PATTERN.test(methodRaw) ? methodRaw : undefined;
  if (method !== 'tools/call') {
    return method ? { method } : {};
  }
  const params = (body as { params?: unknown }).params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return { method };
  }
  const name = (params as { name?: unknown }).name;
  if (typeof name === 'string' && MCP_TOOL_PATTERN.test(name)) {
    return { method, tool: name };
  }
  return { method };
}

export function readMcpOutcome(payload: unknown): string | undefined {
  const message = Array.isArray(payload) ? payload[0] : payload;
  if (!message || typeof message !== 'object') {
    return undefined;
  }
  const record = message as { error?: unknown; result?: unknown };
  if (record.error && typeof record.error === 'object') {
    return readTopLevelErrorCode(record.error);
  }
  if (!record.result || typeof record.result !== 'object') {
    return undefined;
  }
  const result = record.result as { isError?: unknown; content?: unknown };
  if (result.isError !== true) {
    return 'ok';
  }
  return readToolErrorCode(result.content) ?? 'TOOL_ERROR';
}

function readTopLevelErrorCode(error: object): string {
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'number' && Number.isInteger(code)) {
    return JSON_RPC_CODES[code] ?? `JSONRPC_${code}`;
  }
  if (typeof code === 'string' && ERROR_CODE_PATTERN.test(code)) {
    return code;
  }
  return 'JSONRPC_ERROR';
}

function readToolErrorCode(content: unknown): string | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }
  const first = content[0];
  if (!first || typeof first !== 'object') {
    return undefined;
  }
  if ((first as { type?: unknown }).type !== 'text') {
    return undefined;
  }
  const text = (first as { text?: unknown }).text;
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TOOL_TEXT_CHARS) {
    return undefined;
  }
  if (!text.startsWith('{')) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return undefined;
    }
    const error = (parsed as { error?: unknown }).error;
    if (!error || typeof error !== 'object') {
      return undefined;
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && ERROR_CODE_PATTERN.test(code)) {
      return code;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function outcomeFromStatus(status: number): string {
  if (status === 401) {
    return 'UNAUTHORIZED';
  }
  if (status === 403) {
    return 'FORBIDDEN';
  }
  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    return `HTTP_${status}`;
  }
  return 'UNKNOWN';
}

export function resolveMcpToolOutcome(status: number, responseText: string | null): string {
  if (responseText) {
    try {
      const outcome = readMcpOutcome(JSON.parse(responseText) as unknown);
      if (outcome) {
        return outcome;
      }
    } catch {
      // Fall through to the HTTP status when the body is not a JSON-RPC envelope.
    }
  }
  if (status >= 200 && status < 300) {
    return 'UNKNOWN';
  }
  return outcomeFromStatus(status);
}

function boundedMs(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0) {
    return undefined;
  }
  const rounded = Math.round(value);
  if (rounded > MAX_LOGGED_MS) {
    return undefined;
  }
  return rounded;
}

export function buildRequestLog(input: {
  requestId: string;
  method: string;
  path: string;
  baseUrl?: string;
  routePath?: unknown;
  status: number;
  latencyMs: number;
  clientSurfaceHeader?: string;
  auth?: RequestLogAuth;
  body?: unknown;
  mcpResponseText?: string | null;
  mcpDurationMs?: number;
}): RequestLogEntry {
  const actor = resolveRequestActor(input.auth);
  const surface = classifyRequestSurface(input.path, actor.actorType, input.clientSurfaceHeader);
  const requestId =
    input.requestId.length > 0 && input.requestId.length <= 128 ? input.requestId : 'unknown';
  const method = /^[A-Z]{1,10}$/.test(input.method) ? input.method : 'UNKNOWN';
  const status = Number.isInteger(input.status) ? input.status : 0;
  const latencyMs = boundedMs(input.latencyMs) ?? 0;

  const entry: RequestLogEntry = {
    severity: status >= 500 ? 'ERROR' : 'INFO',
    message: REQUEST_LOG_MESSAGE,
    requestId,
    method,
    route: resolveRequestRoute(input),
    status,
    latencyMs,
    surface,
    actorType: actor.actorType,
  };
  if (actor.actorId !== undefined) {
    entry.actorId = actor.actorId;
  }

  if (surface === 'mcp') {
    const mcp = readMcpRequest(input.body);
    if (mcp.method !== undefined) {
      entry.mcpMethod = mcp.method;
    }
    if (mcp.method === 'tools/call') {
      if (mcp.tool !== undefined) {
        entry.mcpTool = mcp.tool;
      }
      entry.mcpOutcome = resolveMcpToolOutcome(status, input.mcpResponseText ?? null);
      const duration = boundedMs(input.mcpDurationMs ?? Number.NaN);
      if (duration !== undefined) {
        entry.mcpDurationMs = duration;
      }
    }
  }

  return entry;
}

/**
 * Copies the response body as it is written, up to a small cap.
 * Node's `ServerResponse.end(chunk)` does not call the public `write`, so both
 * are wrapped. A chunk passed to `end` is recorded once even if `end` also
 * calls `write`. Returns null when nothing was written or the body exceeded the cap.
 */
export function captureResponseText(
  res: Response,
  maxBytes: number = MAX_CAPTURE_BYTES,
): () => string | null {
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  let capturingEnd = false;

  const push = (chunk: unknown, encoding?: BufferEncoding): void => {
    if (truncated || chunk === undefined || chunk === null) {
      return;
    }
    let buf: Buffer | null = null;
    if (typeof chunk === 'string') {
      buf = Buffer.from(chunk, encoding ?? 'utf8');
    } else if (Buffer.isBuffer(chunk)) {
      buf = chunk;
    } else if (chunk instanceof Uint8Array) {
      buf = Buffer.from(chunk);
    } else {
      truncated = true;
      chunks.length = 0;
      return;
    }
    total += buf.length;
    if (total > maxBytes) {
      truncated = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buf);
  };

  const originalWrite = res.write as (...writeArgs: unknown[]) => boolean;
  res.write = function writeWithCapture(...writeArgs: unknown[]): boolean {
    const chunk = writeArgs[0];
    const encoding = writeArgs[1];
    if (!capturingEnd) {
      push(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined);
    }
    return originalWrite.apply(res, writeArgs);
  } as Response['write'];

  const originalEnd = res.end as (...endArgs: unknown[]) => Response;
  res.end = function endWithCapture(...endArgs: unknown[]): Response {
    capturingEnd = true;
    try {
      const chunk = endArgs[0];
      const encoding = endArgs[1];
      if (typeof chunk !== 'function') {
        push(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined);
      }
      return originalEnd.apply(res, endArgs);
    } finally {
      capturingEnd = false;
    }
  } as Response['end'];

  return () => {
    if (truncated || chunks.length === 0) {
      return null;
    }
    return Buffer.concat(chunks).toString('utf8');
  };
}

export function elapsedMs(startedNs: bigint, nowNs: bigint): number {
  return Number(nowNs - startedNs) / 1_000_000;
}

export function writeRequestLog(entry: RequestLogEntry): void {
  const { severity, message, ...fields } = entry;
  write({
    severity,
    message,
    ...fields,
  });
}

export interface RequestLogMiddlewareOptions {
  log?: (entry: RequestLogEntry) => void;
  nowNs?: () => bigint;
}

export function createRequestLogMiddleware(
  options: RequestLogMiddlewareOptions = {},
): RequestHandler {
  const log = options.log ?? writeRequestLog;
  const nowNs = options.nowNs ?? (() => process.hrtime.bigint());

  return (req: Request, res: Response, next: NextFunction): void => {
    const startedNs = nowNs();
    let logged = false;

    res.on('finish', () => {
      if (logged) {
        return;
      }
      logged = true;
      try {
        const observation: McpObservation | undefined = req.mcpObservation;
        const finishedNs = nowNs();
        const requestId = typeof req.requestId === 'string' ? req.requestId : 'unknown';
        log(
          buildRequestLog({
            requestId,
            method: req.method,
            path: req.path,
            baseUrl: req.baseUrl,
            routePath: req.route?.path,
            status: res.statusCode,
            latencyMs: elapsedMs(startedNs, finishedNs),
            clientSurfaceHeader: req.header('x-client-surface'),
            auth: req.auth,
            body: req.body,
            mcpResponseText: observation ? observation.readResponseText() : null,
            mcpDurationMs: observation ? elapsedMs(observation.startedNs, finishedNs) : undefined,
          }),
        );
      } catch (error) {
        logCaughtError('Failed to write request log', error, {
          requestId: typeof req.requestId === 'string' ? req.requestId : undefined,
          method: req.method,
          route: resolveRequestRoute({
            path: typeof req.path === 'string' ? req.path : '',
            baseUrl: req.baseUrl,
            routePath: req.route?.path,
          }),
        });
      }
    });

    next();
  };
}

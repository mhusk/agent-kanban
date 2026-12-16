import { write, type LogEntry } from 'firebase-functions/logger';
import { ZodError } from 'zod';
import { AppError } from './errors.js';

/**
 * Structured Cloud Logging entry for a caught failure.
 *
 * `logger.error()` replaces a string message with a synthetic stack inside
 * firebase-functions whenever the call does not pass an Error instance, and a
 * raw Error serializes without `message` or `stack`. `write()` keeps one JSON
 * line whose `message` is the human-readable summary.
 */
const MAX_ERROR_MESSAGE = 2_000;
const MAX_ERROR_STACK = 4_000;
const MAX_AGENT_NAME = 120;

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_TOOL_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_METHOD_PATTERN = /^[A-Z]{1,10}$/;
const SAFE_ROUTE_PATTERN = /^\/[A-Za-z0-9._~:+/-]{0,199}$/;
const SAFE_ERROR_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

const EXPECTED_CLIENT_ERROR_CODES = new Set([
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'CARD_NOT_FOUND',
  'NOTE_NOT_FOUND',
  'USER_NOT_FOUND',
  'UNKNOWN_USER',
  'RESPONSE_TOO_LARGE',
  'PAYLOAD_TOO_LARGE',
  'INVALID_JSON',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'METHOD_NOT_ALLOWED',
  'CONFLICT',
  'PRECONDITION_FAILED',
]);

const CLIENT_BODY_PARSER_TYPES = new Set(['entity.too.large', 'entity.parse.failed']);

export interface ErrorLogContext {
  requestId?: string;
  tool?: string;
  route?: string;
  method?: string;
  agentName?: string;
  error?: unknown;
}

export interface ErrorLogEntry extends LogEntry {
  severity: 'ERROR' | 'WARNING';
  message: string;
  requestId?: string;
  tool?: string;
  route?: string;
  method?: string;
  agentName?: string;
  errorName?: string;
  errorMessage?: string;
  errorCode?: string | number;
  stack?: string;
}

interface DescribedError {
  errorName: string;
  errorMessage?: string;
  errorCode?: string | number;
  stack?: string;
}

export function safeLogId(value: string | undefined): string | undefined {
  if (value !== undefined && SAFE_ID_PATTERN.test(value)) {
    return value;
  }
  return undefined;
}

export function redactLogText(value: string): string {
  return value
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/authorization\s*[:=]\s*(?:bearer\s+)?\S+/gi, 'authorization=[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bak_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}\b/g, '[redacted-token]')
    .replace(/\bmco(?:at|rt|c)_[A-Za-z0-9_-]{20,}\b/g, '[redacted-token]')
    .replace(/\bsk_(?:live|test|staging)_[A-Za-z0-9_-]+\b/g, '[redacted-token]')
    .replace(/\bwhsec_[A-Za-z0-9+/=_-]{8,}\b/g, '[redacted-token]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted-jwt]');
}

export function isExpectedClientError(error: unknown): boolean {
  if (error instanceof AppError) {
    if (error.statusCode >= 400 && error.statusCode < 500) {
      return true;
    }
    return EXPECTED_CLIENT_ERROR_CODES.has(error.code);
  }
  if (error instanceof ZodError) {
    return true;
  }
  if (isBodyParserClientError(error)) {
    return true;
  }
  if (error instanceof Error) {
    const code = readErrorCode(error);
    return typeof code === 'string' && EXPECTED_CLIENT_ERROR_CODES.has(code);
  }
  return false;
}

export function buildErrorLogEntry(
  severity: 'ERROR' | 'WARNING',
  summary: string,
  context: ErrorLogContext = {},
): ErrorLogEntry {
  const described = describeError(context.error);
  const requestId = sanitizeRequestId(context.requestId);
  const tool = sanitizeTool(context.tool);
  const method = sanitizeMethod(context.method);
  const route = sanitizeRoute(context.route);
  const agentName = sanitizeAgentName(context.agentName);
  const where = describeWhere({ tool, method, route });
  const lead = `${requestId ? `[${requestId}] ` : ''}${oneLine(summary) || 'Server error'}${
    where ? ` (${where})` : ''
  }`;
  const detail = [described.errorName, described.errorMessage].filter(Boolean).join(': ');
  const message = clip(redactLogText(detail ? `${lead}: ${detail}` : lead), MAX_ERROR_MESSAGE);

  const entry: ErrorLogEntry = { severity, message };
  if (requestId !== undefined) {
    entry.requestId = requestId;
  }
  if (tool !== undefined) {
    entry.tool = tool;
  }
  if (route !== undefined) {
    entry.route = route;
  }
  if (method !== undefined) {
    entry.method = method;
  }
  if (agentName !== undefined) {
    entry.agentName = agentName;
  }
  entry.errorName = described.errorName;
  if (described.errorMessage !== undefined) {
    entry.errorMessage = described.errorMessage;
  }
  if (described.errorCode !== undefined) {
    entry.errorCode = described.errorCode;
  }
  if (described.stack !== undefined) {
    entry.stack = described.stack;
  }
  return entry;
}

export function logCaughtError(
  summary: string,
  error: unknown,
  context: Omit<ErrorLogContext, 'error'> = {},
): void {
  try {
    const severity = isExpectedClientError(error) ? 'WARNING' : 'ERROR';
    write(buildErrorLogEntry(severity, summary, { ...context, error }));
  } catch {
    // A broken log sink must not replace the HTTP or tool response.
  }
}

function describeWhere(input: {
  tool?: string;
  method?: string;
  route?: string;
}): string | undefined {
  if (input.tool !== undefined) {
    return `tool ${input.tool}`;
  }
  if (input.method !== undefined && input.route !== undefined) {
    return `${input.method} ${input.route}`;
  }
  return input.route ?? input.method;
}

function describeError(error: unknown): DescribedError {
  if (error instanceof ZodError) {
    return {
      errorName: 'ZodError',
      errorCode: 'VALIDATION_ERROR',
      errorMessage: zodIssueSummary(error),
    };
  }
  if (error instanceof Error) {
    const code = readErrorCode(error);
    const errorMessage = clip(redactLogText(oneLine(error.message)), MAX_ERROR_MESSAGE);
    return {
      errorName: clip(redactLogText(error.name || 'Error'), 80),
      ...(errorMessage.length > 0 ? { errorMessage } : {}),
      ...(code !== undefined ? { errorCode: code } : {}),
      ...(typeof error.stack === 'string'
        ? { stack: clip(redactLogText(error.stack), MAX_ERROR_STACK) }
        : {}),
    };
  }
  if (typeof error === 'string') {
    return {
      errorName: 'NonError',
      errorMessage: clip(redactLogText(oneLine(error)), MAX_ERROR_MESSAGE),
    };
  }
  const thrownType = error === null ? 'null' : typeof error;
  return { errorName: 'NonError', errorMessage: `thrown ${thrownType}` };
}

function zodIssueSummary(error: ZodError): string {
  const paths = error.issues.slice(0, 8).map((issue) => {
    const path = issue.path.map((part) => String(part)).join('.');
    return path.length > 0 ? path : '(root)';
  });
  const extra =
    error.issues.length > paths.length ? ` (+${error.issues.length - paths.length} more)` : '';
  if (paths.length === 0) {
    return 'Validation failed';
  }
  return clip(`Validation failed at ${paths.join(', ')}${extra}`, MAX_ERROR_MESSAGE);
}

function readErrorCode(error: Error): string | number | undefined {
  if (!('code' in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 999) {
    return code;
  }
  if (typeof code === 'string' && SAFE_ERROR_CODE_PATTERN.test(code)) {
    return code;
  }
  return undefined;
}

function isBodyParserClientError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const type = (error as { type?: unknown }).type;
  return typeof type === 'string' && CLIENT_BODY_PARSER_TYPES.has(type);
}

function sanitizeRequestId(value: string | undefined): string | undefined {
  if (value !== undefined && SAFE_REQUEST_ID_PATTERN.test(value)) {
    return value;
  }
  return undefined;
}

function sanitizeTool(value: string | undefined): string | undefined {
  if (value !== undefined && SAFE_TOOL_PATTERN.test(value)) {
    return value;
  }
  return undefined;
}

function sanitizeMethod(value: string | undefined): string | undefined {
  if (value !== undefined && SAFE_METHOD_PATTERN.test(value)) {
    return value;
  }
  return undefined;
}

function sanitizeRoute(value: string | undefined): string | undefined {
  if (value !== undefined && SAFE_ROUTE_PATTERN.test(value)) {
    return value;
  }
  return undefined;
}

function sanitizeAgentName(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const cleaned = stripControlChars(redactLogText(value)).trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  return clip(cleaned, MAX_AGENT_NAME);
}

function stripControlChars(value: string): string {
  let cleaned = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code > 31 && code !== 127) {
      cleaned += char;
    }
  }
  return cleaned;
}

function oneLine(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function clip(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength)}…`;
}

import { write } from 'firebase-functions/logger';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { AppError } from '../lib/errors.js';
import {
  buildErrorLogEntry,
  isExpectedClientError,
  logCaughtError,
  redactLogText,
  safeLogId,
} from '../lib/errorLog.js';

vi.mock('firebase-functions/logger', () => ({
  write: vi.fn(),
}));

function sampleApiKey(): string {
  return ['ak', 'example1', 'a'.repeat(24)].join('_');
}

describe('error log helper', () => {
  it('redacts confidential MCP OAuth bearer tokens', () => {
    const access = `mcoat_${'a'.repeat(32)}`;
    const refresh = `mcort_${'b'.repeat(32)}`;
    const code = `mcoc_${'c'.repeat(32)}`;
    const redacted = redactLogText(`tokens ${access} ${refresh} ${code}`);
    expect(redacted).not.toContain(access);
    expect(redacted).not.toContain(refresh);
    expect(redacted).not.toContain(code);
    expect(redacted).toContain('[redacted-token]');
  });

  beforeEach(() => {
    vi.mocked(write).mockReset();
  });

  it('includes the tool name and message and never includes the auth header', () => {
    const token = 's'.repeat(32);
    const header = `Authorization: Bearer ${token}`;
    const apiKey = sampleApiKey();
    const failure = new Error(`query failed ${header} key=${apiKey}`);
    failure.name = 'FirebaseError';
    (failure as Error & { code: number }).code = 9;
    failure.stack = `FirebaseError: query failed ${header}\n    at listCards (cards.ts:10:5)`;

    const entry = buildErrorLogEntry('ERROR', 'Unhandled MCP tool error', {
      tool: 'list_cards',
      method: 'POST',
      route: '/mcp',
      requestId: 'req-1',
      agentName: header,
      error: failure,
    });

    expect(entry.severity).toBe('ERROR');
    expect(entry.message).toContain('[req-1] Unhandled MCP tool error (tool list_cards)');
    expect(entry.message).toContain('FirebaseError');
    expect(entry.tool).toBe('list_cards');
    expect(entry.method).toBe('POST');
    expect(entry.route).toBe('/mcp');
    expect(entry.requestId).toBe('req-1');
    expect(entry.errorName).toBe('FirebaseError');
    expect(entry.errorCode).toBe(9);
    expect(entry.errorMessage).toContain('query failed');
    expect(entry.stack).toContain('at listCards');
    expect(entry.agentName).toBe('authorization=[redacted]');

    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(apiKey);
    expect(serialized.toLowerCase()).not.toContain('authorization:');
    expect(serialized).not.toContain('Bearer ');
    expect(entry).not.toHaveProperty('headers');
    expect(entry).not.toHaveProperty('authorization');
    expect(entry).not.toHaveProperty('body');
  });

  it('logs route and method for API failures and drops unsafe request details', () => {
    const entry = buildErrorLogEntry('ERROR', 'Unhandled API error', {
      method: 'PATCH',
      route: '/api/cards/:id',
      requestId: 'not a safe id',
      tool: 'List Cards',
      agentName: 'Chief of Staff',
      error: new Error('Card card-123 failed to save'),
    });

    expect(entry.message).toContain('Unhandled API error (PATCH /api/cards/:id)');
    expect(entry.message).toContain('card-123');
    expect(entry.route).toBe('/api/cards/:id');
    expect(entry.method).toBe('PATCH');
    expect(entry.agentName).toBe('Chief of Staff');
    expect(entry.requestId).toBeUndefined();
    expect(entry.tool).toBeUndefined();
    expect(JSON.stringify(entry)).not.toContain('not a safe id');
    expect(JSON.stringify(entry)).not.toContain('List Cards');
  });

  it('does not dump a thrown object, query string, or card body', () => {
    const cardTitle = 'Buy oat milk tonight';
    const entry = buildErrorLogEntry('ERROR', 'Unhandled API error', {
      method: 'POST',
      route: `/api/cards?access=${'t'.repeat(20)}`,
      error: { title: cardTitle, authorization: `Bearer ${'z'.repeat(24)}`, note: 'private-note' },
    });

    expect(entry.errorName).toBe('NonError');
    expect(entry.errorMessage).toBe('thrown object');
    expect(entry.route).toBeUndefined();
    expect(entry.stack).toBeUndefined();
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(cardTitle);
    expect(serialized).not.toContain('private-note');
    expect(serialized).not.toContain('z'.repeat(24));
    expect(serialized).not.toContain('access=');
  });

  it('logs Zod validation at WARNING with issue paths only', () => {
    const secret = 'oat-milk-secret-body';
    const zodError = new ZodError([
      {
        code: 'custom',
        path: ['title'],
        message: secret,
      },
    ]);

    expect(isExpectedClientError(zodError)).toBe(true);
    logCaughtError('Invalid event document evt-1', zodError, { requestId: 'req-z' });

    expect(write).toHaveBeenCalledTimes(1);
    const entry = vi.mocked(write).mock.calls[0]?.[0] as { message: string; stack?: string };
    expect(entry).toMatchObject({
      severity: 'WARNING',
      errorName: 'ZodError',
      errorCode: 'VALIDATION_ERROR',
      requestId: 'req-z',
    });
    expect(entry.message).toContain('Invalid event document evt-1');
    expect(entry.message).toContain('title');
    expect(JSON.stringify(entry)).not.toContain(secret);
    expect(entry.stack).toBeUndefined();
  });

  it('uses WARNING for expected client errors and ERROR for server failures', () => {
    expect(isExpectedClientError(new AppError(404, 'NOT_FOUND', 'Card not found'))).toBe(true);
    expect(
      isExpectedClientError(
        new AppError(
          413,
          'RESPONSE_TOO_LARGE',
          'Single item exceeds maximum safe tool response size',
        ),
      ),
    ).toBe(true);
    expect(
      isExpectedClientError(new AppError(400, 'VALIDATION_ERROR', 'Invalid request body')),
    ).toBe(true);
    expect(
      isExpectedClientError(
        new AppError(500, 'INTERNAL_ERROR', 'Unable to build the analytics window'),
      ),
    ).toBe(false);

    const responseTooLarge = Object.assign(new Error('response too large'), {
      code: 'RESPONSE_TOO_LARGE',
    });
    logCaughtError('Tool response too large', responseTooLarge, { tool: 'get_card' });
    expect(vi.mocked(write).mock.calls[0]?.[0]).toMatchObject({
      severity: 'WARNING',
      tool: 'get_card',
      errorCode: 'RESPONSE_TOO_LARGE',
    });

    vi.mocked(write).mockClear();
    logCaughtError('Unhandled API error', new Error('disk failed'), {
      method: 'GET',
      route: '/api/cards/:id',
    });
    expect(vi.mocked(write).mock.calls[0]?.[0]).toMatchObject({
      severity: 'ERROR',
      errorName: 'Error',
      errorMessage: 'disk failed',
      route: '/api/cards/:id',
      method: 'GET',
    });
  });

  it('does not throw when the log sink fails', () => {
    vi.mocked(write).mockImplementationOnce(() => {
      throw new Error('sink down');
    });
    expect(() => logCaughtError('Unhandled API error', new Error('disk failed'))).not.toThrow();
  });

  it('accepts safe ids and rejects blank or secret-shaped ids', () => {
    expect(safeLogId('evt-1')).toBe('evt-1');
    expect(safeLogId('user-alex')).toBe('user-alex');
    expect(safeLogId('not an id')).toBeUndefined();
    expect(safeLogId(`Bearer ${'a'.repeat(16)}`)).toBeUndefined();
  });
});

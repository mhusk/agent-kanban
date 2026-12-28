import type { NextFunction, Request, Response } from 'express';
import { write } from 'firebase-functions/logger';
import { describe, expect, it, vi } from 'vitest';
import { z, ZodError } from 'zod';
import {
  AppError,
  errorHandler,
  parseWithSchema,
  requestIdMiddleware,
  validateRequest,
} from '../app.js';
import { assertEmulatorAuthAllowed, readConfig } from '../config.js';

vi.mock('firebase-functions/logger', () => ({
  write: vi.fn(),
}));

function createMockResponse() {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let jsonBody: unknown = undefined;

  const res = {
    headersSent: false,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      jsonBody = payload;
      this.headersSent = true;
      return this;
    },
  };

  return {
    res: res as unknown as Response,
    getStatus: () => statusCode,
    getJson: () => jsonBody,
    getHeader: (name: string) => headers.get(name.toLowerCase()),
  };
}

function loggingRequest(agentName = 'Chief of Staff'): Request {
  return {
    requestId: 'test-req-1',
    method: 'PATCH',
    path: '/api/cards/card-1',
    baseUrl: '/api',
    route: { path: '/cards/:id' },
    header(name: string) {
      if (name.toLowerCase() === 'x-agent-name') {
        return agentName;
      }
      if (name.toLowerCase() === 'authorization') {
        return `Bearer ${'h'.repeat(24)}`;
      }
      return undefined;
    },
  } as unknown as Request;
}

describe('API config & emulator auth guard', () => {
  it('uses safe defaults when environment variables are unset', () => {
    const config = readConfig({});
    expect(config).toEqual({
      authMode: 'workos',
      householdTimezone: 'UTC',
      autoArchiveDays: 30,
      workosClientId: null,
      workosJwksUrl: null,
      workosIssuer: null,
      workosAuthkitDomain: null,
      workosApiKey: null,
      webhookEncryptionKey: null,
      backupBucket: null,
      vapidPublicKey: null,
      vapidPrivateKey: null,
      vapidSubject: null,
      publicAppOrigin: null,
      authCacheTtlMs: 60_000,
      isEmulator: false,
      isTest: false,
    });
  });

  it('parses valid overrides', () => {
    const config = readConfig({
      AUTH_MODE: 'emulator',
      FUNCTIONS_EMULATOR: 'true',
      HOUSEHOLD_TIMEZONE: 'America/New_York',
      AUTO_ARCHIVE_DAYS: '45',
      WORKOS_CLIENT_ID: 'client_example_placeholder',
      WORKOS_JWKS_URL: 'https://api.workos.com/sso/jwks/client_example_placeholder',
      WORKOS_ISSUER: 'https://api.workos.com/user_management/client_example_placeholder',
      WORKOS_AUTHKIT_DOMAIN: 'https://example-staging.authkit.app/',
      WORKOS_API_KEY: 'workos_api_key_placeholder',
      BACKUP_BUCKET: 'gs://example-agent-kanban-backups',
    });
    expect(config.authMode).toBe('emulator');
    expect(config.householdTimezone).toBe('America/New_York');
    expect(config.autoArchiveDays).toBe(45);
    expect(config.workosAuthkitDomain).toBe('https://example-staging.authkit.app');
    expect(config.workosApiKey).toBe('workos_api_key_placeholder');
    expect(config.isEmulator).toBe(true);
    expect(config.backupBucket).toBe('gs://example-agent-kanban-backups');
  });

  it('rejects invalid WORKOS_AUTHKIT_DOMAIN values', () => {
    expect(() => readConfig({ WORKOS_AUTHKIT_DOMAIN: 'http://example.authkit.app' })).toThrow(
      /WORKOS_AUTHKIT_DOMAIN/,
    );
    expect(() =>
      readConfig({ WORKOS_AUTHKIT_DOMAIN: 'https://example.authkit.app/extra' }),
    ).toThrow(/WORKOS_AUTHKIT_DOMAIN/);
    expect(() =>
      readConfig({ WORKOS_AUTHKIT_DOMAIN: 'https://example.authkit.app?foo=bar' }),
    ).toThrow(/WORKOS_AUTHKIT_DOMAIN/);
    expect(() => readConfig({ WORKOS_AUTHKIT_DOMAIN: 'https://user:pass@example.test' })).toThrow(
      /WORKOS_AUTHKIT_DOMAIN/,
    );
  });

  it('throws when AUTH_MODE=emulator outside emulator and test environments', () => {
    expect(() =>
      readConfig({
        AUTH_MODE: 'emulator',
        NODE_ENV: 'production',
      }),
    ).toThrow(/AUTH_MODE=emulator is strictly prohibited/);

    expect(() =>
      assertEmulatorAuthAllowed({
        authMode: 'emulator',
        isEmulator: false,
        isTest: false,
      }),
    ).toThrow(/AUTH_MODE=emulator is strictly prohibited/);
  });

  it('allows AUTH_MODE=emulator when NODE_ENV=test', () => {
    const config = readConfig({
      AUTH_MODE: 'emulator',
      NODE_ENV: 'test',
    });
    expect(config.authMode).toBe('emulator');
    expect(config.isTest).toBe(true);
  });

  it('rejects invalid HOUSEHOLD_TIMEZONE, AUTH_MODE, and AUTO_ARCHIVE_DAYS', () => {
    expect(() => readConfig({ HOUSEHOLD_TIMEZONE: 'Not/A_Real_Zone' })).toThrow(
      /Invalid HOUSEHOLD_TIMEZONE/,
    );
    expect(() => readConfig({ AUTH_MODE: 'magic' })).toThrow(/Invalid AUTH_MODE/);
    expect(() => readConfig({ AUTO_ARCHIVE_DAYS: '0' })).toThrow(/Invalid AUTO_ARCHIVE_DAYS/);
    expect(() => readConfig({ AUTO_ARCHIVE_DAYS: 'abc' })).toThrow(/Invalid AUTO_ARCHIVE_DAYS/);
  });
});

describe('Express middleware, Zod validation helper & structured error handler', () => {
  it('preserves valid X-Request-Id and generates UUID when missing or unsafe', () => {
    const mock1 = createMockResponse();
    const req1 = {
      header: () => 'req_abc-123.test',
    } as unknown as Request;
    const next1 = vi.fn() as unknown as NextFunction;
    requestIdMiddleware(req1, mock1.res, next1);
    expect(req1.requestId).toBe('req_abc-123.test');
    expect(mock1.getHeader('x-request-id')).toBe('req_abc-123.test');
    expect(next1).toHaveBeenCalledOnce();

    const mock2 = createMockResponse();
    const req2 = {
      header: () => 'bad header with spaces!',
    } as unknown as Request;
    const next2 = vi.fn() as unknown as NextFunction;
    requestIdMiddleware(req2, mock2.res, next2);
    expect(req2.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(mock2.getHeader('x-request-id')).toBe(req2.requestId);
  });

  it('validates payloads via parseWithSchema and validateRequest', () => {
    const schema = z.object({ title: z.string().trim().min(1) });
    expect(parseWithSchema(schema, { title: '  Fix sink  ' })).toEqual({ title: 'Fix sink' });
    expect(() => parseWithSchema(schema, { title: '' })).toThrow(AppError);

    const middleware = validateRequest({ body: schema });

    const okReq = { body: { title: '  Renew books  ' } } as unknown as Request;
    const okNext = vi.fn();
    middleware(okReq, createMockResponse().res, okNext as unknown as NextFunction);
    expect(okReq.body).toEqual({ title: 'Renew books' });
    expect(okNext).toHaveBeenCalledWith();

    const badReq = { body: { title: '' } } as unknown as Request;
    const badNext = vi.fn();
    middleware(badReq, createMockResponse().res, badNext as unknown as NextFunction);
    const err = badNext.mock.calls[0]?.[0];
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(400);
    expect((err as AppError).code).toBe('VALIDATION_ERROR');
  });

  it('formats AppError, ZodError, body-parser errors, and unexpected errors consistently', () => {
    vi.mocked(write).mockClear();
    const req = loggingRequest();
    const next = vi.fn() as unknown as NextFunction;

    const m1 = createMockResponse();
    errorHandler(new AppError(404, 'NOT_FOUND', 'Card not found', { id: 'c1' }), req, m1.res, next);
    expect(m1.getStatus()).toBe(404);
    expect(m1.getJson()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Card not found',
        details: { id: 'c1' },
      },
    });

    const m2 = createMockResponse();
    const zodResult = z.object({ count: z.number() }).safeParse({ count: 'nope' });
    expect(zodResult.success).toBe(false);
    errorHandler((zodResult as { success: false; error: ZodError }).error, req, m2.res, next);
    expect(m2.getStatus()).toBe(400);
    expect((m2.getJson() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

    const m3 = createMockResponse();
    const tooLarge = Object.assign(new Error('request entity too large'), {
      type: 'entity.too.large',
    });
    errorHandler(tooLarge, req, m3.res, next);
    expect(m3.getStatus()).toBe(413);
    expect((m3.getJson() as { error: { code: string } }).error.code).toBe('PAYLOAD_TOO_LARGE');

    const m4 = createMockResponse();
    const parseFailed = Object.assign(new Error('Unexpected token'), {
      type: 'entity.parse.failed',
    });
    errorHandler(parseFailed, req, m4.res, next);
    expect(m4.getStatus()).toBe(400);
    expect((m4.getJson() as { error: { code: string } }).error.code).toBe('INVALID_JSON');
    expect(write).not.toHaveBeenCalled();

    const m5 = createMockResponse();
    errorHandler(new Error('Sensitive internal failure'), req, m5.res, next);
    expect(m5.getStatus()).toBe(500);
    expect(m5.getJson()).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(vi.mocked(write).mock.calls[0]?.[0]).toMatchObject({
      severity: 'ERROR',
      method: 'PATCH',
      route: '/api/cards/:id',
      agentName: 'Chief of Staff',
      errorMessage: 'Sensitive internal failure',
    });
  });

  it('logs a structured redacted error in production and in the emulator', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevEmulator = process.env.FUNCTIONS_EMULATOR;
    vi.mocked(write).mockClear();
    const req = loggingRequest();
    const next = vi.fn() as unknown as NextFunction;

    const tail = 'TAIL_MARKER';
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signaturevalue';
    const authToken = 'h'.repeat(24);
    const failure = new Error(
      `Bearer header.payload.sig alex@example.test ${jwt} ${'a'.repeat(2_000)}${tail}`,
    );
    failure.stack = `Error: Bearer ${authToken} alex@example.test\n    at handler (cards.ts:10:5)`;

    try {
      process.env.NODE_ENV = 'production';
      delete process.env.FUNCTIONS_EMULATOR;

      const mock = createMockResponse();
      errorHandler(failure, req, mock.res, next);
      expect(mock.getStatus()).toBe(500);
      expect(write).toHaveBeenCalledTimes(1);
      const entry = vi.mocked(write).mock.calls[0]?.[0] as {
        message: string;
        stack?: string;
        errorMessage?: string;
      };
      expect(entry).toMatchObject({
        severity: 'ERROR',
        requestId: 'test-req-1',
        method: 'PATCH',
        route: '/api/cards/:id',
        agentName: 'Chief of Staff',
        errorName: 'Error',
      });
      expect(entry.message).toContain('[test-req-1] Unhandled API error (PATCH /api/cards/:id)');
      expect(entry.message).toContain('[redacted-email]');
      expect(entry.message).toContain('Bearer [redacted]');
      expect(entry.message).toContain('[redacted-jwt]');
      expect(entry.stack).toContain('at handler');
      const serialized = JSON.stringify(entry);
      expect(serialized).not.toContain('alex@example.test');
      expect(serialized).not.toContain(jwt);
      expect(serialized).not.toContain(authToken);
      expect(serialized).not.toContain(tail);
      expect(serialized).not.toContain('Authorization');
      expect(entry.errorMessage?.endsWith('…')).toBe(true);

      vi.mocked(write).mockClear();
      const objectFailure = { body: 'request-payload-secret', title: 'Buy oat milk tonight' };
      errorHandler(objectFailure, req, createMockResponse().res, next);
      const objectEntry = vi.mocked(write).mock.calls[0]?.[0];
      expect(objectEntry).toMatchObject({
        severity: 'ERROR',
        errorName: 'NonError',
        errorMessage: 'thrown object',
      });
      expect(JSON.stringify(objectEntry)).not.toContain('request-payload-secret');
      expect(JSON.stringify(objectEntry)).not.toContain('Buy oat milk tonight');

      vi.mocked(write).mockClear();
      process.env.FUNCTIONS_EMULATOR = 'true';
      errorHandler(failure, req, createMockResponse().res, next);
      const emulatorEntry = vi.mocked(write).mock.calls[0]?.[0];
      expect(emulatorEntry).toMatchObject({ severity: 'ERROR', errorName: 'Error' });
      expect(JSON.stringify(emulatorEntry)).not.toContain(authToken);
      expect(JSON.stringify(emulatorEntry)).not.toContain('alex@example.test');
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
      if (prevEmulator === undefined) {
        delete process.env.FUNCTIONS_EMULATOR;
      } else {
        process.env.FUNCTIONS_EMULATOR = prevEmulator;
      }
    }
  });
});

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CLIENT_SURFACE_HEADER } from '@agent-kanban/shared';
import express, { Router, type Request, type Response } from 'express';
import { write } from 'firebase-functions/logger';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, errorHandler } from '../app.js';
import {
  buildRequestLog,
  captureResponseText,
  classifyRequestSurface,
  createRequestLogMiddleware,
  readMcpOutcome,
  readMcpRequest,
  resolveRequestActor,
  resolveRequestRoute,
  type RequestLogEntry,
} from '../lib/requestLog.js';
import type { AuthContext } from '../types/express.js';

vi.mock('firebase-functions/logger', () => ({
  write: vi.fn(),
}));

const HUMAN_EMAIL = 'person@example.test';
const PRIVATE_TITLE = 'Buy oat milk tonight';

function humanAuth(): AuthContext {
  return {
    userId: 'user-alex',
    ownerUserId: 'user-alex',
    role: 'member',
    actorType: 'human',
    displayName: 'Alex Rivera',
    handle: 'alex',
    email: HUMAN_EMAIL,
    workosUserId: 'workos-user-alex',
  };
}

function agentAuth(): AuthContext {
  return {
    ...humanAuth(),
    userId: 'user-owner',
    ownerUserId: 'user-owner',
    actorType: 'agent',
    connectionId: 'conn-11111111-1111-4111-8111-111111111111',
    platform: 'MCP Bot',
    agentName: 'Chief of Staff',
  };
}

function toolCallBody(name: string): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name,
      arguments: {
        title: PRIVATE_TITLE,
        note: HUMAN_EMAIL,
      },
    },
  };
}

function toolResult(text: string, isError = false): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: {
      ...(isError ? { isError: true } : {}),
      content: [{ type: 'text', text }],
    },
  });
}

describe('request log classification', () => {
  it('classifies surfaces from the path, then a human UI header', () => {
    expect(classifyRequestSurface('/mcp', 'human', 'web_ui')).toBe('mcp');
    expect(classifyRequestSurface('/api/health', 'human', 'mobile_ui')).toBe('system');
    expect(
      classifyRequestSurface('/.well-known/oauth-protected-resource', 'anonymous', undefined),
    ).toBe('system');
    expect(classifyRequestSurface('/oauth/token', 'anonymous', undefined)).toBe('system');
    expect(classifyRequestSurface('/api/dev/token', 'anonymous', 'web_ui')).toBe('system');
    expect(classifyRequestSurface('/api/emulator/storage', 'anonymous', undefined)).toBe('system');
    expect(classifyRequestSurface('/api/cards', 'human', 'web_ui')).toBe('web_ui');
    expect(classifyRequestSurface('/api/cards', 'human', ' mobile_ui ')).toBe('mobile_ui');
    expect(classifyRequestSurface('/api/cards', 'human', 'mcp')).toBe('api');
    expect(classifyRequestSurface('/api/cards', 'agent', 'web_ui')).toBe('api');
    expect(classifyRequestSurface('/api/cards', 'anonymous', 'web_ui')).toBe('api');
    expect(classifyRequestSurface('/api/cards', 'human', undefined)).toBe('api');
  });

  it('uses the credential actor and drops ids that are not safe tokens', () => {
    expect(resolveRequestActor(undefined)).toEqual({ actorType: 'anonymous' });
    expect(resolveRequestActor({ actorType: 'human', userId: 'user-alex' })).toEqual({
      actorType: 'human',
      actorId: 'user-alex',
    });
    expect(
      resolveRequestActor({
        actorType: 'agent',
        userId: 'user-owner',
        connectionId: 'conn-abc',
      }),
    ).toEqual({ actorType: 'agent', actorId: 'conn-abc' });
    expect(resolveRequestActor({ actorType: 'human', userId: 'person@example.test' })).toEqual({
      actorType: 'human',
    });
    expect(resolveRequestActor({ actorType: 'system', userId: 'system' })).toEqual({
      actorType: 'system',
    });
  });

  it('prefers the Express route template and rejects query strings and emails', () => {
    expect(
      resolveRequestRoute({ path: '/api/cards/card-1', baseUrl: '/api', routePath: '/cards/:id' }),
    ).toBe('/api/cards/:id');
    expect(resolveRequestRoute({ path: '/api/nope', routePath: undefined })).toBe('/api/nope');
    expect(resolveRequestRoute({ path: '/api/users/person@example.test' })).toBe('unknown');
  });

  it('reads MCP tool calls without keeping arguments', () => {
    expect(readMcpRequest(toolCallBody('create_card'))).toEqual({
      method: 'tools/call',
      tool: 'create_card',
    });
    expect(readMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toEqual({
      method: 'tools/list',
    });
    expect(readMcpRequest([{ method: 'initialize' }, { method: 'tools/list' }])).toEqual({
      method: 'batch',
    });
    expect(readMcpRequest({ method: 'tools/call', params: { name: 'Create Card' } })).toEqual({
      method: 'tools/call',
    });
  });

  it('maps tool results and JSON-RPC errors to stable outcome codes', () => {
    expect(readMcpOutcome(JSON.parse(toolResult('{"id":"card-1"}')))).toBe('ok');
    expect(
      readMcpOutcome(
        JSON.parse(
          toolResult(
            JSON.stringify({
              error: { code: 'NOT_FOUND', message: `Missing ${PRIVATE_TITLE}` },
            }),
            true,
          ),
        ),
      ),
    ).toBe('NOT_FOUND');
    expect(readMcpOutcome(JSON.parse(toolResult('Input validation error: bad title', true)))).toBe(
      'TOOL_ERROR',
    );
    expect(readMcpOutcome({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad' } })).toBe(
      'INVALID_PARAMS',
    );
    expect(readMcpOutcome({ error: { code: 'UNAUTHORIZED', message: HUMAN_EMAIL } })).toBe(
      'UNAUTHORIZED',
    );
  });

  it('keeps non-tool MCP methods free of tool outcome fields', () => {
    const entry = buildRequestLog({
      requestId: 'req-1',
      method: 'POST',
      path: '/mcp',
      routePath: '/mcp',
      status: 200,
      latencyMs: 3,
      auth: humanAuth(),
      body: { method: 'tools/list' },
    });
    expect(entry.mcpMethod).toBe('tools/list');
    expect(entry.mcpTool).toBeUndefined();
    expect(entry.mcpOutcome).toBeUndefined();
    expect(entry.mcpDurationMs).toBeUndefined();
    expect(entry.surface).toBe('mcp');
    expect(entry.actorType).toBe('human');
  });

  it('omits private fields from the log entry', () => {
    const entry = buildRequestLog({
      requestId: 'req-1',
      method: 'POST',
      path: '/mcp',
      routePath: '/mcp',
      status: 200,
      latencyMs: 12.4,
      auth: agentAuth(),
      body: toolCallBody('create_card'),
      mcpResponseText: toolResult(
        JSON.stringify({ error: { code: 'NOT_FOUND', message: PRIVATE_TITLE } }),
        true,
      ),
      mcpDurationMs: 9.2,
    });
    expect(entry).toMatchObject({
      message: 'request',
      severity: 'INFO',
      surface: 'mcp',
      actorType: 'agent',
      actorId: 'conn-11111111-1111-4111-8111-111111111111',
      route: '/mcp',
      status: 200,
      latencyMs: 12,
      mcpMethod: 'tools/call',
      mcpTool: 'create_card',
      mcpOutcome: 'NOT_FOUND',
      mcpDurationMs: 9,
    });
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(HUMAN_EMAIL);
    expect(serialized).not.toContain(PRIVATE_TITLE);
    expect(serialized).not.toContain('Alex Rivera');
    expect(serialized).not.toContain('Chief of Staff');
    expect(serialized).not.toContain('workos-user-alex');
    expect(serialized).not.toContain('user-owner');
  });
});

describe('request log middleware', () => {
  const logs: RequestLogEntry[] = [];
  let baseUrl = '';
  let server: http.Server;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.requestId = 'req-test';
      next();
    });
    app.use(createRequestLogMiddleware({ log: (entry) => logs.push(entry) }));

    app.get('/api/health', (_req, res) => {
      res.status(200).json({ ok: true });
    });

    const api = Router();
    api.get('/cards/search', (req, res) => {
      req.auth = humanAuth();
      res.status(200).json({ cards: [] });
    });
    api.get('/cards/:id', (req, res) => {
      req.auth = req.header('x-test-actor') === 'agent' ? agentAuth() : humanAuth();
      res.status(200).json({ id: req.params.id });
    });
    api.get('/boom', (req, _res, next) => {
      req.auth = humanAuth();
      next(new Error('boom'));
    });
    app.use('/api', api);

    app.post('/mcp', (req, res) => {
      if (req.header('authorization') === undefined) {
        res.status(401).json({
          error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
        });
        return;
      }
      req.auth = req.header('x-test-actor') === 'human' ? humanAuth() : agentAuth();
      const mcpRequest = readMcpRequest(req.body);
      if (mcpRequest.method === 'tools/call') {
        const readResponseText = captureResponseText(res);
        req.mcpObservation = {
          startedNs: process.hrtime.bigint(),
          readResponseText,
        };
      }
      const mode = req.header('x-test-result');
      if (mode === 'bytes') {
        const payload = toolResult('{"id":"card-1"}');
        res.status(200);
        res.setHeader('content-type', 'application/json');
        res.end(new Uint8Array(Buffer.from(payload)));
        return;
      }
      if (mode === 'not-found') {
        res
          .status(200)
          .json(
            JSON.parse(
              toolResult(
                JSON.stringify({ error: { code: 'NOT_FOUND', message: PRIVATE_TITLE } }),
                true,
              ),
            ),
          );
        return;
      }
      res.status(200).json(JSON.parse(toolResult('{"ok":true}')));
    });

    app.use((req: Request, res: Response) => {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: `Missing ${req.path}` } });
    });
    app.use(errorHandler);

    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  beforeEach(() => {
    logs.length = 0;
  });

  async function call(path: string, init?: RequestInit): Promise<{ status: number; body: string }> {
    const response = await fetch(`${baseUrl}${path}`, init);
    const body = await response.text();
    await new Promise((resolve) => setImmediate(resolve));
    return { status: response.status, body };
  }

  it('logs one line for a human desktop card read', async () => {
    const response = await call('/api/cards/card-1?q=secret', {
      headers: { [CLIENT_SURFACE_HEADER]: 'web_ui' },
    });
    expect(response.status).toBe(200);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      message: 'request',
      requestId: 'req-test',
      method: 'GET',
      route: '/api/cards/:id',
      status: 200,
      surface: 'web_ui',
      actorType: 'human',
      actorId: 'user-alex',
      severity: 'INFO',
    });
    expect(logs[0]?.latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(logs[0])).not.toContain('secret');
    expect(JSON.stringify(logs[0])).not.toContain(HUMAN_EMAIL);
  });

  it('keeps an API key caller on the api surface even with a UI header', async () => {
    await call('/api/cards/card-9', {
      headers: {
        [CLIENT_SURFACE_HEADER]: 'mobile_ui',
        'x-test-actor': 'agent',
      },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      surface: 'api',
      actorType: 'agent',
      actorId: 'conn-11111111-1111-4111-8111-111111111111',
      route: '/api/cards/:id',
    });
    expect(JSON.stringify(logs[0])).not.toContain('user-owner');
  });

  it('logs mobile UI, system health, and unknown routes', async () => {
    await call('/api/cards/search?q=private', {
      headers: { [CLIENT_SURFACE_HEADER]: 'mobile_ui' },
    });
    expect(logs[0]).toMatchObject({
      surface: 'mobile_ui',
      route: '/api/cards/search',
      actorType: 'human',
    });
    expect(JSON.stringify(logs[0])).not.toContain('private');

    logs.length = 0;
    await call('/api/health', { headers: { [CLIENT_SURFACE_HEADER]: 'web_ui' } });
    expect(logs[0]).toMatchObject({
      surface: 'system',
      route: '/api/health',
      actorType: 'anonymous',
      status: 200,
    });

    logs.length = 0;
    const missing = await call('/api/users/person@example.test');
    expect(missing.status).toBe(404);
    expect(logs[0]).toMatchObject({ route: 'unknown', status: 404, surface: 'api' });
    expect(JSON.stringify(logs[0])).not.toContain(HUMAN_EMAIL);
  });

  it('logs MCP tool name, outcome, and duration without arguments', async () => {
    const ok = await call('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'x-test-actor': 'human',
      },
      body: JSON.stringify(toolCallBody('list_cards')),
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ result: { content: [{ type: 'text' }] } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      surface: 'mcp',
      actorType: 'human',
      actorId: 'user-alex',
      mcpMethod: 'tools/call',
      mcpTool: 'list_cards',
      mcpOutcome: 'ok',
      status: 200,
    });
    expect(logs[0]?.mcpDurationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(logs[0])).not.toContain(PRIVATE_TITLE);
    expect(JSON.stringify(logs[0])).not.toContain(HUMAN_EMAIL);

    logs.length = 0;
    const missing = await call('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'x-test-result': 'not-found',
      },
      body: JSON.stringify(toolCallBody('get_card')),
    });
    expect(missing.status).toBe(200);
    expect(logs[0]).toMatchObject({
      actorType: 'agent',
      actorId: 'conn-11111111-1111-4111-8111-111111111111',
      mcpTool: 'get_card',
      mcpOutcome: 'NOT_FOUND',
    });
    expect(JSON.stringify(logs[0])).not.toContain(PRIVATE_TITLE);

    logs.length = 0;
    const bytes = await call('/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
        'x-test-result': 'bytes',
      },
      body: JSON.stringify(toolCallBody('get_workspace_snapshot')),
    });
    expect(bytes.body).toBe(toolResult('{"id":"card-1"}'));
    expect(logs[0]).toMatchObject({
      mcpTool: 'get_workspace_snapshot',
      mcpOutcome: 'ok',
    });
  });

  it('logs an unauthenticated tools/call without a duration', async () => {
    const response = await call('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(toolCallBody('create_card')),
    });
    expect(response.status).toBe(401);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      surface: 'mcp',
      actorType: 'anonymous',
      status: 401,
      mcpMethod: 'tools/call',
      mcpTool: 'create_card',
      mcpOutcome: 'UNAUTHORIZED',
    });
    expect(logs[0]?.mcpDurationMs).toBeUndefined();
    expect(logs[0]?.actorId).toBeUndefined();
  });

  it('uses ERROR severity for 500 responses and still returns the response when logging throws', async () => {
    const boomSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await call('/api/boom', { headers: { [CLIENT_SURFACE_HEADER]: 'web_ui' } });
    boomSpy.mockRestore();
    expect(logs[0]).toMatchObject({
      status: 500,
      severity: 'ERROR',
      surface: 'web_ui',
      actorType: 'human',
    });

    const failing = express();
    failing.use((_req, _res, next) => {
      next();
    });
    failing.use(
      createRequestLogMiddleware({
        log: () => {
          throw new Error('log sink failed');
        },
      }),
    );
    failing.get('/api/health', (req, res) => {
      req.requestId = 'req-fail';
      res.status(200).json({ ok: true });
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(write).mockClear();
    const failingServer = http.createServer(failing);
    await new Promise<void>((resolve) => {
      failingServer.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = failingServer.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/api/health`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      await new Promise((resolve) => setImmediate(resolve));
      expect(vi.mocked(write).mock.calls[0]?.[0]).toMatchObject({
        severity: 'ERROR',
        requestId: 'req-fail',
        method: 'GET',
        route: '/api/health',
        errorName: 'Error',
        errorMessage: 'log sink failed',
      });
    } finally {
      errorSpy.mockRestore();
      await new Promise<void>((resolve, reject) => {
        failingServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('logs a health check from the real app as system traffic', async () => {
    const writeMock = vi.mocked(write);
    writeMock.mockClear();
    const app = createApp();
    const appServer = http.createServer(app);
    await new Promise<void>((resolve) => {
      appServer.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = appServer.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/api/health`);
      expect(response.status).toBe(200);
      await response.text();
      await new Promise((resolve) => setImmediate(resolve));
      expect(writeMock).toHaveBeenCalledTimes(1);
      expect(writeMock.mock.calls[0]?.[0]).toMatchObject({
        message: 'request',
        method: 'GET',
        route: '/api/health',
        surface: 'system',
        actorType: 'anonymous',
        status: 200,
        severity: 'INFO',
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        appServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('writes one Cloud Logging JSON object through the functions logger', async () => {
    const writeMock = vi.mocked(write);
    writeMock.mockClear();
    const app = express();
    app.use((req, _res, next) => {
      req.requestId = 'req-logger';
      next();
    });
    app.use(createRequestLogMiddleware());
    app.get('/api/health', (_req, res) => {
      res.status(200).json({ ok: true });
    });
    const loggerServer = http.createServer(app);
    await new Promise<void>((resolve) => {
      loggerServer.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = loggerServer.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}/api/health`);
      await response.text();
      await new Promise((resolve) => setImmediate(resolve));
      expect(writeMock).toHaveBeenCalledTimes(1);
      expect(writeMock.mock.calls[0]?.[0]).toMatchObject({
        severity: 'INFO',
        message: 'request',
        requestId: 'req-logger',
        route: '/api/health',
        surface: 'system',
        actorType: 'anonymous',
        status: 200,
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        loggerServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

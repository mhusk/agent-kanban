import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { SignJWT } from 'jose';
import type { User } from '@agent-kanban/shared';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { parsePublicAppOrigin, readConfig, type AppConfig } from '../config.js';
import { signEmulatorMcpOauthToken } from '../lib/emulatorAuth.js';
import { AppError } from '../lib/errors.js';
import { resolvePublicOrigin } from '../lib/origin.js';
import { createMcpAuthMiddleware } from '../middleware/auth.js';

const AUTHKIT_DOMAIN = 'https://example-connect.authkit.app';

function makeMockRequest(options: {
  protocol?: string;
  headers?: Record<string, string | undefined>;
}): Request {
  const normalizedHeaders = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    normalizedHeaders.set(key.toLowerCase(), value);
  }
  return {
    protocol: options.protocol,
    header(name: string) {
      return normalizedHeaders.get(name.toLowerCase());
    },
  } as unknown as Request;
}

function workosConfig(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  return readConfig({
    AUTH_MODE: 'workos',
    NODE_ENV: 'test',
    WORKOS_CLIENT_ID: 'client_example_placeholder',
    WORKOS_JWKS_URL: 'https://api.workos.com/sso/jwks/client_default_placeholder',
    WORKOS_ISSUER: 'https://api.workos.com/user_management/client_default_placeholder',
    WORKOS_AUTHKIT_DOMAIN: AUTHKIT_DOMAIN,
    ...overrides,
  });
}

describe('parsePublicAppOrigin', () => {
  it('accepts valid http and https origins and strips trailing slash', () => {
    expect(parsePublicAppOrigin(undefined)).toBeNull();
    expect(parsePublicAppOrigin('   ')).toBeNull();
    expect(parsePublicAppOrigin('https://trusted.example')).toBe('https://trusted.example');
    expect(parsePublicAppOrigin('https://trusted.example/')).toBe('https://trusted.example');
    expect(parsePublicAppOrigin('http://127.0.0.1:5001')).toBe('http://127.0.0.1:5001');
    expect(parsePublicAppOrigin('http://localhost:5173/')).toBe('http://localhost:5173');
  });

  it('rejects non-http(s) schemes, credentials, paths, queries, fragments, and malformed values', () => {
    const invalidOrigins = [
      'ftp://trusted.example',
      'javascript:alert(1)',
      'https://user:pass@example.test',
      'https://user@example.test',
      'https://trusted.example/app',
      'https://trusted.example//',
      'https://trusted.example?foo=bar',
      'https://trusted.example?',
      'https://trusted.example#frag',
      'https://trusted.example#',
      'https://trusted.example" error="injected',
      'not-a-url',
    ];

    for (const candidate of invalidOrigins) {
      expect(() => parsePublicAppOrigin(candidate), `Expected "${candidate}" to throw`).toThrow(
        /Invalid PUBLIC_APP_ORIGIN/,
      );
      expect(
        () => readConfig({ NODE_ENV: 'test', PUBLIC_APP_ORIGIN: candidate }),
        `Expected readConfig with PUBLIC_APP_ORIGIN="${candidate}" to throw`,
      ).toThrow(/Invalid PUBLIC_APP_ORIGIN/);
    }
  });
});

describe('resolvePublicOrigin', () => {
  it('returns configured publicAppOrigin and ignores Host and X-Forwarded-* headers', () => {
    const req = makeMockRequest({
      protocol: 'http',
      headers: {
        host: '127.0.0.1:5001',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'marker.example" error="injected_marker',
      },
    });

    expect(resolvePublicOrigin(req, { publicAppOrigin: 'https://trusted.example' })).toBe(
      'https://trusted.example',
    );
    expect(resolvePublicOrigin(req, { publicAppOrigin: 'https://trusted.example/' })).toBe(
      'https://trusted.example',
    );
  });

  it('ignores X-Forwarded-Host and X-Forwarded-Proto when publicAppOrigin is null', () => {
    const req = makeMockRequest({
      protocol: 'http',
      headers: {
        host: '127.0.0.1:5001',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'spoofed-aud.example',
      },
    });

    expect(resolvePublicOrigin(req, { publicAppOrigin: null })).toBe('http://127.0.0.1:5001');
  });

  it('supports localhost and standard hostnames with optional ports when publicAppOrigin is null', () => {
    expect(
      resolvePublicOrigin(
        makeMockRequest({ protocol: 'http', headers: { host: 'localhost:5001' } }),
        { publicAppOrigin: null },
      ),
    ).toBe('http://localhost:5001');

    expect(
      resolvePublicOrigin(
        makeMockRequest({ protocol: 'https', headers: { host: 'app.example.test' } }),
        { publicAppOrigin: null },
      ),
    ).toBe('https://app.example.test');
  });

  it('falls back to http://127.0.0.1 when Host or protocol contains untrusted characters', () => {
    const unsafeHosts = [
      undefined,
      '',
      'marker.example" error="injected_marker',
      'evil.example/path',
      'evil.example\\path',
      'evil.example:5001, other.example',
      'evil.example with spaces',
      ' 127.0.0.1:5001 ',
      'user@example.test',
      'evil.example\r\nX-Injected: 1',
      '127.0.0.1:99999',
    ];

    for (const host of unsafeHosts) {
      const req = makeMockRequest({ protocol: 'http', headers: { host } });
      expect(
        resolvePublicOrigin(req, { publicAppOrigin: null }),
        `Expected host "${String(host)}" to fall back`,
      ).toBe('http://127.0.0.1');
    }

    const unsafeProtocols = ['javascript', 'ftp', 'http"', 'https\r\n', ''];
    for (const protocol of unsafeProtocols) {
      const req = makeMockRequest({ protocol, headers: { host: '127.0.0.1:5001' } });
      expect(
        resolvePublicOrigin(req, { publicAppOrigin: null }),
        `Expected protocol "${protocol}" to fall back`,
      ).toBe('http://127.0.0.1');
    }
  });
});

describe('MCP canonical origin enforcement (HTTP & middleware)', () => {
  it('does not reflect X-Forwarded-Host into WWW-Authenticate when PUBLIC_APP_ORIGIN is set', async () => {
    const app = createApp(workosConfig({ PUBLIC_APP_ORIGIN: 'https://trusted.example' }));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'marker.example" error="injected_marker',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });

      expect(res.status).toBe(401);
      const wwwAuth = res.headers.get('www-authenticate');
      expect(wwwAuth).toBe(
        'Bearer resource_metadata="https://trusted.example/.well-known/oauth-protected-resource"',
      );
      expect(wwwAuth).not.toContain('marker.example');
      expect(wwwAuth).not.toContain('injected_marker');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('ignores spoofed X-Forwarded-Host on /.well-known/oauth-protected-resource and 401 WWW-Authenticate when PUBLIC_APP_ORIGIN is null in emulator mode', async () => {
    const emuConfig = readConfig({
      AUTH_MODE: 'emulator',
      NODE_ENV: 'test',
    });
    const app = createApp(emuConfig);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      for (const path of [
        '/.well-known/oauth-protected-resource',
        '/.well-known/oauth-protected-resource/mcp',
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          headers: {
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'spoofed-aud.example',
          },
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { resource: string };
        expect(body.resource).toBe(`http://127.0.0.1:${port}/mcp`);
      }

      const unauthRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'marker.example" error="injected_marker',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get('www-authenticate')).toBe(
        `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource"`,
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('fails closed with 500 AUTH_MISCONFIGURED on /.well-known/oauth-protected-resource in WorkOS mode when PUBLIC_APP_ORIGIN is missing', async () => {
    const app = createApp(workosConfig());
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      for (const path of [
        '/.well-known/oauth-protected-resource',
        '/.well-known/oauth-protected-resource/mcp',
      ]) {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          headers: {
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'spoofed-aud.example',
          },
        });
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe('AUTH_MISCONFIGURED');
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('rejects a Connect OAuth JWT with a foreign audience even when X-Forwarded-Host matches the foreign audience', async () => {
    const emuConfig = readConfig({
      AUTH_MODE: 'emulator',
      NODE_ENV: 'test',
    });
    const foreignToken = await signEmulatorMcpOauthToken(
      {
        sub: 'workos_emu_alex',
        email: 'alex@example.test',
        clientId: 'client_mcp_harness',
        sid: 'sid_emu_1',
        audience: 'https://other-service.example/mcp',
      },
      emuConfig,
    );

    const middleware = createMcpAuthMiddleware({
      getConfigFn: () => emuConfig,
      getDbFn: () => ({}) as Firestore,
    });

    const req = makeMockRequest({
      protocol: 'http',
      headers: {
        host: '127.0.0.1:5001',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'other-service.example',
        authorization: `Bearer ${foreignToken}`,
      },
    });

    const err = await new Promise<unknown>((resolve) => {
      middleware(req, {} as never, (nextErr?: unknown) => resolve(nextErr));
    });

    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).statusCode).toBe(401);
  });

  it('accepts a valid emulator Connect OAuth JWT bound to the validated local Host origin', async () => {
    const emuConfig = readConfig({
      AUTH_MODE: 'emulator',
      NODE_ENV: 'test',
    });
    const localToken = await signEmulatorMcpOauthToken(
      {
        sub: 'workos_emu_alex',
        email: 'alex@example.test',
        clientId: 'client_mcp_harness',
        sid: 'sid_emu_1',
        audience: 'http://127.0.0.1:5001/mcp',
      },
      emuConfig,
    );

    const alexUser: User = {
      id: 'user-alex',
      workosUserId: 'workos_emu_alex',
      email: 'alex@example.test',
      displayName: 'Alex Rivera',
      handle: 'alex',
      role: 'admin',
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    const middleware = createMcpAuthMiddleware({
      getConfigFn: () => emuConfig,
      getDbFn: () => ({}) as Firestore,
      resolveAllowlistedUserFn: async () => alexUser,
      resolveOAuthConnectionFn: async () => ({
        id: 'conn-oauth-1',
        ownerUserId: alexUser.id,
        platform: 'MCP Harness',
        defaultAgentName: null,
        handle: null,
        authType: 'oauth',
        keyPrefix: null,
        oauthClientId: 'client_mcp_harness',
        oauthApplicationId: null,
        revoked: false,
        revokedUpstream: false,
        lastUsedAt: '2026-01-01T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        rotatedAt: null,
      }),
    });

    const req = makeMockRequest({
      protocol: 'http',
      headers: {
        host: '127.0.0.1:5001',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'other-service.example',
        authorization: `Bearer ${localToken}`,
      },
    });

    const err = await new Promise<unknown>((resolve) => {
      middleware(req, {} as never, (nextErr?: unknown) => resolve(nextErr));
    });

    expect(err).toBeUndefined();
    expect(req.auth?.userId).toBe('user-alex');
    expect(req.auth?.actorType).toBe('agent');
  });

  it('fails closed with 500 AUTH_MISCONFIGURED in createMcpAuthMiddleware when PUBLIC_APP_ORIGIN is missing in WorkOS mode', async () => {
    const configWithoutOrigin = workosConfig();
    const verifyConnectSpy = vi.fn();

    const dummyWorkosConnectJwt = await new SignJWT({ client_id: 'client_1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(AUTHKIT_DOMAIN)
      .setSubject('workos_user_alex')
      .setAudience('https://other-service.example/mcp')
      .sign(new TextEncoder().encode('test-secret-key-placeholder'));

    const middleware = createMcpAuthMiddleware({
      getConfigFn: () => configWithoutOrigin,
      getDbFn: () => ({}) as Firestore,
      verifyWorkosConnectJwtFn: verifyConnectSpy,
    });

    const req = makeMockRequest({
      protocol: 'http',
      headers: {
        host: '127.0.0.1:5001',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'other-service.example',
        authorization: `Bearer ${dummyWorkosConnectJwt}`,
      },
    });

    const err = await new Promise<unknown>((resolve) => {
      middleware(req, {} as never, (nextErr?: unknown) => resolve(nextErr));
    });

    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({
      statusCode: 500,
      code: 'AUTH_MISCONFIGURED',
    });
    expect(verifyConnectSpy).not.toHaveBeenCalled();
  });
});

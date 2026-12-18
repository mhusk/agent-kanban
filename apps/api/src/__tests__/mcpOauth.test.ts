import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import type { NextFunction, Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('firebase-functions/logger', () => ({
  write: vi.fn(),
}));
import type { User } from '@agent-kanban/shared';
import { createApp } from '../app.js';
import { readConfig, type AppConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { isApiKeyToken } from '../lib/apiKeys.js';
import {
  isMcpOauthAccessToken,
  MAX_CLIENT_STATE_LENGTH,
  pkceS256Challenge,
} from '../lib/mcpOauth.js';
import { createAuthMiddleware } from '../middleware/auth.js';
import { exchangeWorkosAuthorizationCode } from '../services/mcpOauthFlow.js';
import { createMemoryMcpOauthStore } from '../services/mcpOauthStore.js';
import { resolveMcpOauthAccessIdentity } from '../services/mcpOauthAccess.js';

const CLIENT_ID = 'gemini_example_client';
const CLIENT_SECRET = 'test-oauth-client-secret-value-32b';
const WORKOS_CLIENT_ID = 'client_example_placeholder';
const REDIRECT_URI = 'https://oauth-redirect.googleusercontent.com/r/example';
const ISSUER = 'https://api.workos.com/user_management/client_example_placeholder';
const JWKS_URL = 'https://api.workos.com/sso/jwks/client_example_placeholder';

const HOUSEHOLD_USER: User = {
  id: 'user-alex',
  workosUserId: 'user_01',
  email: 'alex@example.test',
  displayName: 'Alex Rivera',
  handle: 'alex',
  role: 'admin',
  createdAt: '2026-01-01T00:00:00.000Z',
};

function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    AUTH_MODE: 'workos',
    NODE_ENV: 'test',
    WORKOS_CLIENT_ID,
    WORKOS_JWKS_URL: JWKS_URL,
    WORKOS_ISSUER: ISSUER,
    ...extra,
  };
}

function configuredConfig(): AppConfig {
  return readConfig(
    baseEnv({
      MCP_OAUTH_CLIENT_ID: CLIENT_ID,
      MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
      MCP_OAUTH_REDIRECT_URIS: REDIRECT_URI,
    }),
  );
}

async function listen(app: ReturnType<typeof createApp>): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

describe('MCP OAuth client configuration', () => {
  it('stays unset when the Gemini client variables are absent', () => {
    const config = readConfig(baseEnv());
    expect(config.mcpOauthClientId).toBeNull();
    expect(config.mcpOauthClientSecret).toBeNull();
    expect(config.mcpOauthRedirectUris).toEqual([]);
  });

  it('rejects a partial Gemini client configuration', () => {
    expect(() =>
      readConfig(
        baseEnv({
          MCP_OAUTH_CLIENT_ID: CLIENT_ID,
        }),
      ),
    ).toThrow(/MCP_OAUTH_CLIENT_ID, MCP_OAUTH_CLIENT_SECRET, and MCP_OAUTH_REDIRECT_URIS/);
  });

  it('rejects a client secret that is too short', () => {
    expect(() =>
      readConfig(
        baseEnv({
          MCP_OAUTH_CLIENT_ID: CLIENT_ID,
          MCP_OAUTH_CLIENT_SECRET: 'short-secret',
          MCP_OAUTH_REDIRECT_URIS: REDIRECT_URI,
        }),
      ),
    ).toThrow(/MCP_OAUTH_CLIENT_SECRET/);
  });

  it('does not treat Gemini access tokens as Settings API keys', () => {
    expect(isApiKeyToken(`ak_example1_${'a'.repeat(24)}`)).toBe(true);
    expect(isMcpOauthAccessToken(`mcoat_${'a'.repeat(32)}`)).toBe(true);
    expect(isApiKeyToken(`mcoat_${'a'.repeat(32)}`)).toBe(false);
    expect(isMcpOauthAccessToken(`ak_example1_${'a'.repeat(24)}`)).toBe(false);
  });
});

describe('WorkOS code exchange', () => {
  it('returns the access token and omits the response body from failures', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({ access_token: 'header.payload.sig', refresh_token: 'secret' }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    );
    await expect(
      exchangeWorkosAuthorizationCode(
        {
          clientId: WORKOS_CLIENT_ID,
          code: 'auth-code',
          codeVerifier: 'verifier',
        },
        fetchFn,
      ),
    ).resolves.toBe('header.payload.sig');

    const request = fetchFn.mock.calls[0];
    expect(request?.[0]).toBe('https://api.workos.com/user_management/authenticate');
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      client_id: WORKOS_CLIENT_ID,
      grant_type: 'authorization_code',
      code: 'auth-code',
      code_verifier: 'verifier',
    });

    fetchFn.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'invalid_grant', access_token: 'leaked' }), {
        status: 400,
      }),
    );
    await expect(
      exchangeWorkosAuthorizationCode(
        { clientId: WORKOS_CLIENT_ID, code: 'bad', codeVerifier: 'verifier' },
        fetchFn,
      ),
    ).rejects.toThrow('WorkOS authorization code exchange failed');
  });
});

describe('Gemini confidential OAuth client', () => {
  let store = createMemoryMcpOauthStore();
  let config: AppConfig;
  let exchangedCode: string | undefined;

  beforeEach(() => {
    store = createMemoryMcpOauthStore();
    config = configuredConfig();
    exchangedCode = undefined;
  });

  function buildApp(
    verify: (
      token: string,
      appConfig: AppConfig,
    ) => Promise<{
      workosUserId: string;
      email: string | null;
      emailVerified: boolean;
    }>,
  ) {
    return createApp(config, {
      mcpOauth: {
        store,
        db: {} as Firestore,
        exchangeWorkosAuthorizationCode: async (input) => {
          exchangedCode = input.code;
          expect(input.clientId).toBe(WORKOS_CLIENT_ID);
          expect(input.codeVerifier.length).toBeGreaterThan(0);
          return 'workos-access-token';
        },
        verifyWorkosAccessToken: verify,
        resolveAllowlistedUserFn: async () => HOUSEHOLD_USER,
      },
    });
  }

  it('keeps WorkOS discovery until the confidential client is configured', async () => {
    const app = createApp(readConfig(baseEnv()));
    const server = await listen(app);
    try {
      const metadata = await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource`);
      expect(metadata.status).toBe(200);
      const body = (await metadata.json()) as { authorization_servers: string[] };
      expect(body.authorization_servers).toEqual([ISSUER]);

      const authorizationServer = await fetch(
        `${server.baseUrl}/.well-known/oauth-authorization-server`,
      );
      expect(authorizationServer.status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('advertises this API as the authorization server and completes the Gemini code flow', async () => {
    const verifier = 'a'.repeat(43);
    const challenge = pkceS256Challenge(verifier);
    const app = buildApp(async (token) => {
      expect(token).toBe('workos-access-token');
      return {
        workosUserId: 'user_01',
        email: 'alex@example.test',
        emailVerified: true,
      };
    });
    const server = await listen(app);
    try {
      const metadata = await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource`);
      const protectedResource = (await metadata.json()) as {
        authorization_servers: string[];
        scopes_supported: string[];
      };
      expect(protectedResource.authorization_servers).toEqual([server.baseUrl]);
      expect(protectedResource.scopes_supported).toContain('offline_access');

      const discovery = await fetch(`${server.baseUrl}/.well-known/oauth-authorization-server`);
      expect(discovery.status).toBe(200);
      const discovered = (await discovery.json()) as {
        authorization_endpoint: string;
        token_endpoint: string;
        registration_endpoint?: string;
        token_endpoint_auth_methods_supported: string[];
      };
      expect(discovered.authorization_endpoint).toBe(`${server.baseUrl}/oauth/authorize`);
      expect(discovered.token_endpoint).toBe(`${server.baseUrl}/oauth/token`);
      expect(discovered.registration_endpoint).toBeUndefined();
      expect(discovered.token_endpoint_auth_methods_supported).toEqual([
        'client_secret_basic',
        'client_secret_post',
      ]);

      const denied = await fetch(
        `${server.baseUrl}/oauth/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent('https://evil.example/callback')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=abc`,
        { redirect: 'manual' },
      );
      expect(denied.status).toBe(400);
      expect(denied.headers.get('location')).toBeNull();

      const authorize = await fetch(
        `${server.baseUrl}/oauth/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=gemini-state`,
        { redirect: 'manual' },
      );
      expect(authorize.status).toBe(302);
      const workosUrl = new URL(authorize.headers.get('location') ?? '');
      expect(workosUrl.origin + workosUrl.pathname).toBe(
        'https://api.workos.com/user_management/authorize',
      );
      expect(workosUrl.searchParams.get('client_id')).toBe(WORKOS_CLIENT_ID);
      expect(workosUrl.searchParams.get('provider')).toBe('authkit');
      expect(workosUrl.searchParams.get('redirect_uri')).toBe(`${server.baseUrl}/oauth/callback`);
      expect(workosUrl.searchParams.get('code_challenge_method')).toBe('S256');
      const brokerState = workosUrl.searchParams.get('state');
      expect(brokerState).toBeTruthy();

      const callback = await fetch(
        `${server.baseUrl}/oauth/callback?code=workos-code&state=${encodeURIComponent(brokerState ?? '')}`,
        { redirect: 'manual' },
      );
      expect(callback.status).toBe(302);
      expect(exchangedCode).toBe('workos-code');
      const backToGemini = new URL(callback.headers.get('location') ?? '');
      expect(backToGemini.origin + backToGemini.pathname).toBe(
        'https://oauth-redirect.googleusercontent.com/r/example',
      );
      expect(backToGemini.searchParams.get('state')).toBe('gemini-state');
      const code = backToGemini.searchParams.get('code');
      expect(code?.startsWith('mcoc_')).toBe(true);

      const wrongSecret = await fetch(`${server.baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code ?? '',
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
          client_id: CLIENT_ID,
          client_secret: `${CLIENT_SECRET}-nope`,
        }),
      });
      expect(wrongSecret.status).toBe(401);
      expect(await wrongSecret.json()).toEqual({ error: 'invalid_client' });

      const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`, 'utf8').toString('base64');
      const tokenResponse = await fetch(`${server.baseUrl}/oauth/token`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code ?? '',
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
        }),
      });
      expect(tokenResponse.status).toBe(200);
      const tokens = (await tokenResponse.json()) as {
        access_token: string;
        refresh_token: string;
        token_type: string;
        expires_in: number;
      };
      expect(tokens.token_type).toBe('Bearer');
      expect(tokens.access_token.startsWith('mcoat_')).toBe(true);
      expect(tokens.refresh_token.startsWith('mcort_')).toBe(true);
      expect(tokens.expires_in).toBe(3600);

      const replay = await fetch(`${server.baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT_URI,
          code_verifier: verifier,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
        }),
      });
      expect(replay.status).toBe(400);

      const identity = await resolveMcpOauthAccessIdentity(tokens.access_token, config, store);
      expect(identity).toEqual({
        workosUserId: 'user_01',
        email: 'alex@example.test',
        emailVerified: true,
      });

      const refreshed = await fetch(`${server.baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
        }),
      });
      expect(refreshed.status).toBe(200);
      const nextTokens = (await refreshed.json()) as {
        access_token: string;
        refresh_token: string;
      };
      expect(nextTokens.refresh_token).toBe(tokens.refresh_token);
      expect(nextTokens.access_token).not.toBe(tokens.access_token);
      expect(await resolveMcpOauthAccessIdentity(tokens.access_token, config, store)).toEqual({
        workosUserId: 'user_01',
        email: 'alex@example.test',
        emailVerified: true,
      });

      const revoke = await fetch(`${server.baseUrl}/oauth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: tokens.refresh_token,
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
        }),
      });
      expect(revoke.status).toBe(200);
      expect(
        await resolveMcpOauthAccessIdentity(nextTokens.access_token, config, store),
      ).toBeNull();
      expect(await resolveMcpOauthAccessIdentity(tokens.access_token, config, store)).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('refuses to issue a Gemini code when the WorkOS token fails the client_id check', async () => {
    const verifier = 'b'.repeat(43);
    const challenge = pkceS256Challenge(verifier);
    const app = buildApp(async () => {
      throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
    });
    const server = await listen(app);
    try {
      const authorize = await fetch(
        `${server.baseUrl}/oauth/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=gemini-state`,
        { redirect: 'manual' },
      );
      const workosUrl = new URL(authorize.headers.get('location') ?? '');
      const callback = await fetch(
        `${server.baseUrl}/oauth/callback?code=workos-code&state=${encodeURIComponent(workosUrl.searchParams.get('state') ?? '')}`,
        { redirect: 'manual' },
      );
      const back = new URL(callback.headers.get('location') ?? '');
      expect(back.searchParams.get('error')).toBe('access_denied');
      expect(back.searchParams.get('code')).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('accepts a long Gemini state and returns that exact value', async () => {
    const verifier = 'c'.repeat(43);
    const challenge = pkceS256Challenge(verifier);
    const geminiState = `${'A'.repeat(2396)}+/=_`;
    expect(geminiState).toHaveLength(2400);
    const app = buildApp(async () => ({
      workosUserId: 'user_01',
      email: 'alex@example.test',
      emailVerified: true,
    }));
    const server = await listen(app);
    try {
      const authorize = await fetch(
        `${server.baseUrl}/oauth/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=${encodeURIComponent(geminiState)}`,
        { redirect: 'manual' },
      );
      expect(authorize.status).toBe(302);
      const workosUrl = new URL(authorize.headers.get('location') ?? '');
      expect(workosUrl.origin + workosUrl.pathname).toBe(
        'https://api.workos.com/user_management/authorize',
      );
      expect(workosUrl.searchParams.get('state')).not.toBe(geminiState);

      const callback = await fetch(
        `${server.baseUrl}/oauth/callback?code=workos-code&state=${encodeURIComponent(workosUrl.searchParams.get('state') ?? '')}`,
        { redirect: 'manual' },
      );
      expect(callback.status).toBe(302);
      const back = new URL(callback.headers.get('location') ?? '');
      expect(back.origin + back.pathname).toBe(
        'https://oauth-redirect.googleusercontent.com/r/example',
      );
      expect(back.searchParams.get('state')).toBe(geminiState);
      expect(back.searchParams.get('code')?.startsWith('mcoc_')).toBe(true);
      expect(back.searchParams.get('error')).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('includes an over-long state on the invalid_request redirect', async () => {
    const verifier = 'd'.repeat(43);
    const challenge = pkceS256Challenge(verifier);
    const geminiState = 'B'.repeat(MAX_CLIENT_STATE_LENGTH + 1);
    const app = buildApp(async () => ({
      workosUserId: 'user_01',
      email: 'alex@example.test',
      emailVerified: true,
    }));
    const server = await listen(app);
    try {
      const authorize = await fetch(
        `${server.baseUrl}/oauth/authorize?client_id=${CLIENT_ID}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=${encodeURIComponent(geminiState)}`,
        { redirect: 'manual' },
      );
      expect(authorize.status).toBe(302);
      const back = new URL(authorize.headers.get('location') ?? '');
      expect(back.origin + back.pathname).toBe(
        'https://oauth-redirect.googleusercontent.com/r/example',
      );
      expect(back.searchParams.get('error')).toBe('invalid_request');
      expect(back.searchParams.get('state')).toBe(geminiState);
      expect(back.searchParams.get('code')).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('accepts a Gemini access token as the household user and still routes API keys separately', async () => {
    const resolveOauth = vi.fn(async () => ({
      workosUserId: 'user_01',
      email: 'alex@example.test',
      emailVerified: true,
    }));
    const middleware = createAuthMiddleware({
      getConfigFn: () => config,
      getDbFn: () =>
        ({
          collection: () => ({
            where: () => ({
              limit: () => ({
                get: async () => ({ docs: [] }),
              }),
            }),
          }),
        }) as unknown as Firestore,
      resolveMcpOauthIdentityFn: resolveOauth,
      resolveAllowlistedUserFn: async () => HOUSEHOLD_USER,
    });

    const oauthReq = {
      header: (name: string) =>
        name.toLowerCase() === 'authorization' ? 'Bearer mcoat_exampletokenvalue' : undefined,
      app: { locals: {} },
    } as unknown as Request;
    const oauthNext = vi.fn();
    middleware(oauthReq, {} as Response, oauthNext as unknown as NextFunction);
    await vi.waitFor(() => {
      expect(oauthNext).toHaveBeenCalled();
    });
    expect(resolveOauth).toHaveBeenCalledOnce();
    expect(oauthReq.auth).toMatchObject({
      userId: 'user-alex',
      actorType: 'human',
      workosUserId: 'user_01',
    });

    const apiKeyReq = {
      header: (name: string) =>
        name.toLowerCase() === 'authorization' ? `Bearer ak_example1_${'a'.repeat(24)}` : undefined,
      app: { locals: {} },
    } as unknown as Request;
    const apiKeyNext = vi.fn();
    middleware(apiKeyReq, {} as Response, apiKeyNext as unknown as NextFunction);
    await vi.waitFor(() => {
      expect(apiKeyNext).toHaveBeenCalled();
    });
    expect(resolveOauth).toHaveBeenCalledOnce();
    const apiKeyError = apiKeyNext.mock.calls[0]?.[0];
    expect(apiKeyError).toBeInstanceOf(AppError);
    expect((apiKeyError as AppError).code).toBe('INVALID_API_KEY');
  });
});

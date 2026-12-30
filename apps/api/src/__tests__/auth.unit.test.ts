import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import type { User } from '@agent-kanban/shared';
import { assertEmulatorAuthAllowed, readConfig, type AppConfig } from '../config.js';
import { hashApiKey } from '../lib/apiKeys.js';
import {
  EMULATOR_JWT_AUDIENCE,
  EMULATOR_JWT_ISSUER,
  EMULATOR_JWT_KEY_ID,
  getEmulatorKeyPair,
  resetEmulatorKeyPairForTests,
  signEmulatorMcpOauthToken,
  signEmulatorToken,
  verifyEmulatorToken,
} from '../lib/emulatorAuth.js';
import { AppError } from '../lib/errors.js';
import * as firebaseLib from '../lib/firebase.js';
import {
  authenticateApiKey,
  createAuthMiddleware,
  createMcpAuthMiddleware,
  extractBearerToken,
  resetAuthCacheForTests,
  verifyJwt,
} from '../middleware/auth.js';
import { createUsersRouter } from '../routes/users.js';

const TEST_EMULATOR_CONFIG: AppConfig = readConfig({
  AUTH_MODE: 'emulator',
  NODE_ENV: 'test',
});

describe('Auth safety guard & config defaults', () => {
  it('assertEmulatorAuthAllowed throws when FUNCTIONS_EMULATOR is unset and NODE_ENV=production', () => {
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

  it('defaults to emulator auth mode inside Firebase Functions Emulator when WorkOS JWKS is unset', () => {
    const config = readConfig({
      FUNCTIONS_EMULATOR: 'true',
    });
    expect(config.authMode).toBe('emulator');
    expect(config.isEmulator).toBe(true);
  });

  it('keeps workos auth mode inside Functions Emulator when WORKOS_JWKS_URL is provided', () => {
    const config = readConfig({
      FUNCTIONS_EMULATOR: 'true',
      WORKOS_JWKS_URL: 'https://api.workos.com/sso/jwks/client_example_placeholder',
    });
    expect(config.authMode).toBe('workos');
  });

  it('createAuthMiddleware refuses to initialize if AUTH_MODE=emulator outside emulator/test', () => {
    const unsafeConfig: AppConfig = {
      ...TEST_EMULATOR_CONFIG,
      authMode: 'emulator',
      isEmulator: false,
      isTest: false,
    };

    expect(() =>
      createAuthMiddleware({
        getConfigFn: () => unsafeConfig,
      }),
    ).toThrow(/AUTH_MODE=emulator is strictly prohibited/);
  });
});

describe('extractBearerToken', () => {
  it('extracts valid bearer tokens case-insensitively', () => {
    expect(extractBearerToken('Bearer header.payload.sig')).toBe('header.payload.sig');
    expect(extractBearerToken('bearer abc123')).toBe('abc123');
  });

  it('throws 401 AppError for missing or malformed headers', () => {
    for (const bad of [undefined, '', 'Basic dXNlcjpwYXNz', 'Bearer', 'Bearer ', 'Bearer a b']) {
      try {
        extractBearerToken(bad);
        expect.fail(`Expected extractBearerToken(${String(bad)}) to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).statusCode).toBe(401);
      }
    }
  });
});

describe('Emulator RSA JWT signing & verification', () => {
  it('signs and verifies RS256 tokens using the runtime keypair', async () => {
    const token = await signEmulatorToken(
      {
        sub: 'workos_test_1',
        email: 'Alex@Example.Test',
        name: 'Alex Rivera',
      },
      TEST_EMULATOR_CONFIG,
    );

    const payload = await verifyEmulatorToken(token, TEST_EMULATOR_CONFIG);
    expect(payload.sub).toBe('workos_test_1');
    expect(payload.email).toBe('alex@example.test');
    expect(payload.email_verified).toBe(true);
    expect(payload.iss).toBe(EMULATOR_JWT_ISSUER);
    expect(payload.aud).toBe(EMULATOR_JWT_AUDIENCE);

    const identity = await verifyJwt(token, TEST_EMULATOR_CONFIG);
    expect(identity).toEqual({
      workosUserId: 'workos_test_1',
      email: 'alex@example.test',
      emailVerified: true,
    });
  });

  it('treats a missing or false email_verified claim as unverified', async () => {
    const { privateKey } = getEmulatorKeyPair(TEST_EMULATOR_CONFIG);
    const missingClaim = await new SignJWT({ email: 'alex@example.test' })
      .setProtectedHeader({ alg: 'RS256', kid: EMULATOR_JWT_KEY_ID, typ: 'JWT' })
      .setSubject('workos_missing_verified')
      .setIssuer(EMULATOR_JWT_ISSUER)
      .setAudience(EMULATOR_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);

    const missingIdentity = await verifyJwt(missingClaim, TEST_EMULATOR_CONFIG);
    expect(missingIdentity).toEqual({
      workosUserId: 'workos_missing_verified',
      email: 'alex@example.test',
      emailVerified: false,
    });

    const explicitFalse = await signEmulatorToken(
      {
        sub: 'workos_unverified',
        email: 'sam@example.test',
        emailVerified: false,
      },
      TEST_EMULATOR_CONFIG,
    );
    const explicitIdentity = await verifyJwt(explicitFalse, TEST_EMULATOR_CONFIG);
    expect(explicitIdentity.emailVerified).toBe(false);
    expect(explicitIdentity.email).toBe('sam@example.test');
  });

  it('rejects JWTs signed by an untrusted RSA key with 401', async () => {
    const rogueKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forgedToken = await new SignJWT({
      email: 'alex@example.test',
      email_verified: true,
    })
      .setProtectedHeader({ alg: 'RS256' })
      .setSubject('workos_forged')
      .setIssuer(EMULATOR_JWT_ISSUER)
      .setAudience(EMULATOR_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(rogueKeys.privateKey);

    await expect(verifyJwt(forgedToken, TEST_EMULATOR_CONFIG)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });

  it('rejects expired JWTs with 401', async () => {
    const expiredToken = await signEmulatorToken(
      {
        sub: 'workos_expired',
        email: 'alex@example.test',
        expiresIn: '-5s',
      },
      TEST_EMULATOR_CONFIG,
    );

    await expect(verifyJwt(expiredToken, TEST_EMULATOR_CONFIG)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });

  it('shares the runtime-generated keypair across emulator workers via os.tmpdir()', async () => {
    const prevHost = process.env.FIRESTORE_EMULATOR_HOST;
    const prevProject = process.env.GCLOUD_PROJECT;
    const uniqueHost = `127.0.0.1:unit-${crypto.randomUUID()}`;
    process.env.FIRESTORE_EMULATOR_HOST = uniqueHost;
    process.env.GCLOUD_PROJECT = 'demo-agent-kanban';

    const expectedFile = path.join(
      os.tmpdir(),
      `agent-kanban-emu-rsa-demo-agent-kanban-${uniqueHost.replace(/[^A-Za-z0-9._-]/g, '_')}.json`,
    );

    const emuConfig = readConfig({
      FUNCTIONS_EMULATOR: 'true',
      AUTH_MODE: 'emulator',
    });

    try {
      resetEmulatorKeyPairForTests();
      const token = await signEmulatorToken(
        {
          sub: 'workos_worker_1',
          email: 'sam@example.test',
        },
        emuConfig,
      );

      // Simulate a second worker process with an empty in-memory key cache
      resetEmulatorKeyPairForTests();
      const verified = await verifyEmulatorToken(token, emuConfig);
      expect(verified.sub).toBe('workos_worker_1');
      expect(verified.email).toBe('sam@example.test');
    } finally {
      resetEmulatorKeyPairForTests();
      if (prevHost === undefined) {
        delete process.env.FIRESTORE_EMULATOR_HOST;
      } else {
        process.env.FIRESTORE_EMULATOR_HOST = prevHost;
      }
      if (prevProject === undefined) {
        delete process.env.GCLOUD_PROJECT;
      } else {
        process.env.GCLOUD_PROJECT = prevProject;
      }
      try {
        fs.unlinkSync(expectedFile);
      } catch {
        // Ignore if file was not created
      }
    }
  });
});

describe('AuthContext.user population and GET /api/me user reuse', () => {
  const sampleUser: User = {
    id: 'user-alex',
    workosUserId: 'workos_alex_unit',
    email: 'alex@example.test',
    displayName: 'Alex Rivera',
    handle: 'alex',
    role: 'admin',
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  function makeMockReq(headers: Record<string, string>, body?: unknown): Request {
    const normalized = new Map<string, string>();
    for (const [k, v] of Object.entries(headers)) {
      normalized.set(k.toLowerCase(), v);
    }
    return {
      header: (name: string) => normalized.get(name.toLowerCase()),
      headers: Object.fromEntries(normalized),
      body,
      protocol: 'http',
      get: (name: string) => normalized.get(name.toLowerCase()),
    } as unknown as Request;
  }

  function runMiddleware(
    middleware: ReturnType<typeof createAuthMiddleware>,
    req: Request,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const next: NextFunction = (err?: unknown) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };
      middleware(req, {} as Response, next);
    });
  }

  it('populates req.auth.user in createAuthMiddleware', async () => {
    resetAuthCacheForTests();
    const token = await signEmulatorToken(
      { sub: sampleUser.workosUserId!, email: sampleUser.email },
      TEST_EMULATOR_CONFIG,
    );
    const middleware = createAuthMiddleware({
      getConfigFn: () => TEST_EMULATOR_CONFIG,
      getDbFn: () => ({}) as Firestore,
      resolveAllowlistedUserFn: async () => sampleUser,
    });

    const req = makeMockReq({ authorization: `Bearer ${token}` });
    await runMiddleware(middleware, req);

    expect(req.auth?.user).toEqual(sampleUser);
    expect(req.auth?.userId).toBe(sampleUser.id);
  });

  it('populates auth.user in authenticateApiKey', async () => {
    resetAuthCacheForTests();
    const rawKey = 'ak_test_unit_key_1234567890';
    const hashed = hashApiKey(rawKey);
    const fakeDb = {
      collection: (name: string) => {
        if (name === 'agentConnections') {
          return {
            where: () => ({
              limit: () => ({
                get: async () => ({
                  docs: [
                    {
                      id: 'conn-1',
                      data: () => ({
                        hashedKey: hashed,
                        revoked: false,
                        ownerUserId: sampleUser.id,
                        platform: 'claude',
                        defaultAgentName: 'Claude',
                      }),
                    },
                  ],
                }),
              }),
            }),
          };
        }
        return {
          doc: (id: string) => ({
            get: async () => ({
              id,
              exists: id === sampleUser.id,
              data: () => ({ ...sampleUser }),
            }),
          }),
        };
      },
    } as unknown as Firestore;

    const auth = await authenticateApiKey(rawKey, undefined, fakeDb, { ttlMs: 0 });
    expect(auth.user).toEqual(sampleUser);
    expect(auth.actorType).toBe('agent');
  });

  it('populates req.auth.user in createMcpAuthMiddleware for both Connect OAuth and JWT tokens', async () => {
    resetAuthCacheForTests();
    const fakeDb = {} as Firestore;
    const middleware = createMcpAuthMiddleware({
      getConfigFn: () => TEST_EMULATOR_CONFIG,
      getDbFn: () => fakeDb,
      resolveAllowlistedUserFn: async () => sampleUser,
      resolveOAuthConnectionFn: async () => ({
        id: 'conn-oauth-1',
        ownerUserId: sampleUser.id,
        platform: 'claude',
        defaultAgentName: 'Claude',
        handle: 'claude',
        authType: 'oauth',
        keyPrefix: null,
        oauthClientId: 'client-1',
        oauthApplicationId: null,
        revoked: false,
        revokedUpstream: false,
        lastUsedAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        rotatedAt: null,
      }),
    });

    // 1. Human JWT path
    const humanToken = await signEmulatorToken(
      { sub: sampleUser.workosUserId!, email: sampleUser.email },
      TEST_EMULATOR_CONFIG,
    );
    const humanReq = makeMockReq({ authorization: `Bearer ${humanToken}` });
    await runMiddleware(middleware, humanReq);
    expect(humanReq.auth?.user).toEqual(sampleUser);
    expect(humanReq.auth?.actorType).toBe('human');

    // 2. Connect OAuth path
    const connectToken = await signEmulatorMcpOauthToken(
      {
        sub: sampleUser.workosUserId!,
        email: sampleUser.email,
        clientId: 'client-1',
        audience: 'http://localhost:5001/mcp',
      },
      TEST_EMULATOR_CONFIG,
    );
    const oauthReq = makeMockReq({
      authorization: `Bearer ${connectToken}`,
      host: 'localhost:5001',
    });
    await runMiddleware(middleware, oauthReq);
    expect(oauthReq.auth?.user).toEqual(sampleUser);
    expect(oauthReq.auth?.actorType).toBe('agent');
  });

  it('GET /api/me returns req.auth.user without a second Firestore read, and falls back when absent', async () => {
    const router = createUsersRouter(TEST_EMULATOR_CONFIG);
    const meLayer = (
      router as unknown as {
        stack: Array<{
          route?: {
            path: string;
            methods: Record<string, boolean>;
            stack: Array<{ handle: (req: Request, res: Response, next: NextFunction) => void }>;
          };
        }>;
      }
    ).stack.find((layer) => layer.route?.path === '/me' && layer.route?.methods.get);
    expect(meLayer).toBeTruthy();

    // The final handler in the route stack is the GET /me asyncRoute handler (after requireAuth).
    const meHandler = meLayer!.route!.stack[meLayer!.route!.stack.length - 1]!.handle;

    const usersDocGetSpy = vi.fn().mockResolvedValue({
      id: sampleUser.id,
      exists: true,
      data: () => ({ ...sampleUser }),
    });
    const getDbSpy = vi.spyOn(firebaseLib, 'getDb').mockReturnValue({
      collection: () => ({
        doc: () => ({
          get: usersDocGetSpy,
        }),
      }),
    } as unknown as Firestore);

    try {
      // 1. When req.auth.user is present -> returns directly without calling Firestore.
      const resFast = {
        statusCode: 0,
        body: null as unknown,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(payload: unknown) {
          this.body = payload;
          return this;
        },
      };
      const reqWithUser = {
        auth: {
          userId: sampleUser.id,
          ownerUserId: sampleUser.id,
          role: sampleUser.role,
          actorType: 'human',
          displayName: sampleUser.displayName,
          handle: sampleUser.handle,
          email: sampleUser.email,
          workosUserId: sampleUser.workosUserId,
          user: sampleUser,
        },
      } as unknown as Request;

      await new Promise<void>((resolve, reject) => {
        meHandler(reqWithUser, resFast as unknown as Response, (err?: unknown) => {
          if (err) reject(err);
          else resolve();
        });
        setImmediate(resolve);
      });

      expect(resFast.statusCode).toBe(200);
      expect(resFast.body).toEqual({ user: sampleUser });
      expect(usersDocGetSpy).not.toHaveBeenCalled();

      // 2. When req.auth.user is undefined -> falls back to Firestore users/{userId}.get().
      const resFallback = {
        statusCode: 0,
        body: null as unknown,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(payload: unknown) {
          this.body = payload;
          return this;
        },
      };
      const reqWithoutUser = {
        auth: {
          userId: sampleUser.id,
          ownerUserId: sampleUser.id,
          role: sampleUser.role,
          actorType: 'human',
          displayName: sampleUser.displayName,
          handle: sampleUser.handle,
          email: sampleUser.email,
          workosUserId: sampleUser.workosUserId,
        },
      } as unknown as Request;

      await new Promise<void>((resolve, reject) => {
        meHandler(reqWithoutUser, resFallback as unknown as Response, (err?: unknown) => {
          if (err) reject(err);
          else resolve();
        });
        setTimeout(resolve, 20);
      });

      expect(resFallback.statusCode).toBe(200);
      expect(resFallback.body).toEqual({ user: sampleUser });
      expect(usersDocGetSpy).toHaveBeenCalledTimes(1);
    } finally {
      getDbSpy.mockRestore();
    }
  });
});

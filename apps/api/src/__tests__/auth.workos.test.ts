import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readConfig, type AppConfig } from '../config.js';
import { verifyJwt } from '../middleware/auth.js';

const jwtVerifyMock = vi.hoisted(() => vi.fn());
const createRemoteJWKSetMock = vi.hoisted(() => vi.fn(() => ({ kind: 'jwks' })));

vi.mock('jose', async () => {
  const actual = await vi.importActual<typeof import('jose')>('jose');
  return {
    ...actual,
    jwtVerify: jwtVerifyMock,
    createRemoteJWKSet: createRemoteJWKSetMock,
  };
});

const ISSUER = 'https://api.workos.com/user_management/client_default_placeholder';
const CLIENT_ID = 'client_example_placeholder';
const JWKS_URL = 'https://api.workos.com/sso/jwks/client_default_placeholder';

function workosConfig(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  return readConfig({
    AUTH_MODE: 'workos',
    NODE_ENV: 'test',
    WORKOS_CLIENT_ID: CLIENT_ID,
    WORKOS_JWKS_URL: JWKS_URL,
    WORKOS_ISSUER: ISSUER,
    ...overrides,
  });
}

describe('WorkOS JWT verification', () => {
  beforeEach(() => {
    jwtVerifyMock.mockReset();
    createRemoteJWKSetMock.mockClear();
  });

  it('requires issuer and client id configuration before verifying', async () => {
    await expect(
      verifyJwt(
        'token',
        workosConfig({
          WORKOS_ISSUER: '',
        }),
      ),
    ).rejects.toMatchObject({
      statusCode: 500,
      code: 'AUTH_MISCONFIGURED',
      message: expect.stringMatching(/WORKOS_ISSUER/),
    });

    await expect(
      verifyJwt(
        'token',
        workosConfig({
          WORKOS_CLIENT_ID: '',
        }),
      ),
    ).rejects.toMatchObject({
      statusCode: 500,
      code: 'AUTH_MISCONFIGURED',
      message: expect.stringMatching(/WORKOS_CLIENT_ID/),
    });

    await expect(
      verifyJwt(
        'token',
        workosConfig({
          WORKOS_JWKS_URL: '',
        }),
      ),
    ).rejects.toMatchObject({
      statusCode: 500,
      code: 'AUTH_MISCONFIGURED',
      message: expect.stringMatching(/WORKOS_JWKS_URL/),
    });

    expect(jwtVerifyMock).not.toHaveBeenCalled();
  });

  it('checks iss against WORKOS_ISSUER and client_id against WORKOS_CLIENT_ID', async () => {
    jwtVerifyMock.mockResolvedValue({
      payload: {
        sub: 'user_01',
        iss: ISSUER,
        client_id: CLIENT_ID,
        email: 'Alex@Example.Test',
        email_verified: true,
      },
      protectedHeader: { alg: 'RS256' },
    });

    const identity = await verifyJwt('header.payload.sig', workosConfig());
    expect(jwtVerifyMock).toHaveBeenCalledWith(
      'header.payload.sig',
      { kind: 'jwks' },
      {
        issuer: ISSUER,
      },
    );
    expect(identity).toEqual({
      workosUserId: 'user_01',
      email: 'alex@example.test',
      emailVerified: true,
    });
  });

  it('accepts a token with no aud claim when client_id matches', async () => {
    jwtVerifyMock.mockResolvedValue({
      payload: {
        sub: 'user_01',
        client_id: CLIENT_ID,
        email: 'alex@example.test',
        email_verified: true,
      },
      protectedHeader: { alg: 'RS256' },
    });

    const identity = await verifyJwt('header.payload.sig', workosConfig());
    expect(identity.workosUserId).toBe('user_01');
    expect(identity.emailVerified).toBe(true);
  });

  it('rejects a client_id that does not match WORKOS_CLIENT_ID', async () => {
    jwtVerifyMock.mockResolvedValue({
      payload: {
        sub: 'user_01',
        client_id: 'client_other_placeholder',
        email: 'alex@example.test',
        email_verified: true,
      },
      protectedHeader: { alg: 'RS256' },
    });

    await expect(verifyJwt('header.payload.sig', workosConfig())).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });

  it('rejects a token with no client_id claim', async () => {
    jwtVerifyMock.mockResolvedValue({
      payload: {
        sub: 'user_01',
        email: 'alex@example.test',
        email_verified: true,
      },
      protectedHeader: { alg: 'RS256' },
    });

    await expect(verifyJwt('header.payload.sig', workosConfig())).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });

  it('treats a missing or non-boolean email_verified claim as unverified', async () => {
    jwtVerifyMock.mockResolvedValueOnce({
      payload: {
        sub: 'user_missing',
        client_id: CLIENT_ID,
        email: 'alex@example.test',
      },
      protectedHeader: { alg: 'RS256' },
    });
    const missing = await verifyJwt('header.payload.sig', workosConfig());
    expect(missing.emailVerified).toBe(false);
    expect(missing.email).toBe('alex@example.test');

    jwtVerifyMock.mockResolvedValueOnce({
      payload: {
        sub: 'user_false',
        client_id: CLIENT_ID,
        email: 'sam@example.test',
        email_verified: false,
      },
      protectedHeader: { alg: 'RS256' },
    });
    const explicitFalse = await verifyJwt('header.payload.sig', workosConfig());
    expect(explicitFalse.emailVerified).toBe(false);

    jwtVerifyMock.mockResolvedValueOnce({
      payload: {
        sub: 'user_string',
        client_id: CLIENT_ID,
        email: 'sam@example.test',
        email_verified: 'true',
      },
      protectedHeader: { alg: 'RS256' },
    });
    const stringTrue = await verifyJwt('header.payload.sig', workosConfig());
    expect(stringTrue.emailVerified).toBe(false);
  });

  it('maps verifier failures to INVALID_TOKEN', async () => {
    jwtVerifyMock.mockRejectedValue(new Error('issuer mismatch'));
    await expect(verifyJwt('header.payload.sig', workosConfig())).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });
});

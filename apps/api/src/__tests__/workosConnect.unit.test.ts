import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Firestore } from 'firebase-admin/firestore';
import type { User } from '@agent-kanban/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { readConfig, type AppConfig } from '../config.js';
import {
  reenableAgentConnectionHandler,
  revokeAgentConnectionHandler,
  rotateAgentConnectionHandler,
  updateAgentConnectionHandler,
} from '../handlers/agentConnections.js';
import { EMULATOR_MCP_OAUTH_ISSUER, signEmulatorMcpOauthToken } from '../lib/emulatorAuth.js';
import {
  buildWorkosConnectJwksUrl,
  buildWorkosConnectMetadataUrl,
  deriveOauthHarnessPlatformName,
  extractMcpInitializeClientName,
  formatOauthClientIdHint,
  oauthConnectionDocId,
  parseWorkosAuthkitDomain,
  resolveMcpResourceUri,
} from '../lib/workosConnect.js';
import { createMcpAuthMiddleware, verifyWorkosConnectJwt } from '../middleware/auth.js';
import {
  LAST_USED_THROTTLE_MS,
  resolveOrCreateOAuthConnection,
  stripInternalAgentConnectionFields,
} from '../services/oauthConnections.js';
import {
  clearMetadataCacheForTests,
  fetchWorkosAuthorizationServerMetadata,
  findUserAuthorizedApplicationByClientId,
  listUserAuthorizedApplications,
  revokeUserAuthorizedApplication,
} from '../services/workosConnectClient.js';
import type { AuthContext } from '../types/express.js';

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

interface StoredDoc {
  [key: string]: unknown;
}

function createFakeFirestore(initial: Record<string, Record<string, StoredDoc>> = {}) {
  const collections = new Map<string, Map<string, StoredDoc>>();
  for (const [col, docs] of Object.entries(initial)) {
    const map = new Map<string, StoredDoc>();
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, { ...data });
    }
    collections.set(col, map);
  }

  const getCol = (name: string) => {
    let map = collections.get(name);
    if (!map) {
      map = new Map();
      collections.set(name, map);
    }
    return map;
  };

  const makeSnap = (id: string, data: StoredDoc | undefined) => ({
    id,
    exists: data !== undefined,
    data: () => (data ? { ...data } : undefined),
  });

  const makeQuery = (colName: string, filters: Array<[string, unknown]>, limitCount?: number) => ({
    where(field: string, _op: string, value: unknown) {
      return makeQuery(colName, [...filters, [field, value]], limitCount);
    },
    limit(n: number) {
      return makeQuery(colName, filters, n);
    },
    async get() {
      const docs = [...getCol(colName).entries()]
        .filter(([, data]) => filters.every(([field, value]) => data[field] === value))
        .slice(0, limitCount ?? Infinity)
        .map(([id, data]) => makeSnap(id, data));
      return {
        docs,
        empty: docs.length === 0,
      };
    },
  });

  const makeDocRef = (colName: string, id: string) => ({
    __col: colName,
    __id: id,
    async get() {
      return makeSnap(id, getCol(colName).get(id));
    },
    async set(data: StoredDoc) {
      getCol(colName).set(id, { ...data });
    },
    async update(updates: StoredDoc) {
      const current = getCol(colName).get(id);
      if (!current) {
        throw new Error(`Missing doc ${colName}/${id}`);
      }
      getCol(colName).set(id, { ...current, ...updates });
    },
  });

  const db = {
    collection(colName: string) {
      return {
        doc(id: string) {
          return makeDocRef(colName, id);
        },
        where(field: string, _op: string, value: unknown) {
          return makeQuery(colName, [[field, value]]);
        },
      };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        async get(target: { __col?: string; __id?: string; get?: () => Promise<unknown> }) {
          if (target.__col && target.__id) {
            return makeSnap(target.__id, getCol(target.__col).get(target.__id));
          }
          if (typeof target.get === 'function') {
            return target.get();
          }
          throw new Error('Unsupported transaction get target');
        },
        set(ref: { __col: string; __id: string }, data: StoredDoc) {
          getCol(ref.__col).set(ref.__id, { ...data });
        },
        update(ref: { __col: string; __id: string }, updates: StoredDoc) {
          const current = getCol(ref.__col).get(ref.__id);
          if (!current) {
            throw new Error(`Missing doc ${ref.__col}/${ref.__id}`);
          }
          getCol(ref.__col).set(ref.__id, { ...current, ...updates });
        },
      };
      return fn(tx);
    },
  };

  return {
    db: db as unknown as Firestore,
    readDoc: (colName: string, id: string) => getCol(colName).get(id),
  };
}

const ALEX_USER: User = {
  id: 'user-alex',
  workosUserId: 'workos_user_alex',
  email: 'alex@example.test',
  displayName: 'Alex Rivera',
  handle: 'alex',
  role: 'admin',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const ALEX_AUTH: AuthContext = {
  userId: ALEX_USER.id,
  ownerUserId: ALEX_USER.id,
  role: ALEX_USER.role,
  actorType: 'human',
  displayName: ALEX_USER.displayName,
  handle: ALEX_USER.handle,
  email: ALEX_USER.email,
  workosUserId: ALEX_USER.workosUserId,
};

const AUTHKIT_DOMAIN = 'https://example-connect.authkit.app';
const MCP_RESOURCE = 'https://app.example.test/mcp';

function workosConfig(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  return readConfig({
    AUTH_MODE: 'workos',
    NODE_ENV: 'test',
    WORKOS_CLIENT_ID: 'client_example_placeholder',
    WORKOS_JWKS_URL: 'https://api.workos.com/sso/jwks/client_default_placeholder',
    WORKOS_ISSUER: 'https://api.workos.com/user_management/client_default_placeholder',
    WORKOS_AUTHKIT_DOMAIN: AUTHKIT_DOMAIN,
    PUBLIC_APP_ORIGIN: 'https://app.example.test',
    ...overrides,
  });
}

describe('workosConnect pure helpers', () => {
  it('validates and normalizes WORKOS_AUTHKIT_DOMAIN and builds URLs', () => {
    expect(parseWorkosAuthkitDomain(undefined)).toBeNull();
    expect(parseWorkosAuthkitDomain('   ')).toBeNull();
    expect(parseWorkosAuthkitDomain('https://example-staging.authkit.app/')).toBe(
      'https://example-staging.authkit.app',
    );
    expect(buildWorkosConnectJwksUrl(AUTHKIT_DOMAIN)).toBe(`${AUTHKIT_DOMAIN}/oauth2/jwks`);
    expect(buildWorkosConnectMetadataUrl(AUTHKIT_DOMAIN)).toBe(
      `${AUTHKIT_DOMAIN}/.well-known/oauth-authorization-server`,
    );
    expect(resolveMcpResourceUri('http://127.0.0.1:5001', null)).toBe('http://127.0.0.1:5001/mcp');
    expect(resolveMcpResourceUri('http://127.0.0.1:5001', 'https://app.example.test/')).toBe(
      MCP_RESOURCE,
    );
  });

  it('produces deterministic owner+client OAuth connection document IDs', () => {
    const id1 = oauthConnectionDocId('user-alex', 'https://chatgpt.com/oauth/client.json');
    const id2 = oauthConnectionDocId('user-alex', 'https://chatgpt.com/oauth/client.json');
    const id3 = oauthConnectionDocId('user-sam', 'https://chatgpt.com/oauth/client.json');
    expect(id1).toMatch(/^conn-oauth-[a-f0-9]{32}$/);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
  });

  it('extracts MCP initialize clientInfo.name and prioritizes naming sources', () => {
    expect(
      extractMcpInitializeClientName({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: '  antigravity  ', version: '1.0' } },
      }),
    ).toBe('antigravity');
    expect(
      extractMcpInitializeClientName([
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } },
      ]),
    ).toBe('codex');
    expect(extractMcpInitializeClientName({ method: 'tools/list', params: {} })).toBeNull();

    expect(
      deriveOauthHarnessPlatformName({
        workosAppName: 'Official App',
        clientInfoName: 'antigravity',
        clientId: 'https://chatgpt.com/oauth/client.json',
      }),
    ).toBe('Official App');
    expect(
      deriveOauthHarnessPlatformName({
        clientInfoName: 'google-antigravity',
        clientId: 'client_dcr_123',
      }),
    ).toBe('Antigravity');
    expect(
      deriveOauthHarnessPlatformName({
        clientInfoName: 'mcp-client',
        clientId: 'https://chatgpt.com/oauth/codex/client.json',
      }),
    ).toBe('Codex');
    expect(
      deriveOauthHarnessPlatformName({
        clientId: 'https://chatgpt.com/oauth/client.json',
      }),
    ).toBe('ChatGPT');
    expect(
      deriveOauthHarnessPlatformName({
        clientId: 'https://muse.meta.com/oauth/client.json',
      }),
    ).toBe('Meta Muse');
    expect(
      deriveOauthHarnessPlatformName({
        clientId: 'https://grok.com/oauth/client.json',
      }),
    ).toBe('GrokBot');
    expect(deriveOauthHarnessPlatformName({ clientId: 'client_dcr_abcdef123456789' })).toBe(
      'OAuth MCP (client_dcr_abcde)',
    );
    expect(formatOauthClientIdHint('https://www.chatgpt.com/oauth/client.json')).toBe(
      'chatgpt.com',
    );
    expect(formatOauthClientIdHint('client_short_123')).toBe('client_short_123');
  });
});

describe('workosConnectClient', () => {
  beforeEach(() => {
    clearMetadataCacheForTests();
  });

  it('caches authorization server metadata and maps upstream errors to 502', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        issuer: AUTHKIT_DOMAIN,
        authorization_endpoint: `${AUTHKIT_DOMAIN}/oauth2/authorize`,
      }),
    });
    let nowMs = 1000;
    const first = await fetchWorkosAuthorizationServerMetadata(AUTHKIT_DOMAIN, {
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      ttlMs: 60_000,
    });
    const second = await fetchWorkosAuthorizationServerMetadata(AUTHKIT_DOMAIN, {
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => nowMs + 10_000,
      ttlMs: 60_000,
    });
    expect(first).toEqual(second);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    nowMs += 61_000;
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(
      fetchWorkosAuthorizationServerMetadata(AUTHKIT_DOMAIN, {
        fetchFn: fetchMock as unknown as typeof fetch,
        now: () => nowMs,
        ttlMs: 60_000,
      }),
    ).rejects.toMatchObject({ statusCode: 502, code: 'OAUTH_METADATA_UNAVAILABLE' });
  });

  it('paginates authorized applications, soft-fails lookup, and handles revoke statuses', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            {
              application: {
                id: 'conn_app_1',
                client_id: 'https://chatgpt.com/oauth/client.json',
                name: 'ChatGPT',
              },
            },
          ],
          list_metadata: { after: 'cursor_2' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            {
              application: {
                id: 'conn_app_2',
                client_id: 'https://antigravity.google/oauth/client.json',
                name: 'Antigravity',
              },
            },
          ],
          list_metadata: { after: null },
        }),
      });

    const apps = await listUserAuthorizedApplications(
      'workos_user_alex',
      'workos_api_key_placeholder',
      fetchMock as unknown as typeof fetch,
    );
    expect(apps).toHaveLength(2);
    expect(apps[1]).toEqual({
      applicationId: 'conn_app_2',
      clientId: 'https://antigravity.google/oauth/client.json',
      name: 'Antigravity',
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failingFetch = vi.fn().mockRejectedValue(new Error('network down'));
    expect(
      await findUserAuthorizedApplicationByClientId(
        'workos_user_alex',
        'client_missing',
        'workos_api_key_placeholder',
        failingFetch as unknown as typeof fetch,
      ),
    ).toBeNull();

    const revokeFetch = vi
      .fn()
      .mockResolvedValueOnce({ status: 204 })
      .mockResolvedValueOnce({ status: 404 })
      .mockResolvedValueOnce({ status: 500 });
    expect(
      await revokeUserAuthorizedApplication(
        'workos_user_alex',
        'conn_app_1',
        'workos_api_key_placeholder',
        revokeFetch as unknown as typeof fetch,
      ),
    ).toBe(true);
    expect(
      await revokeUserAuthorizedApplication(
        'workos_user_alex',
        'conn_app_1',
        'workos_api_key_placeholder',
        revokeFetch as unknown as typeof fetch,
      ),
    ).toBe(true);
    expect(
      await revokeUserAuthorizedApplication(
        'workos_user_alex',
        'conn_app_1',
        'workos_api_key_placeholder',
        revokeFetch as unknown as typeof fetch,
      ),
    ).toBe(false);
    errorSpy.mockRestore();
  });
});

describe('verifyWorkosConnectJwt', () => {
  beforeEach(() => {
    jwtVerifyMock.mockReset();
    createRemoteJWKSetMock.mockClear();
  });

  it('accepts valid WorkOS Connect JWTs with matching issuer and audience', async () => {
    jwtVerifyMock.mockResolvedValue({
      payload: {
        sub: 'workos_user_alex',
        iss: AUTHKIT_DOMAIN,
        aud: MCP_RESOURCE,
        client_id: 'https://antigravity.google/oauth/client.json',
        sid: 'sid_123',
        iat: 1_798_020_000,
        email: 'Alex@Example.Test',
        email_verified: true,
      },
    });

    const identity = await verifyWorkosConnectJwt('jwt-token', MCP_RESOURCE, workosConfig());
    expect(jwtVerifyMock).toHaveBeenCalledWith(
      'jwt-token',
      { kind: 'jwks' },
      { issuer: AUTHKIT_DOMAIN, audience: MCP_RESOURCE },
    );
    expect(identity).toEqual({
      workosUserId: 'workos_user_alex',
      email: 'alex@example.test',
      emailVerified: true,
      clientId: 'https://antigravity.google/oauth/client.json',
      sessionId: 'sid_123',
      issuedAtMs: 1_798_020_000_000,
    });
  });

  it('rejects sub_profile ai_agent, missing client_id, missing/invalid iat, and verifier failures', async () => {
    jwtVerifyMock.mockResolvedValueOnce({
      payload: {
        sub: 'workos_user_alex',
        client_id: 'client_a',
        iat: 1_798_020_000,
        sub_profile: 'ai_agent',
      },
    });
    await expect(
      verifyWorkosConnectJwt('jwt-token', MCP_RESOURCE, workosConfig()),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });

    jwtVerifyMock.mockResolvedValueOnce({
      payload: { sub: 'workos_user_alex', iat: 1_798_020_000 },
    });
    await expect(
      verifyWorkosConnectJwt('jwt-token', MCP_RESOURCE, workosConfig()),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });

    jwtVerifyMock.mockResolvedValueOnce({
      payload: { sub: 'workos_user_alex', client_id: 'client_a' },
    });
    await expect(
      verifyWorkosConnectJwt('jwt-token', MCP_RESOURCE, workosConfig()),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });

    jwtVerifyMock.mockResolvedValueOnce({
      payload: { sub: 'workos_user_alex', client_id: 'client_a', iat: Number.NaN },
    });
    await expect(
      verifyWorkosConnectJwt('jwt-token', MCP_RESOURCE, workosConfig()),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });

    jwtVerifyMock.mockRejectedValueOnce(new Error('aud mismatch'));
    await expect(
      verifyWorkosConnectJwt('jwt-token', MCP_RESOURCE, workosConfig()),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });
  });

  it('verifies emulator Connect JWTs strictly against issuer and expected audience', async () => {
    const actualJose = await vi.importActual<typeof import('jose')>('jose');
    jwtVerifyMock.mockImplementation(actualJose.jwtVerify);
    const emuConfig = readConfig({ AUTH_MODE: 'emulator', NODE_ENV: 'test' });
    const token = await signEmulatorMcpOauthToken(
      {
        sub: 'workos_emu_alex',
        email: 'alex@example.test',
        clientId: 'client_mcp_harness',
        sid: 'sid_emu_1',
        audience: 'http://127.0.0.1:5001/mcp',
      },
      emuConfig,
    );
    const ok = await verifyWorkosConnectJwt(token, 'http://127.0.0.1:5001/mcp', emuConfig);
    expect(ok.clientId).toBe('client_mcp_harness');
    expect(ok.sessionId).toBe('sid_emu_1');
    expect(Number.isFinite(ok.issuedAtMs)).toBe(true);
    expect(ok.issuedAtMs).toBeGreaterThan(0);
    expect(EMULATOR_MCP_OAUTH_ISSUER).toMatch(/^https:\/\//);

    await expect(
      verifyWorkosConnectJwt(token, 'http://127.0.0.1:9999/mcp', emuConfig),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });
  });
});

describe('OAuth connection lifecycle (auto-create, naming, disconnect, re-enable)', () => {
  it('auto-creates, upgrades name from clientInfo, protects manual edits, throttles lastUsedAt, and handles revocation/reactivation', async () => {
    const fake = createFakeFirestore({
      users: { [ALEX_USER.id]: { ...ALEX_USER } },
    });
    let nowMs = Date.parse('2026-12-23T10:00:00.000Z');
    const now = () => new Date(nowMs);
    const clientId = 'client_dcr_harness_01';

    const sid1IssuedAtMs = nowMs;

    // 1. First request without clientInfo.name uses shortened fallback
    const created = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_1',
      issuedAtMs: sid1IssuedAtMs,
      config: { workosApiKey: null },
      now,
    });
    expect(created.authType).toBe('oauth');
    expect(created.platform).toBe('OAuth MCP (client_dcr_harne)');
    expect(created.lastUsedAt).toBe('2026-12-23T10:00:00.000Z');

    // 2. Second request within 5 min without clientInfo change does not advance lastUsedAt
    nowMs += 60_000;
    const throttled = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_1',
      issuedAtMs: sid1IssuedAtMs,
      config: { workosApiKey: null },
      now,
    });
    expect(throttled.lastUsedAt).toBe('2026-12-23T10:00:00.000Z');

    // 3. Initialize request with clientInfo.name upgrades platform name
    nowMs += 60_000;
    const upgraded = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_1',
      issuedAtMs: sid1IssuedAtMs,
      clientInfoName: 'antigravity',
      config: { workosApiKey: null },
      now,
    });
    expect(upgraded.platform).toBe('Antigravity');

    // 4. After 5 minutes, lastUsedAt updates
    nowMs += LAST_USED_THROTTLE_MS + 1000;
    const touched = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_1',
      issuedAtMs: sid1IssuedAtMs,
      config: { workosApiKey: null },
      now,
    });
    expect(touched.lastUsedAt).toBe(new Date(nowMs).toISOString());

    // 5. User renames platform + sets defaultAgentName + handle -> clientInfo must not overwrite
    await updateAgentConnectionHandler(
      ALEX_AUTH,
      created.id,
      { platform: 'My Antigravity', defaultAgentName: 'Planner', handle: '@planner' },
      { db: fake.db, now },
    );
    const preserved = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_1',
      issuedAtMs: sid1IssuedAtMs,
      clientInfoName: 'antigravity-v2',
      config: { workosApiKey: null },
      now,
    });
    expect(preserved.platform).toBe('My Antigravity');
    expect(preserved.defaultAgentName).toBe('Planner');
    expect(preserved.handle).toBe('planner');

    // 6. Rotate is rejected on OAuth connections
    await expect(
      rotateAgentConnectionHandler(ALEX_AUTH, created.id, { db: fake.db, now }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'NOT_API_KEY_CONNECTION' });

    // 7. Local disconnect records sid_1 in revokedSids and revokedAt, and rejects immediately
    nowMs += 5_000;
    const disconnected = await revokeAgentConnectionHandler(ALEX_AUTH, created.id, {
      db: fake.db,
      config: { workosApiKey: null },
      now,
    });
    expect(disconnected.connection.revoked).toBe(true);
    expect(disconnected.connection.revokedUpstream).toBe(false);
    expect('revokedAt' in disconnected.connection).toBe(false);
    expect(fake.readDoc('agentConnections', created.id)?.revokedAt).toBe(
      new Date(nowMs).toISOString(),
    );

    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_1',
        issuedAtMs: sid1IssuedAtMs,
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    // 8. Re-enable clears revokedAt and restores access when not revoked upstream
    const reenabled = await reenableAgentConnectionHandler(ALEX_AUTH, created.id, { db: fake.db });
    expect(reenabled.connection.revoked).toBe(false);
    expect(fake.readDoc('agentConnections', created.id)?.revokedAt).toBeNull();
    const afterReenable = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_1',
      issuedAtMs: sid1IssuedAtMs,
      config: { workosApiKey: null },
      now,
    });
    expect(afterReenable.platform).toBe('My Antigravity');

    // 9. Disconnect with WORKOS_API_KEY revokes upstream and blocks local re-enable
    nowMs += 5_000;
    const findWorkosAppFn = vi.fn().mockResolvedValue({
      applicationId: 'conn_app_xyz',
      clientId,
      name: 'Antigravity',
    });
    const revokeWorkosAppFn = vi.fn().mockResolvedValue(true);
    const upstreamRevoked = await revokeAgentConnectionHandler(ALEX_AUTH, created.id, {
      db: fake.db,
      config: { workosApiKey: 'workos_api_key_placeholder' },
      findWorkosAppFn,
      revokeWorkosAppFn,
      now,
    });
    expect(findWorkosAppFn).toHaveBeenCalledTimes(1);
    expect(revokeWorkosAppFn).toHaveBeenCalledWith(
      ALEX_USER.workosUserId,
      'conn_app_xyz',
      'workos_api_key_placeholder',
    );
    expect(upstreamRevoked.connection.revokedUpstream).toBe(true);

    await expect(
      reenableAgentConnectionHandler(ALEX_AUTH, created.id, { db: fake.db }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'REVOKED_UPSTREAM' });

    // 10. Fresh consent sid issued strictly after revokedAt auto-reactivates preserving custom fields; old sid stays blocked
    nowMs += 2_000;
    const sid2IssuedAtMs = nowMs;
    const reactivated = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_2',
      issuedAtMs: sid2IssuedAtMs,
      config: { workosApiKey: null },
      now,
    });
    expect(reactivated.revoked).toBe(false);
    expect(reactivated.revokedUpstream).toBe(false);
    expect(reactivated.platform).toBe('My Antigravity');
    expect(reactivated.defaultAgentName).toBe('Planner');
    expect(reactivated.handle).toBe('planner');

    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_1',
        issuedAtMs: sid1IssuedAtMs,
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });
  });

  it('rejects re-enable on api_key connections and when handle conflicts', async () => {
    const fake = createFakeFirestore({
      users: {
        [ALEX_USER.id]: { ...ALEX_USER },
      },
      agentConnections: {
        'conn-api-1': {
          id: 'conn-api-1',
          ownerUserId: ALEX_USER.id,
          platform: 'Bot',
          authType: 'api_key',
          keyPrefix: 'ak_abcd1234',
          revoked: true,
          createdAt: '2026-12-23T10:00:00.000Z',
        },
        'conn-oauth-1': {
          id: 'conn-oauth-1',
          ownerUserId: ALEX_USER.id,
          platform: 'Claude',
          handle: 'claude',
          authType: 'oauth',
          keyPrefix: null,
          oauthClientId: 'https://claude.ai/oauth/client.json',
          oauthSessionId: 'sid_c1',
          revokedSids: ['sid_c1'],
          revoked: true,
          revokedUpstream: false,
          createdAt: '2026-12-23T10:00:00.000Z',
        },
        'conn-api-2': {
          id: 'conn-api-2',
          ownerUserId: ALEX_USER.id,
          platform: 'Replacement',
          handle: 'claude',
          authType: 'api_key',
          keyPrefix: 'ak_efgh5678',
          revoked: false,
          createdAt: '2026-12-23T10:05:00.000Z',
        },
      },
    });

    await expect(
      reenableAgentConnectionHandler(ALEX_AUTH, 'conn-api-1', { db: fake.db }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'NOT_OAUTH_CONNECTION' });

    await expect(
      reenableAgentConnectionHandler(ALEX_AUTH, 'conn-oauth-1', { db: fake.db }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'HANDLE_IN_USE' });
  });

  it('skips Firestore transactions on steady-state throttled and revoked OAuth checks', async () => {
    const fake = createFakeFirestore({
      users: { [ALEX_USER.id]: { ...ALEX_USER } },
    });
    const txSpy = vi.spyOn(fake.db, 'runTransaction');
    let nowMs = Date.parse('2026-12-23T10:00:00.000Z');
    const now = () => new Date(nowMs);
    const clientId = 'client_fast_path_01';

    const activeIssuedAtMs = nowMs;
    await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_active',
      issuedAtMs: activeIssuedAtMs,
      config: { workosApiKey: null },
      now,
    });
    expect(txSpy).toHaveBeenCalledTimes(1);

    txSpy.mockClear();
    nowMs += 60_000;
    const steady = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_active',
      issuedAtMs: activeIssuedAtMs,
      config: { workosApiKey: null },
      now,
    });
    expect(steady.lastUsedAt).toBe('2026-12-23T10:00:00.000Z');
    expect(txSpy).not.toHaveBeenCalled();

    await revokeAgentConnectionHandler(ALEX_AUTH, steady.id, {
      db: fake.db,
      config: { workosApiKey: null },
      now,
    });
    txSpy.mockClear();

    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_active',
        issuedAtMs: activeIssuedAtMs,
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });
    expect(txSpy).not.toHaveBeenCalled();
  });

  it('rejects prior multi-session tokens after revocation and only reactivates when iat > revokedAt', async () => {
    const fake = createFakeFirestore({
      users: { [ALEX_USER.id]: { ...ALEX_USER } },
    });
    let nowMs = Date.parse('2026-12-23T10:00:00.000Z');
    const now = () => new Date(nowMs);
    const clientId = 'client_multisession_01';

    // 1. Session 1 connects at T0
    const sidOldIssuedAtMs = nowMs;
    const conn = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_old_1',
      issuedAtMs: sidOldIssuedAtMs,
      config: { workosApiKey: null },
      now,
    });

    // 2. Session 2 overwrites oauthSessionId at T1
    nowMs = Date.parse('2026-12-23T10:01:00.000Z');
    const sidNewIssuedAtMs = nowMs;
    await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_new_2',
      issuedAtMs: sidNewIssuedAtMs,
      config: { workosApiKey: null },
      now,
    });

    // 3. Human revokes connection at T2 (with sub-second precision)
    nowMs = Date.parse('2026-12-23T10:02:00.400Z');
    await revokeAgentConnectionHandler(ALEX_AUTH, conn.id, {
      db: fake.db,
      config: { workosApiKey: null },
      now,
    });

    // 4. Both sid_new_2 and sid_old_1 are rejected with 401 CONNECTION_REVOKED
    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_new_2',
        issuedAtMs: sidNewIssuedAtMs,
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_old_1',
        issuedAtMs: sidOldIssuedAtMs,
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    // 5. Same-second token (iat truncated to 10:02:00.000Z <= 10:02:00.400Z) and missing issuedAtMs are also rejected
    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_same_second',
        issuedAtMs: Date.parse('2026-12-23T10:02:00.000Z'),
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_missing_iat',
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    // Connection must still be revoked
    expect(fake.readDoc('agentConnections', conn.id)?.revoked).toBe(true);

    // 6. Fresh consent token issued strictly after revokedAt (10:02:01.000Z > 10:02:00.400Z) auto-reactivates
    nowMs = Date.parse('2026-12-23T10:02:01.000Z');
    const sidFreshIssuedAtMs = nowMs;
    const reactivated = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_fresh_3',
      issuedAtMs: sidFreshIssuedAtMs,
      config: { workosApiKey: null },
      now,
    });
    expect(reactivated.revoked).toBe(false);
    expect(reactivated.revokedUpstream).toBe(false);
    expect('revokedAt' in reactivated).toBe(false);

    // 7. Even after reactivation, pre-revocation sid_old_1 remains rejected on steady-state checks
    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_old_1',
        issuedAtMs: sidOldIssuedAtMs,
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    // stripInternalAgentConnectionFields omits revokedAt
    expect(
      stripInternalAgentConnectionFields({ id: 'c1', revokedAt: '2026-12-23T10:02:00.400Z' }),
    ).toEqual({
      id: 'c1',
    });
  });

  it('blocks prior-session replay end-to-end through createMcpAuthMiddleware after revocation', async () => {
    const actualJose = await vi.importActual<typeof import('jose')>('jose');
    jwtVerifyMock.mockImplementation(actualJose.jwtVerify);

    const fake = createFakeFirestore({
      users: { [ALEX_USER.id]: { ...ALEX_USER } },
    });
    const emuConfig = readConfig({ AUTH_MODE: 'emulator', NODE_ENV: 'test' });
    const audience = 'http://127.0.0.1:5001/mcp';
    const clientId = 'client_middleware_replay_01';

    const nowSec = Math.floor(Date.now() / 1000);
    const jwtSidOld = await signEmulatorMcpOauthToken(
      {
        sub: ALEX_USER.workosUserId!,
        email: ALEX_USER.email,
        clientId,
        sid: 'sid_old_1',
        audience,
        issuedAt: nowSec - 120,
      },
      emuConfig,
    );
    const jwtSidNew = await signEmulatorMcpOauthToken(
      {
        sub: ALEX_USER.workosUserId!,
        email: ALEX_USER.email,
        clientId,
        sid: 'sid_new_2',
        audience,
        issuedAt: nowSec - 60,
      },
      emuConfig,
    );
    const jwtSidFresh = await signEmulatorMcpOauthToken(
      {
        sub: ALEX_USER.workosUserId!,
        email: ALEX_USER.email,
        clientId,
        sid: 'sid_fresh_3',
        audience,
        issuedAt: nowSec + 5,
      },
      emuConfig,
    );

    const middleware = createMcpAuthMiddleware({
      getConfigFn: () => emuConfig,
      getDbFn: () => fake.db,
    });

    const runMiddleware = (token: string) => {
      const req = {
        protocol: 'http',
        body: {},
        header: (name: string) => {
          const lower = name.toLowerCase();
          if (lower === 'authorization') return `Bearer ${token}`;
          if (lower === 'host') return '127.0.0.1:5001';
          return undefined;
        },
        auth: undefined as AuthContext | undefined,
      };
      return new Promise<{ err: unknown; auth: AuthContext | undefined }>((resolve) => {
        middleware(req as never, {} as never, (err?: unknown) => resolve({ err, auth: req.auth }));
      });
    };

    const first = await runMiddleware(jwtSidOld);
    expect(first.err).toBeUndefined();
    const connectionId = first.auth?.connectionId;
    expect(connectionId).toBeTruthy();

    const second = await runMiddleware(jwtSidNew);
    expect(second.err).toBeUndefined();

    await revokeAgentConnectionHandler(ALEX_AUTH, connectionId!, {
      db: fake.db,
      config: { workosApiKey: null },
      now: () => new Date(nowSec * 1000),
    });

    const replayOld = await runMiddleware(jwtSidOld);
    expect(replayOld.err).toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });
    expect(fake.readDoc('agentConnections', connectionId!)?.revoked).toBe(true);

    const replayNew = await runMiddleware(jwtSidNew);
    expect(replayNew.err).toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    const fresh = await runMiddleware(jwtSidFresh);
    expect(fresh.err).toBeUndefined();
    expect(fake.readDoc('agentConnections', connectionId!)?.revoked).toBe(false);
  });

  it('preserves backward compatibility for legacy revoked records lacking revokedAt', async () => {
    const clientId = 'client_legacy_revoked';
    const docId = oauthConnectionDocId(ALEX_USER.id, clientId);
    const fake = createFakeFirestore({
      users: { [ALEX_USER.id]: { ...ALEX_USER } },
      agentConnections: {
        [docId]: {
          id: docId,
          ownerUserId: ALEX_USER.id,
          platform: 'Legacy Harness',
          defaultAgentName: null,
          handle: null,
          authType: 'oauth',
          keyPrefix: null,
          oauthClientId: clientId,
          oauthApplicationId: null,
          oauthSessionId: 'sid_legacy_1',
          revokedSids: ['sid_legacy_1'],
          lastUsedAt: '2026-12-23T10:00:00.000Z',
          revokedUpstream: false,
          revoked: true,
          rotatedAt: null,
          createdAt: '2026-12-23T10:00:00.000Z',
        },
      },
    });
    const now = () => new Date('2026-12-23T10:05:00.000Z');

    // Revoked sid still blocked
    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_legacy_1',
        issuedAtMs: Date.parse('2026-12-23T10:05:00.000Z'),
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    // Missing issuedAtMs blocked even when revokedAt is absent
    await expect(
      resolveOrCreateOAuthConnection({
        db: fake.db,
        user: ALEX_USER,
        clientId,
        sessionId: 'sid_legacy_2',
        config: { workosApiKey: null },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    // Fresh consent sid with valid issuedAtMs can reactivate legacy record
    const reactivated = await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_legacy_2',
      issuedAtMs: Date.parse('2026-12-23T10:05:00.000Z'),
      config: { workosApiKey: null },
      now,
    });
    expect(reactivated.revoked).toBe(false);
  });
});

describe('MCP discovery routes', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearMetadataCacheForTests();
  });

  it('points protected resource metadata to WORKOS_AUTHKIT_DOMAIN and proxies oauth-authorization-server', async () => {
    const mockMetadata = {
      issuer: AUTHKIT_DOMAIN,
      authorization_endpoint: `${AUTHKIT_DOMAIN}/oauth2/authorize`,
      token_endpoint: `${AUTHKIT_DOMAIN}/oauth2/token`,
      registration_endpoint: `${AUTHKIT_DOMAIN}/oauth2/register`,
      client_id_metadata_document_supported: true,
    };
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => mockMetadata,
    }) as unknown as typeof fetch;

    const app = createApp(workosConfig());
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const prmRes = await originalFetch(
        `http://127.0.0.1:${port}/.well-known/oauth-protected-resource`,
      );
      expect(prmRes.status).toBe(200);
      expect(await prmRes.json()).toEqual({
        resource: MCP_RESOURCE,
        authorization_servers: [AUTHKIT_DOMAIN],
        bearer_methods_supported: ['header'],
        scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
      });

      const asRes = await originalFetch(
        `http://127.0.0.1:${port}/.well-known/oauth-authorization-server`,
      );
      expect(asRes.status).toBe(200);
      expect(asRes.headers.get('cache-control')).toContain('no-store');
      expect(await asRes.json()).toEqual(mockMetadata);

      const unauthMcpRes = await originalFetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      expect(unauthMcpRes.status).toBe(401);
      expect(unauthMcpRes.headers.get('www-authenticate')).toBe(
        'Bearer resource_metadata="https://app.example.test/.well-known/oauth-protected-resource"',
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});

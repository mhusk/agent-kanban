import crypto from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@agent-kanban/shared';
import { DEFAULT_AUTH_CACHE_TTL_MS, readConfig, type AppConfig } from '../config.js';
import {
  createAgentConnectionHandler,
  reenableAgentConnectionHandler,
  revokeAgentConnectionHandler,
  rotateAgentConnectionHandler,
  updateAgentConnectionHandler,
} from '../handlers/agentConnections.js';
import * as apiKeysLib from '../lib/apiKeys.js';
import {
  EMULATOR_JWT_AUDIENCE,
  EMULATOR_JWT_ISSUER,
  signEmulatorMcpOauthToken,
  signEmulatorToken,
} from '../lib/emulatorAuth.js';
import {
  authenticateApiKey,
  BoundedTtlLruCache,
  createAuthMiddleware,
  createMcpAuthMiddleware,
  resetAuthCacheForTests,
  resolveAllowlistedUser,
} from '../middleware/auth.js';
import {
  LAST_USED_THROTTLE_MS,
  resolveOrCreateOAuthConnection,
} from '../services/oauthConnections.js';
import type { AuthContext } from '../types/express.js';

interface StoredDoc {
  [key: string]: unknown;
}

interface FirestoreReadCounts {
  usersQuery: number;
  usersGet: number;
  agentConnectionsQuery: number;
  agentConnectionsGet: number;
  transactions: number;
}

function createCountingFakeFirestore(initial: Record<string, Record<string, StoredDoc>> = {}) {
  const collections = new Map<string, Map<string, StoredDoc>>();
  for (const [col, docs] of Object.entries(initial)) {
    const map = new Map<string, StoredDoc>();
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, { ...data });
    }
    collections.set(col, map);
  }

  const counts: FirestoreReadCounts = {
    usersQuery: 0,
    usersGet: 0,
    agentConnectionsQuery: 0,
    agentConnectionsGet: 0,
    transactions: 0,
  };

  const resetCounts = () => {
    counts.usersQuery = 0;
    counts.usersGet = 0;
    counts.agentConnectionsQuery = 0;
    counts.agentConnectionsGet = 0;
    counts.transactions = 0;
  };

  const getCol = (name: string) => {
    let map = collections.get(name);
    if (!map) {
      map = new Map();
      collections.set(name, map);
    }
    return map;
  };

  const makeDocRef = (colName: string, id: string) => ({
    __col: colName,
    __id: id,
    async get() {
      if (colName === 'users') counts.usersGet += 1;
      if (colName === 'agentConnections') counts.agentConnectionsGet += 1;
      const data = getCol(colName).get(id);
      return {
        id,
        exists: data !== undefined,
        data: () => (data ? { ...data } : undefined),
      };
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

  const makeSnap = (colName: string, id: string, data: StoredDoc | undefined) => ({
    id,
    ref: makeDocRef(colName, id),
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
      if (colName === 'users') counts.usersQuery += 1;
      if (colName === 'agentConnections') counts.agentConnectionsQuery += 1;
      const docs = [...getCol(colName).entries()]
        .filter(([, data]) => filters.every(([field, value]) => data[field] === value))
        .slice(0, limitCount ?? Infinity)
        .map(([id, data]) => makeSnap(colName, id, data));
      return {
        docs,
        empty: docs.length === 0,
      };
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
      counts.transactions += 1;
      const tx = {
        async get(target: { __col?: string; __id?: string; get?: () => Promise<unknown> }) {
          if (target.__col && target.__id) {
            if (target.__col === 'users') counts.usersGet += 1;
            if (target.__col === 'agentConnections') counts.agentConnectionsGet += 1;
            return makeSnap(target.__col, target.__id, getCol(target.__col).get(target.__id));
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
    counts,
    resetCounts,
    totalAuthReads: () =>
      counts.usersQuery +
      counts.usersGet +
      counts.agentConnectionsQuery +
      counts.agentConnectionsGet,
    setDoc: (colName: string, id: string, data: StoredDoc) => getCol(colName).set(id, { ...data }),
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

const SAM_USER: User = {
  id: 'user-sam',
  workosUserId: 'workos_user_sam',
  email: 'sam@example.test',
  displayName: 'Sam Rivera',
  handle: 'sam',
  role: 'member',
  createdAt: '2026-01-02T00:00:00.000Z',
};

const JORDAN_USER: User = {
  id: 'user-jordan',
  workosUserId: 'workos_user_jordan',
  email: 'jordan@example.test',
  displayName: 'Jordan Rivera',
  handle: 'jordan',
  role: 'member',
  createdAt: '2026-01-03T00:00:00.000Z',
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

function makeEmulatorConfig(overrides: NodeJS.ProcessEnv = {}): AppConfig {
  return readConfig({
    AUTH_MODE: 'emulator',
    NODE_ENV: 'test',
    ...overrides,
  });
}

function invokeMiddleware(
  middleware: ReturnType<typeof createAuthMiddleware>,
  options: {
    token: string;
    body?: unknown;
    agentName?: string;
    host?: string;
  },
): Promise<{ err: unknown; auth: AuthContext | undefined }> {
  const req = {
    protocol: 'http',
    body: options.body ?? {},
    header: (name: string) => {
      const lower = name.toLowerCase();
      if (lower === 'authorization') return `Bearer ${options.token}`;
      if (lower === 'x-agent-name') return options.agentName;
      if (lower === 'host') return options.host ?? '127.0.0.1:5001';
      return undefined;
    },
    auth: undefined as AuthContext | undefined,
  };
  return new Promise((resolve) => {
    middleware(req as never, {} as never, (err?: unknown) => resolve({ err, auth: req.auth }));
  });
}

describe('BoundedTtlLruCache & config', () => {
  it('expires entries at TTL boundary and evicts least-recently-used entries at capacity', () => {
    const cache = new BoundedTtlLruCache<string, string>(2, 60_000);
    const t0 = 1_000_000;

    cache.set('a', 'A', t0);
    cache.set('b', 'B', t0);
    expect(cache.size).toBe(2);

    // Promote 'a' to MRU so 'b' becomes LRU
    expect(cache.get('a', t0 + 1_000)).toBe('A');

    // Adding 'c' evicts 'b'
    cache.set('c', 'C', t0 + 1_000);
    expect(cache.size).toBe(2);
    expect(cache.get('b', t0 + 1_000)).toBeUndefined();
    expect(cache.get('a', t0 + 59_999)).toBe('A');
    expect(cache.get('c', t0 + 60_000)).toBe('C');

    // 'a' expires at t0 + 60_000
    expect(cache.get('a', t0 + 60_000)).toBeUndefined();
    expect(cache.size).toBe(1);
  });

  it('parses AUTH_CACHE_TTL_MS config with 60s default and widens LAST_USED_THROTTLE_MS to 15m', () => {
    expect(DEFAULT_AUTH_CACHE_TTL_MS).toBe(60_000);
    expect(LAST_USED_THROTTLE_MS).toBe(15 * 60 * 1000);
    expect(makeEmulatorConfig().authCacheTtlMs).toBe(60_000);
    expect(makeEmulatorConfig({ AUTH_CACHE_TTL_MS: '0' }).authCacheTtlMs).toBe(0);
    expect(makeEmulatorConfig({ AUTH_CACHE_TTL_MS: '30000' }).authCacheTtlMs).toBe(30_000);
    expect(readConfig({ FUNCTIONS_EMULATOR: 'true' }).authCacheTtlMs).toBe(0);
    expect(
      readConfig({ FUNCTIONS_EMULATOR: 'true', AUTH_CACHE_TTL_MS: '60000' }).authCacheTtlMs,
    ).toBe(60_000);
    expect(() => makeEmulatorConfig({ AUTH_CACHE_TTL_MS: '-1' })).toThrow(
      /Invalid AUTH_CACHE_TTL_MS/,
    );
  });
});

describe('In-process auth cache across JWT, API key, and WorkOS Connect OAuth paths', () => {
  beforeEach(() => {
    resetAuthCacheForTests();
  });

  afterEach(() => {
    resetAuthCacheForTests();
    vi.restoreAllMocks();
  });

  it('caches verified Users for web JWT requests, enforces TTL/LRU, preserves verifyJwt, and never caches failures', async () => {
    let nowMs = Date.parse('2026-12-28T10:00:00.000Z');
    resetAuthCacheForTests({ ttlMs: 60_000, maxEntries: 2, now: () => nowMs });

    const fake = createCountingFakeFirestore({
      users: {
        [ALEX_USER.id]: { ...ALEX_USER },
        [SAM_USER.id]: { ...SAM_USER },
        [JORDAN_USER.id]: { ...JORDAN_USER },
      },
    });
    const config = makeEmulatorConfig();
    const middleware = createAuthMiddleware({
      getConfigFn: () => config,
      getDbFn: () => fake.db,
    });

    const alexToken = await signEmulatorToken(
      { sub: ALEX_USER.workosUserId!, email: ALEX_USER.email },
      config,
    );

    // 1. Warm-up request reads Firestore once
    const first = await invokeMiddleware(middleware, { token: alexToken });
    expect(first.err).toBeUndefined();
    expect(first.auth?.userId).toBe(ALEX_USER.id);
    expect(fake.totalAuthReads()).toBe(1);

    // 2. Repeated request within 60s uses cache (0 Firestore reads)
    fake.resetCounts();
    nowMs += 30_000;
    const second = await invokeMiddleware(middleware, { token: alexToken });
    expect(second.err).toBeUndefined();
    expect(second.auth?.userId).toBe(ALEX_USER.id);
    expect(fake.totalAuthReads()).toBe(0);

    // 3. Forged JWT claiming the same cached sub is still rejected by verifyJwt
    const rogueKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forgedToken = await new SignJWT({ email: ALEX_USER.email, email_verified: true })
      .setProtectedHeader({ alg: 'RS256' })
      .setSubject(ALEX_USER.workosUserId!)
      .setIssuer(EMULATOR_JWT_ISSUER)
      .setAudience(EMULATOR_JWT_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(rogueKeys.privateKey);
    const forgedRes = await invokeMiddleware(middleware, { token: forgedToken });
    expect(forgedRes.err).toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });

    // 4. After TTL expires, next request queries Firestore again
    nowMs += 30_000;
    const afterExpiry = await invokeMiddleware(middleware, { token: alexToken });
    expect(afterExpiry.err).toBeUndefined();
    expect(fake.totalAuthReads()).toBe(1);

    // 5. LRU eviction at maxEntries=2: load Sam, then Jordan -> Alex (LRU) is evicted
    fake.resetCounts();
    await resolveAllowlistedUser(
      { workosUserId: SAM_USER.workosUserId!, email: SAM_USER.email, emailVerified: true },
      fake.db,
    );
    await resolveAllowlistedUser(
      { workosUserId: JORDAN_USER.workosUserId!, email: JORDAN_USER.email, emailVerified: true },
      fake.db,
    );
    expect(fake.totalAuthReads()).toBe(2);

    fake.resetCounts();
    await resolveAllowlistedUser(
      { workosUserId: ALEX_USER.workosUserId!, email: ALEX_USER.email, emailVerified: true },
      fake.db,
    );
    expect(fake.totalAuthReads()).toBe(1);

    // 6. Positive-only caching: unallowlisted user is not cached; adding them works immediately
    const newcomerIdentity = {
      workosUserId: 'workos_newcomer',
      email: 'newcomer@example.test',
      emailVerified: true,
    };
    await expect(resolveAllowlistedUser(newcomerIdentity, fake.db)).rejects.toMatchObject({
      statusCode: 403,
      code: 'USER_NOT_ALLOWLISTED',
    });
    fake.setDoc('users', 'user-newcomer', {
      id: 'user-newcomer',
      workosUserId: 'workos_newcomer',
      email: 'newcomer@example.test',
      displayName: 'Newcomer',
      handle: 'newcomer',
      role: 'member',
      createdAt: '2026-12-28T10:00:00.000Z',
    });
    const newcomer = await resolveAllowlistedUser(newcomerIdentity, fake.db);
    expect(newcomer.id).toBe('user-newcomer');
  });

  it('caches API key auth with 0 reads on repeat calls, keeps constantTimeEqualHex, and evicts on update/rotate/revoke', async () => {
    let nowMs = Date.parse('2026-12-28T10:00:00.000Z');
    resetAuthCacheForTests({ ttlMs: 60_000, maxEntries: 500, now: () => nowMs });

    const fake = createCountingFakeFirestore({
      users: { [ALEX_USER.id]: { ...ALEX_USER } },
    });
    const config = makeEmulatorConfig();
    const mcpMiddleware = createMcpAuthMiddleware({
      getConfigFn: () => config,
      getDbFn: () => fake.db,
    });

    const created = await createAgentConnectionHandler(
      ALEX_AUTH,
      { platform: 'Automation Bot', defaultAgentName: 'Default Bot' },
      { db: fake.db, now: () => new Date(nowMs) },
    );
    const apiKey = created.apiKey;
    const connId = created.connection.id;

    // 1. Unknown API key is not cached
    const unknownKey = ['ak', 'deadbeef', 'a'.repeat(43)].join('_');
    await expect(authenticateApiKey(unknownKey, undefined, fake.db)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_API_KEY',
    });

    // 2. Warm-up call reads agentConnections + users (2 reads)
    fake.resetCounts();
    const constantTimeSpy = vi.spyOn(apiKeysLib, 'constantTimeEqualHex');
    const warm = await invokeMiddleware(mcpMiddleware, {
      token: apiKey,
      body: { jsonrpc: '2.0', id: 1, method: 'initialize' },
    });
    expect(warm.err).toBeUndefined();
    expect(warm.auth?.platform).toBe('Automation Bot');
    expect(warm.auth?.agentName).toBe('Default Bot');
    expect(fake.totalAuthReads()).toBe(2);
    expect(constantTimeSpy).toHaveBeenCalledTimes(1);

    // 3. Repeated calls within 60s perform 0 Firestore reads, keep constantTimeEqualHex, and honor X-Agent-Name
    fake.resetCounts();
    constantTimeSpy.mockClear();
    nowMs += 10_000;
    const cachedHit = await invokeMiddleware(mcpMiddleware, {
      token: apiKey,
      agentName: 'Chief of Staff',
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    expect(cachedHit.err).toBeUndefined();
    expect(cachedHit.auth?.agentName).toBe('Chief of Staff');
    expect(fake.totalAuthReads()).toBe(0);
    expect(constantTimeSpy).toHaveBeenCalledTimes(1);

    // 4. updateAgentConnectionHandler evicts cache immediately
    await updateAgentConnectionHandler(
      ALEX_AUTH,
      connId,
      { platform: 'Renamed Bot', defaultAgentName: 'Planner Bot' },
      { db: fake.db, now: () => new Date(nowMs) },
    );
    fake.resetCounts();
    const afterUpdate = await invokeMiddleware(mcpMiddleware, { token: apiKey });
    expect(afterUpdate.err).toBeUndefined();
    expect(afterUpdate.auth?.platform).toBe('Renamed Bot');
    expect(afterUpdate.auth?.agentName).toBe('Planner Bot');
    expect(fake.counts.agentConnectionsQuery).toBe(1);
    expect(fake.counts.usersGet).toBe(0); // owner user still cached

    // 5. rotateAgentConnectionHandler evicts old key immediately; new key works right away
    const rotated = await rotateAgentConnectionHandler(ALEX_AUTH, connId, {
      db: fake.db,
      now: () => new Date(nowMs),
    });
    const oldKeyRes = await invokeMiddleware(mcpMiddleware, { token: apiKey });
    expect(oldKeyRes.err).toMatchObject({ statusCode: 401, code: 'INVALID_API_KEY' });

    const newKeyRes = await invokeMiddleware(mcpMiddleware, { token: rotated.apiKey });
    expect(newKeyRes.err).toBeUndefined();
    expect(newKeyRes.auth?.connectionId).toBe(connId);

    // 6. revokeAgentConnectionHandler evicts key immediately; revoked key is rejected & not cached
    await revokeAgentConnectionHandler(ALEX_AUTH, connId, {
      db: fake.db,
      config: { workosApiKey: null },
      now: () => new Date(nowMs),
    });
    const revokedRes = await invokeMiddleware(mcpMiddleware, { token: rotated.apiKey });
    expect(revokedRes.err).toMatchObject({ statusCode: 401, code: 'INVALID_API_KEY' });
  });

  it('caches WorkOS Connect OAuth auth, bypasses on sessionId/clientInfoName/15m throttle, and evicts on mutations', async () => {
    // Use a real current timestamp so jose JWT `exp` validation passes.
    let nowMs = Date.now();
    resetAuthCacheForTests({ ttlMs: 60_000, maxEntries: 500, now: () => nowMs });

    const fake = createCountingFakeFirestore({
      users: { [ALEX_USER.id]: { ...ALEX_USER } },
    });
    const config = makeEmulatorConfig();
    const audience = 'http://127.0.0.1:5001/mcp';
    const clientId = 'client_cache_test_01';

    const mcpMiddleware = createMcpAuthMiddleware({
      getConfigFn: () => config,
      getDbFn: () => fake.db,
    });

    const makeOAuthToken = (sid: string, issuedAtMs: number) =>
      signEmulatorMcpOauthToken(
        {
          sub: ALEX_USER.workosUserId!,
          email: ALEX_USER.email,
          clientId,
          sid,
          audience,
          issuedAt: Math.floor(issuedAtMs / 1000),
          expiresIn: '2h',
        },
        config,
      );

    const tokenSid1 = await makeOAuthToken('sid_1', nowMs);

    // 1. Warm-up call creates OAuth connection and caches user + connection
    const warm = await invokeMiddleware(mcpMiddleware, {
      token: tokenSid1,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(warm.err).toBeUndefined();
    const connId = warm.auth?.connectionId;
    expect(connId).toBeTruthy();

    // 2. Repeated protocol calls within 60s perform 0 Firestore reads
    fake.resetCounts();
    nowMs += 10_000;
    const hit1 = await invokeMiddleware(mcpMiddleware, {
      token: tokenSid1,
      body: { jsonrpc: '2.0', id: 2, method: 'notifications/initialized' },
    });
    expect(hit1.err).toBeUndefined();
    expect(fake.totalAuthReads()).toBe(0);
    expect(fake.counts.transactions).toBe(0);

    // 3. initialize with a changed clientInfo.name bypasses cache and updates Firestore
    nowMs += 5_000;
    const initUpgrade = await invokeMiddleware(mcpMiddleware, {
      token: tokenSid1,
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: { clientInfo: { name: 'antigravity', version: '1.0' } },
      },
    });
    expect(initUpgrade.err).toBeUndefined();
    expect(initUpgrade.auth?.platform).toBe('Antigravity');
    expect(fake.counts.agentConnectionsGet).toBeGreaterThan(0);
    expect(fake.counts.usersQuery).toBe(0);

    // 4. Subsequent initialize with same clientInfo.name and tools/call hit cache (0 reads)
    fake.resetCounts();
    nowMs += 5_000;
    const initHit = await invokeMiddleware(mcpMiddleware, {
      token: tokenSid1,
      body: {
        jsonrpc: '2.0',
        id: 4,
        method: 'initialize',
        params: { clientInfo: { name: 'antigravity', version: '1.0' } },
      },
    });
    expect(initHit.err).toBeUndefined();
    expect(fake.totalAuthReads()).toBe(0);

    // 5. Changed sessionId bypasses cache and updates Firestore
    const tokenSid2 = await makeOAuthToken('sid_2', nowMs);
    const sidChange = await invokeMiddleware(mcpMiddleware, {
      token: tokenSid2,
      body: { jsonrpc: '2.0', id: 5, method: 'tools/list' },
    });
    expect(sidChange.err).toBeUndefined();
    expect(fake.counts.agentConnectionsGet).toBeGreaterThan(0);
    expect(fake.readDoc('agentConnections', connId!)?.oauthSessionId).toBe('sid_2');

    // 6. Verify LAST_USED_THROTTLE_MS (15m): at 14m59s no transaction, at 15m00s bypasses cache & updates lastUsedAt
    const lastUsedBefore = fake.readDoc('agentConnections', connId!)?.lastUsedAt as string;
    const lastUsedMs = Date.parse(lastUsedBefore);

    // Reset cache with a long TTL (20m) so only the 15m lastUsedAt throttle triggers bypass
    const longTtlConfig = makeEmulatorConfig({ AUTH_CACHE_TTL_MS: String(20 * 60 * 1000) });
    const longTtlMiddleware = createMcpAuthMiddleware({
      getConfigFn: () => longTtlConfig,
      getDbFn: () => fake.db,
    });
    resetAuthCacheForTests({ ttlMs: 20 * 60 * 1000, now: () => nowMs });

    await invokeMiddleware(longTtlMiddleware, { token: tokenSid2 });
    fake.resetCounts();

    // At 14m59s after lastUsedAt -> still served from cache, 0 reads, 0 transactions
    nowMs = lastUsedMs + LAST_USED_THROTTLE_MS - 1_000;
    await invokeMiddleware(longTtlMiddleware, { token: tokenSid2 });
    expect(fake.totalAuthReads()).toBe(0);
    expect(fake.counts.transactions).toBe(0);

    // Also verify resolveOrCreateOAuthConnection directly does not run a transaction at 14m59s
    await resolveOrCreateOAuthConnection({
      db: fake.db,
      user: ALEX_USER,
      clientId,
      sessionId: 'sid_2',
      issuedAtMs: Date.parse(lastUsedBefore),
      config: { workosApiKey: null },
      now: () => new Date(nowMs),
    });
    expect(fake.counts.transactions).toBe(0);

    // At 15m00s after lastUsedAt -> bypasses cache and runs transaction to update lastUsedAt
    fake.resetCounts();
    nowMs = lastUsedMs + LAST_USED_THROTTLE_MS;
    await invokeMiddleware(longTtlMiddleware, { token: tokenSid2 });
    expect(fake.counts.transactions).toBe(1);
    expect(fake.readDoc('agentConnections', connId!)?.lastUsedAt).toBe(
      new Date(nowMs).toISOString(),
    );

    // 7. updateAgentConnectionHandler evicts OAuth cache immediately
    await updateAgentConnectionHandler(
      ALEX_AUTH,
      connId!,
      { platform: 'Custom Harness', defaultAgentName: 'Ops Agent' },
      { db: fake.db, now: () => new Date(nowMs) },
    );
    const afterUpdate = await invokeMiddleware(longTtlMiddleware, { token: tokenSid2 });
    expect(afterUpdate.err).toBeUndefined();
    expect(afterUpdate.auth?.platform).toBe('Custom Harness');
    expect(afterUpdate.auth?.agentName).toBe('Ops Agent');

    // 8. revokeAgentConnectionHandler evicts OAuth cache immediately
    nowMs += 1_000;
    await revokeAgentConnectionHandler(ALEX_AUTH, connId!, {
      db: fake.db,
      config: { workosApiKey: null },
      now: () => new Date(nowMs),
    });
    const afterRevoke = await invokeMiddleware(longTtlMiddleware, { token: tokenSid2 });
    expect(afterRevoke.err).toMatchObject({ statusCode: 401, code: 'CONNECTION_REVOKED' });

    // 9. reenableAgentConnectionHandler evicts cache and restores access immediately
    await reenableAgentConnectionHandler(ALEX_AUTH, connId!, { db: fake.db });
    const afterReenable = await invokeMiddleware(longTtlMiddleware, { token: tokenSid2 });
    expect(afterReenable.err).toBeUndefined();
    expect(afterReenable.auth?.platform).toBe('Custom Harness');
  });
});

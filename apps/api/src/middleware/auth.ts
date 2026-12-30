import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { decodeJwt, createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { UserSchema, type AgentConnection, type User } from '@agent-kanban/shared';
import {
  assertEmulatorAuthAllowed,
  DEFAULT_AUTH_CACHE_TTL_MS,
  getConfig,
  type AppConfig,
} from '../config.js';
import { constantTimeEqualHex, hashApiKey, isApiKeyToken } from '../lib/apiKeys.js';
import {
  EMULATOR_MCP_OAUTH_ISSUER,
  verifyEmulatorMcpOauthToken,
  verifyEmulatorToken,
} from '../lib/emulatorAuth.js';
import { AppError } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import { resolvePublicOrigin } from '../lib/origin.js';
import {
  buildWorkosConnectJwksUrl,
  extractMcpInitializeClientName,
  resolveMcpResourceUri,
} from '../lib/workosConnect.js';
import {
  resolveOrCreateOAuthConnection,
  shouldUpdateLastUsed,
} from '../services/oauthConnections.js';
import type { AuthContext } from '../types/express.js';

export const DEFAULT_AUTH_CACHE_MAX_ENTRIES = 500;

interface CacheEntry<V> {
  value: V;
  expiresAtMs: number;
}

/**
 * Bounded in-process LRU cache with per-entry TTL expiration.
 * Uses JavaScript `Map` insertion order so `get` promotes hits to MRU and
 * `set` evicts the least-recently-used entry once `maxEntries` is exceeded.
 */
export class BoundedTtlLruCache<K, V> {
  private readonly map = new Map<K, CacheEntry<V>>();
  private maxEntries: number;
  private defaultTtlMs: number;

  constructor(maxEntries: number, defaultTtlMs: number) {
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
  }

  configure(options: { maxEntries?: number; defaultTtlMs?: number }): void {
    if (options.maxEntries !== undefined) {
      this.maxEntries = options.maxEntries;
    }
    if (options.defaultTtlMs !== undefined) {
      this.defaultTtlMs = options.defaultTtlMs;
    }
    this.evictOverflow();
  }

  get(key: K, nowMs: number = Date.now()): V | undefined {
    const entry = this.map.get(key);
    if (entry === undefined) {
      return undefined;
    }
    if (nowMs >= entry.expiresAtMs) {
      this.map.delete(key);
      return undefined;
    }
    // Promote to most-recently-used.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V, nowMs: number = Date.now(), ttlMs: number = this.defaultTtlMs): void {
    if (ttlMs <= 0 || this.maxEntries <= 0) {
      this.map.delete(key);
      return;
    }
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, { value, expiresAtMs: nowMs + ttlMs });
    this.evictOverflow();
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  deleteWhere(predicate: (value: V, key: K) => boolean): number {
    let removed = 0;
    for (const [key, entry] of this.map.entries()) {
      if (predicate(entry.value, key)) {
        this.map.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }

  private evictOverflow(): void {
    if (this.maxEntries <= 0) {
      this.map.clear();
      return;
    }
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.map.delete(oldestKey);
    }
  }
}

interface CachedApiKeyConnection {
  connectionId: string;
  /** SHA-256 hex digest (never plaintext) kept for constant-time verification on cache hits. */
  hashedKey: string;
  ownerUserId: string;
  platform: string;
  defaultAgentName: string;
}

interface CachedOAuthConnection {
  connection: AgentConnection;
  sessionId: string | null;
  clientInfoName: string | null;
}

export interface AuthCacheLookupOptions {
  ttlMs?: number;
  nowMs?: number;
}

export interface ResetAuthCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export interface EvictAgentConnectionCacheTarget {
  connectionId?: string;
  hashedKey?: string | null;
  ownerUserId?: string | null;
  oauthClientId?: string | null;
}

let authCacheDefaultTtlMs = DEFAULT_AUTH_CACHE_TTL_MS;
let authCacheNowFn: () => number = () => Date.now();

const userByWorkosIdCache = new BoundedTtlLruCache<string, User>(
  DEFAULT_AUTH_CACHE_MAX_ENTRIES,
  DEFAULT_AUTH_CACHE_TTL_MS,
);
const userByIdCache = new BoundedTtlLruCache<string, User>(
  DEFAULT_AUTH_CACHE_MAX_ENTRIES,
  DEFAULT_AUTH_CACHE_TTL_MS,
);
const apiKeyConnectionCache = new BoundedTtlLruCache<string, CachedApiKeyConnection>(
  DEFAULT_AUTH_CACHE_MAX_ENTRIES,
  DEFAULT_AUTH_CACHE_TTL_MS,
);
const oauthConnectionCache = new BoundedTtlLruCache<string, CachedOAuthConnection>(
  DEFAULT_AUTH_CACHE_MAX_ENTRIES,
  DEFAULT_AUTH_CACHE_TTL_MS,
);

function buildOAuthCacheKey(userId: string, clientId: string): string {
  return `${userId}\0${clientId}`;
}

function cacheVerifiedUser(user: User, nowMs: number, ttlMs: number): void {
  if (ttlMs <= 0) {
    return;
  }
  userByIdCache.set(user.id, user, nowMs, ttlMs);
  if (user.workosUserId !== null) {
    userByWorkosIdCache.set(user.workosUserId, user, nowMs, ttlMs);
  }
}

/**
 * Evicts local auth cache entries for a mutated agent connection immediately
 * after the Firestore write commits.
 */
export function evictAgentConnectionCache(target: EvictAgentConnectionCacheTarget): void {
  if (target.hashedKey) {
    apiKeyConnectionCache.delete(target.hashedKey);
  }
  if (target.ownerUserId && target.oauthClientId) {
    oauthConnectionCache.delete(buildOAuthCacheKey(target.ownerUserId, target.oauthClientId));
  }
  if (target.connectionId) {
    if (!target.hashedKey) {
      apiKeyConnectionCache.deleteWhere((entry) => entry.connectionId === target.connectionId);
    }
    if (!target.ownerUserId || !target.oauthClientId) {
      oauthConnectionCache.deleteWhere((entry) => entry.connection.id === target.connectionId);
    }
  }
}

/**
 * Clears all in-process auth caches and resets (or overrides) TTL, capacity,
 * and clock for deterministic unit tests.
 */
export function resetAuthCacheForTests(options: ResetAuthCacheOptions = {}): void {
  const ttlMs = options.ttlMs ?? DEFAULT_AUTH_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_AUTH_CACHE_MAX_ENTRIES;
  authCacheDefaultTtlMs = ttlMs;
  authCacheNowFn = options.now ?? (() => Date.now());

  for (const cache of [
    userByWorkosIdCache,
    userByIdCache,
    apiKeyConnectionCache,
    oauthConnectionCache,
  ]) {
    cache.clear();
    cache.configure({ maxEntries, defaultTtlMs: ttlMs });
  }
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getWorkosJwks(jwksUrl: string): ReturnType<typeof createRemoteJWKSet> {
  let jwks = jwksCache.get(jwksUrl);
  if (jwks === undefined) {
    jwks = createRemoteJWKSet(new URL(jwksUrl));
    jwksCache.set(jwksUrl, jwks);
  }
  return jwks;
}

export function extractBearerToken(authorizationHeader: string | undefined): string {
  if (authorizationHeader === undefined) {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing Authorization header');
  }

  const trimmed = authorizationHeader.trim();
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed);
  if (!match || !match[1]) {
    throw new AppError(401, 'UNAUTHORIZED', 'Malformed Authorization header');
  }

  return match[1];
}

export interface VerifiedJwtIdentity {
  workosUserId: string;
  email: string | null;
  emailVerified: boolean;
}

function requireWorkosAuthConfig(config: AppConfig): {
  jwksUrl: string;
  issuer: string;
  clientId: string;
} {
  if (!config.workosJwksUrl) {
    throw new AppError(
      500,
      'AUTH_MISCONFIGURED',
      'WORKOS_JWKS_URL is not configured for WorkOS authentication mode',
    );
  }
  if (!config.workosIssuer) {
    throw new AppError(
      500,
      'AUTH_MISCONFIGURED',
      'WORKOS_ISSUER is not configured for WorkOS authentication mode',
    );
  }
  if (!config.workosClientId) {
    throw new AppError(
      500,
      'AUTH_MISCONFIGURED',
      'WORKOS_CLIENT_ID is not configured for WorkOS authentication mode',
    );
  }
  return {
    jwksUrl: config.workosJwksUrl,
    issuer: config.workosIssuer,
    clientId: config.workosClientId,
  };
}

/**
 * WorkOS web-app access tokens must carry this application's client_id.
 * WorkOS Connect MCP tokens are verified separately in `verifyWorkosConnectJwt`
 * (strictly on `/mcp`) against `WORKOS_AUTHKIT_DOMAIN` and the MCP audience.
 */
function assertWorkosClientId(payload: JWTPayload, clientId: string): void {
  const tokenClientId = payload.client_id;
  if (typeof tokenClientId !== 'string' || tokenClientId !== clientId) {
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
  }
}

export async function verifyJwt(
  token: string,
  config: AppConfig = getConfig(),
): Promise<VerifiedJwtIdentity> {
  assertEmulatorAuthAllowed(config);

  let payload: JWTPayload;
  try {
    if (config.authMode === 'emulator') {
      payload = await verifyEmulatorToken(token, config);
    } else {
      const workos = requireWorkosAuthConfig(config);
      const jwks = getWorkosJwks(workos.jwksUrl);
      const result = await jwtVerify(token, jwks, {
        issuer: workos.issuer,
      });
      assertWorkosClientId(result.payload, workos.clientId);
      payload = result.payload;
    }
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (sub.length === 0) {
    throw new AppError(401, 'INVALID_TOKEN', 'Authentication token is missing subject claim');
  }

  // The JWT template supplies this claim as a boolean. Anything else, including a
  // missing claim, is not a verified email.
  const emailVerified = payload.email_verified === true;
  const rawEmail = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
  const email = rawEmail && rawEmail.length > 0 ? rawEmail : null;

  return {
    workosUserId: sub,
    email,
    emailVerified,
  };
}

function parseUserDocument(id: string, rawData: Record<string, unknown>): User {
  const parsed = UserSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(500, 'INVALID_USER_RECORD', 'Stored user record failed schema validation');
  }
  return parsed.data;
}

/**
 * Resolves an authenticated JWT identity against the Firestore `users` allowlist.
 * 1. Looks up by `workosUserId` first.
 * 2. Falls back to lowercased verified `email`; if matched and `workosUserId` is null,
 *    atomically links `workosUserId` in a Firestore transaction.
 * 3. Rejects unknown accounts with 403 (`USER_NOT_ALLOWLISTED`).
 */
export async function resolveAllowlistedUser(
  identity: VerifiedJwtIdentity,
  db: Firestore = getDb(),
  cacheOptions: AuthCacheLookupOptions = {},
): Promise<User> {
  const ttlMs = cacheOptions.ttlMs ?? authCacheDefaultTtlMs;
  const nowMs = cacheOptions.nowMs ?? authCacheNowFn();

  if (ttlMs > 0) {
    const cached = userByWorkosIdCache.get(identity.workosUserId, nowMs);
    if (cached !== undefined) {
      return cached;
    }
  }

  const usersRef = db.collection('users');

  const byWorkosSnap = await usersRef
    .where('workosUserId', '==', identity.workosUserId)
    .limit(1)
    .get();

  const existingByWorkos = byWorkosSnap.docs[0];
  if (existingByWorkos) {
    const user = parseUserDocument(existingByWorkos.id, existingByWorkos.data());
    cacheVerifiedUser(user, nowMs, ttlMs);
    return user;
  }

  if (!identity.emailVerified) {
    throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Verified email address is required');
  }

  if (!identity.email) {
    throw new AppError(
      403,
      'USER_NOT_ALLOWLISTED',
      'Your account is not allowlisted for this household',
    );
  }

  const byEmailSnap = await usersRef.where('email', '==', identity.email).limit(1).get();
  const matchedByEmail = byEmailSnap.docs[0];
  if (!matchedByEmail) {
    throw new AppError(
      403,
      'USER_NOT_ALLOWLISTED',
      'Your account is not allowlisted for this household',
    );
  }

  const userRef = matchedByEmail.ref;

  const resolvedUser = await db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(userRef);
    if (!freshSnap.exists) {
      throw new AppError(
        403,
        'USER_NOT_ALLOWLISTED',
        'Your account is not allowlisted for this household',
      );
    }

    const freshData = freshSnap.data() ?? {};
    const currentWorkosId = freshData.workosUserId as string | null | undefined;

    if (currentWorkosId === null || currentWorkosId === undefined) {
      tx.update(userRef, { workosUserId: identity.workosUserId });
      return parseUserDocument(freshSnap.id, {
        ...freshData,
        workosUserId: identity.workosUserId,
      });
    }

    if (currentWorkosId === identity.workosUserId) {
      return parseUserDocument(freshSnap.id, freshData);
    }

    throw new AppError(
      403,
      'USER_IDENTITY_MISMATCH',
      'Account email is already linked to a different identity',
    );
  });

  cacheVerifiedUser(resolvedUser, nowMs, ttlMs);
  return resolvedUser;
}

export interface VerifiedConnectJwtIdentity extends VerifiedJwtIdentity {
  clientId: string;
  sessionId: string | null;
  issuedAtMs: number;
}

/**
 * Verifies a WorkOS Connect (or emulator Connect) OAuth 2.1 access token scoped
 * to `/mcp`. Rejects AI-agent sub profiles and requires non-empty `sub`,
 * `client_id`, and matching `iss` + `aud`.
 */
export async function verifyWorkosConnectJwt(
  token: string,
  expectedAudience: string,
  config: AppConfig = getConfig(),
): Promise<VerifiedConnectJwtIdentity> {
  assertEmulatorAuthAllowed(config);

  let payload: JWTPayload;
  try {
    if (config.authMode === 'emulator') {
      payload = await verifyEmulatorMcpOauthToken(token, expectedAudience, config);
    } else {
      if (!config.workosAuthkitDomain) {
        throw new AppError(
          500,
          'AUTH_MISCONFIGURED',
          'WORKOS_AUTHKIT_DOMAIN is not configured for WorkOS MCP OAuth',
        );
      }
      const jwks = getWorkosJwks(buildWorkosConnectJwksUrl(config.workosAuthkitDomain));
      const result = await jwtVerify(token, jwks, {
        issuer: config.workosAuthkitDomain,
        audience: expectedAudience,
      });
      payload = result.payload;
    }
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid or expired authentication token');
  }

  if (payload.sub_profile === 'ai_agent') {
    throw new AppError(401, 'INVALID_TOKEN', 'Agent sub-profile tokens are not accepted');
  }

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (sub.length === 0) {
    throw new AppError(401, 'INVALID_TOKEN', 'Authentication token is missing subject claim');
  }

  const clientId = typeof payload.client_id === 'string' ? payload.client_id.trim() : '';
  if (clientId.length === 0) {
    throw new AppError(401, 'INVALID_TOKEN', 'Authentication token is missing client_id claim');
  }

  const rawSid = typeof payload.sid === 'string' ? payload.sid.trim() : '';
  const sessionId = rawSid.length > 0 ? rawSid : null;
  const rawIat = payload.iat;
  if (typeof rawIat !== 'number' || !Number.isFinite(rawIat) || rawIat <= 0) {
    throw new AppError(401, 'INVALID_TOKEN', 'Authentication token is missing issued-at claim');
  }
  const issuedAtMs = Math.floor(rawIat) * 1000;
  const emailVerified = payload.email_verified === true;
  const rawEmail = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
  const email = rawEmail && rawEmail.length > 0 ? rawEmail : null;

  return {
    workosUserId: sub,
    email,
    emailVerified,
    clientId,
    sessionId,
    issuedAtMs,
  };
}

export interface AuthMiddlewareOptions {
  getConfigFn?: () => AppConfig;
  getDbFn?: () => Firestore;
  resolveAllowlistedUserFn?: (identity: VerifiedJwtIdentity, db: Firestore) => Promise<User>;
  resolveOAuthConnectionFn?: typeof resolveOrCreateOAuthConnection;
  verifyWorkosConnectJwtFn?: (
    token: string,
    expectedAudience: string,
    config: AppConfig,
  ) => Promise<VerifiedConnectJwtIdentity>;
}

const MAX_AGENT_NAME_LENGTH = 120;

export async function authenticateApiKey(
  token: string,
  rawAgentNameHeader: string | undefined,
  db: Firestore = getDb(),
  cacheOptions: AuthCacheLookupOptions = {},
): Promise<AuthContext> {
  const ttlMs = cacheOptions.ttlMs ?? authCacheDefaultTtlMs;
  const nowMs = cacheOptions.nowMs ?? authCacheNowFn();
  const candidateHash = hashApiKey(token);

  let cachedConnection = ttlMs > 0 ? apiKeyConnectionCache.get(candidateHash, nowMs) : undefined;
  let connectionFromCache = false;

  if (cachedConnection !== undefined) {
    if (!constantTimeEqualHex(cachedConnection.hashedKey, candidateHash)) {
      apiKeyConnectionCache.delete(candidateHash);
      throw new AppError(401, 'INVALID_API_KEY', 'Invalid or revoked API key');
    }
    connectionFromCache = true;
  } else {
    const connSnap = await db
      .collection('agentConnections')
      .where('hashedKey', '==', candidateHash)
      .limit(1)
      .get();

    const connDoc = connSnap.docs[0];
    if (!connDoc) {
      throw new AppError(401, 'INVALID_API_KEY', 'Invalid or revoked API key');
    }

    const connData = connDoc.data();
    const storedHash = typeof connData.hashedKey === 'string' ? connData.hashedKey : '';
    const revoked = connData.revoked === true;
    if (revoked || !constantTimeEqualHex(storedHash, candidateHash)) {
      throw new AppError(401, 'INVALID_API_KEY', 'Invalid or revoked API key');
    }

    const ownerUserId = typeof connData.ownerUserId === 'string' ? connData.ownerUserId : '';
    const platform = typeof connData.platform === 'string' ? connData.platform.trim() : '';
    if (!ownerUserId || !platform) {
      throw new AppError(401, 'INVALID_API_KEY', 'Invalid or revoked API key');
    }

    const defaultAgentName =
      typeof connData.defaultAgentName === 'string' ? connData.defaultAgentName.trim() : '';

    cachedConnection = {
      connectionId: connDoc.id,
      hashedKey: storedHash,
      ownerUserId,
      platform,
      defaultAgentName,
    };
  }

  let owner = ttlMs > 0 ? userByIdCache.get(cachedConnection.ownerUserId, nowMs) : undefined;
  if (owner === undefined) {
    const ownerSnap = await db.collection('users').doc(cachedConnection.ownerUserId).get();
    if (!ownerSnap.exists) {
      if (connectionFromCache) {
        apiKeyConnectionCache.delete(candidateHash);
      }
      throw new AppError(401, 'INVALID_API_KEY', 'Invalid or revoked API key');
    }
    owner = parseUserDocument(ownerSnap.id, ownerSnap.data() ?? {});
    cacheVerifiedUser(owner, nowMs, ttlMs);
  }

  if (!connectionFromCache && ttlMs > 0) {
    apiKeyConnectionCache.set(candidateHash, cachedConnection, nowMs, ttlMs);
  }

  const trimmedAgentName = rawAgentNameHeader?.trim() ?? '';
  const agentName = (
    trimmedAgentName.length > 0
      ? trimmedAgentName
      : cachedConnection.defaultAgentName.length > 0
        ? cachedConnection.defaultAgentName
        : cachedConnection.platform
  ).slice(0, MAX_AGENT_NAME_LENGTH);

  return {
    userId: owner.id,
    ownerUserId: owner.id,
    role: owner.role,
    actorType: 'agent',
    displayName: owner.displayName,
    handle: owner.handle,
    email: owner.email,
    workosUserId: owner.workosUserId,
    user: owner,
    connectionId: cachedConnection.connectionId,
    platform: cachedConnection.platform,
    agentName,
  };
}

function readUnverifiedIssuer(token: string): string | null {
  try {
    const payload = decodeJwt(token);
    return typeof payload.iss === 'string' ? payload.iss : null;
  } catch {
    return null;
  }
}

function isConnectTokenIssuer(issuer: string | null, config: AppConfig): boolean {
  if (issuer === null) {
    return false;
  }
  if (config.authMode === 'emulator') {
    return issuer === EMULATOR_MCP_OAUTH_ISSUER;
  }
  return config.workosAuthkitDomain !== null && issuer === config.workosAuthkitDomain;
}

export function createAuthMiddleware(options: AuthMiddlewareOptions = {}): RequestHandler {
  const getConfigFn = options.getConfigFn ?? getConfig;
  const getDbFn = options.getDbFn ?? getDb;
  const customResolveUserFn = options.resolveAllowlistedUserFn;

  // Enforce hard safety guard immediately when wiring middleware.
  assertEmulatorAuthAllowed(getConfigFn());

  return (req: Request, _res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        const config = getConfigFn();
        const cacheOptions: AuthCacheLookupOptions = { ttlMs: config.authCacheTtlMs };
        const token = extractBearerToken(req.header('authorization'));

        if (isApiKeyToken(token)) {
          req.auth = await authenticateApiKey(
            token,
            req.header('x-agent-name'),
            getDbFn(),
            cacheOptions,
          );
          next();
          return;
        }

        const identity = await verifyJwt(token, config);
        const user = customResolveUserFn
          ? await customResolveUserFn(identity, getDbFn())
          : await resolveAllowlistedUser(identity, getDbFn(), cacheOptions);

        req.auth = {
          userId: user.id,
          ownerUserId: user.id,
          role: user.role,
          actorType: 'human',
          displayName: user.displayName,
          handle: user.handle,
          email: user.email,
          workosUserId: user.workosUserId,
          user,
        };

        next();
      } catch (error) {
        next(error);
      }
    })();
  };
}

/**
 * Auth middleware exclusively for `/mcp`. Accepts:
 * 1. `ak_` API keys (`actorType: 'agent'`).
 * 2. WorkOS Connect (or emulator Connect) OAuth 2.1 JWTs, auto-onboarding a
 *    personal `agentConnections` record and stamping `actorType: 'agent'`.
 * 3. Web-app / emulator JWTs (`verifyJwt`) for backward compatibility.
 */
export function createMcpAuthMiddleware(options: AuthMiddlewareOptions = {}): RequestHandler {
  const getConfigFn = options.getConfigFn ?? getConfig;
  const getDbFn = options.getDbFn ?? getDb;
  const customResolveUserFn = options.resolveAllowlistedUserFn;
  const resolveConnectionFn = options.resolveOAuthConnectionFn ?? resolveOrCreateOAuthConnection;
  const verifyConnectFn = options.verifyWorkosConnectJwtFn ?? verifyWorkosConnectJwt;

  assertEmulatorAuthAllowed(getConfigFn());

  return (req: Request, _res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        const config = getConfigFn();
        const db = getDbFn();
        const ttlMs = config.authCacheTtlMs;
        const nowMs = authCacheNowFn();
        const cacheOptions: AuthCacheLookupOptions = { ttlMs, nowMs };
        const token = extractBearerToken(req.header('authorization'));

        if (isApiKeyToken(token)) {
          req.auth = await authenticateApiKey(token, req.header('x-agent-name'), db, cacheOptions);
          next();
          return;
        }

        const unverifiedIssuer = readUnverifiedIssuer(token);
        if (isConnectTokenIssuer(unverifiedIssuer, config)) {
          if (
            config.authMode === 'workos' &&
            config.workosAuthkitDomain &&
            !config.publicAppOrigin
          ) {
            throw new AppError(
              500,
              'AUTH_MISCONFIGURED',
              'PUBLIC_APP_ORIGIN must be configured for WorkOS MCP OAuth',
            );
          }
          const expectedAudience = resolveMcpResourceUri(
            resolvePublicOrigin(req, config),
            config.publicAppOrigin,
          );
          const identity = await verifyConnectFn(token, expectedAudience, config);
          const user = customResolveUserFn
            ? await customResolveUserFn(identity, db)
            : await resolveAllowlistedUser(identity, db, cacheOptions);
          const clientInfoName = extractMcpInitializeClientName(req.body);
          const oauthCacheKey = buildOAuthCacheKey(user.id, identity.clientId);
          const cachedOAuth =
            ttlMs > 0 ? oauthConnectionCache.get(oauthCacheKey, nowMs) : undefined;

          const canReuseCachedOAuth =
            cachedOAuth !== undefined &&
            !cachedOAuth.connection.revoked &&
            identity.sessionId === cachedOAuth.sessionId &&
            (clientInfoName === null || clientInfoName === cachedOAuth.clientInfoName) &&
            !shouldUpdateLastUsed(cachedOAuth.connection.lastUsedAt, nowMs);

          let connection: AgentConnection;
          if (canReuseCachedOAuth) {
            connection = cachedOAuth.connection;
          } else {
            try {
              connection = await resolveConnectionFn({
                db,
                user,
                clientId: identity.clientId,
                sessionId: identity.sessionId,
                issuedAtMs: identity.issuedAtMs,
                clientInfoName,
                config,
                now: () => new Date(nowMs),
              });
            } catch (error) {
              oauthConnectionCache.delete(oauthCacheKey);
              throw error;
            }

            if (ttlMs > 0 && !connection.revoked) {
              oauthConnectionCache.set(
                oauthCacheKey,
                {
                  connection,
                  sessionId: identity.sessionId,
                  clientInfoName: clientInfoName ?? cachedOAuth?.clientInfoName ?? null,
                },
                nowMs,
                ttlMs,
              );
            }
          }

          const headerAgentName = req.header('x-agent-name')?.trim() ?? '';
          const defaultAgentName = connection.defaultAgentName?.trim() ?? '';
          const agentName = (
            headerAgentName.length > 0
              ? headerAgentName
              : defaultAgentName.length > 0
                ? defaultAgentName
                : connection.platform
          ).slice(0, MAX_AGENT_NAME_LENGTH);

          req.auth = {
            userId: user.id,
            ownerUserId: user.id,
            role: user.role,
            actorType: 'agent',
            displayName: user.displayName,
            handle: user.handle,
            email: user.email,
            workosUserId: user.workosUserId,
            user,
            connectionId: connection.id,
            platform: connection.platform,
            agentName,
          };

          next();
          return;
        }

        const identity = await verifyJwt(token, config);
        const user = customResolveUserFn
          ? await customResolveUserFn(identity, db)
          : await resolveAllowlistedUser(identity, db, cacheOptions);

        req.auth = {
          userId: user.id,
          ownerUserId: user.id,
          role: user.role,
          actorType: 'human',
          displayName: user.displayName,
          handle: user.handle,
          email: user.email,
          workosUserId: user.workosUserId,
          user,
        };

        next();
      } catch (error) {
        next(error);
      }
    })();
  };
}

export const requireHumanAuth: RequestHandler = (
  req: Request,
  _res: Response,
  next: NextFunction,
): void => {
  if (!req.auth) {
    next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    return;
  }
  if (req.auth.actorType !== 'human') {
    next(new AppError(403, 'FORBIDDEN', 'Human authentication required'));
    return;
  }
  next();
};

export const requireAdmin: RequestHandler = (
  req: Request,
  _res: Response,
  next: NextFunction,
): void => {
  if (!req.auth) {
    next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
    return;
  }
  if (req.auth.role !== 'admin') {
    next(new AppError(403, 'FORBIDDEN', 'Admin role required'));
    return;
  }
  next();
};

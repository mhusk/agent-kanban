import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { decodeJwt, createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { UserSchema, type User } from '@agent-kanban/shared';
import { assertEmulatorAuthAllowed, getConfig, type AppConfig } from '../config.js';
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
import { resolveOrCreateOAuthConnection } from '../services/oauthConnections.js';
import type { AuthContext } from '../types/express.js';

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
): Promise<User> {
  const usersRef = db.collection('users');

  const byWorkosSnap = await usersRef
    .where('workosUserId', '==', identity.workosUserId)
    .limit(1)
    .get();

  const existingByWorkos = byWorkosSnap.docs[0];
  if (existingByWorkos) {
    return parseUserDocument(existingByWorkos.id, existingByWorkos.data());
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

  return db.runTransaction(async (tx) => {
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
): Promise<AuthContext> {
  const candidateHash = hashApiKey(token);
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

  const ownerSnap = await db.collection('users').doc(ownerUserId).get();
  if (!ownerSnap.exists) {
    throw new AppError(401, 'INVALID_API_KEY', 'Invalid or revoked API key');
  }
  const owner = parseUserDocument(ownerSnap.id, ownerSnap.data() ?? {});

  const defaultAgentName =
    typeof connData.defaultAgentName === 'string' ? connData.defaultAgentName.trim() : '';
  const trimmedAgentName = rawAgentNameHeader?.trim() ?? '';
  const agentName = (
    trimmedAgentName.length > 0
      ? trimmedAgentName
      : defaultAgentName.length > 0
        ? defaultAgentName
        : platform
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
    connectionId: connDoc.id,
    platform,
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
  const resolveAllowlistedUserFn = options.resolveAllowlistedUserFn ?? resolveAllowlistedUser;

  // Enforce hard safety guard immediately when wiring middleware.
  assertEmulatorAuthAllowed(getConfigFn());

  return (req: Request, _res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        const config = getConfigFn();
        const token = extractBearerToken(req.header('authorization'));

        if (isApiKeyToken(token)) {
          req.auth = await authenticateApiKey(token, req.header('x-agent-name'), getDbFn());
          next();
          return;
        }

        const identity = await verifyJwt(token, config);
        const user = await resolveAllowlistedUserFn(identity, getDbFn());

        req.auth = {
          userId: user.id,
          ownerUserId: user.id,
          role: user.role,
          actorType: 'human',
          displayName: user.displayName,
          handle: user.handle,
          email: user.email,
          workosUserId: user.workosUserId,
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
  const resolveAllowlistedUserFn = options.resolveAllowlistedUserFn ?? resolveAllowlistedUser;
  const resolveConnectionFn = options.resolveOAuthConnectionFn ?? resolveOrCreateOAuthConnection;
  const verifyConnectFn = options.verifyWorkosConnectJwtFn ?? verifyWorkosConnectJwt;

  assertEmulatorAuthAllowed(getConfigFn());

  return (req: Request, _res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        const config = getConfigFn();
        const db = getDbFn();
        const token = extractBearerToken(req.header('authorization'));

        if (isApiKeyToken(token)) {
          req.auth = await authenticateApiKey(token, req.header('x-agent-name'), db);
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
          const user = await resolveAllowlistedUserFn(identity, db);
          const clientInfoName = extractMcpInitializeClientName(req.body);
          const connection = await resolveConnectionFn({
            db,
            user,
            clientId: identity.clientId,
            sessionId: identity.sessionId,
            issuedAtMs: identity.issuedAtMs,
            clientInfoName,
            config,
          });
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
            connectionId: connection.id,
            platform: connection.platform,
            agentName,
          };

          next();
          return;
        }

        const identity = await verifyJwt(token, config);
        const user = await resolveAllowlistedUserFn(identity, db);

        req.auth = {
          userId: user.id,
          ownerUserId: user.id,
          role: user.role,
          actorType: 'human',
          displayName: user.displayName,
          handle: user.handle,
          email: user.email,
          workosUserId: user.workosUserId,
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

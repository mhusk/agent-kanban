import type { Firestore } from 'firebase-admin/firestore';
import type { AppConfig } from '../config.js';
import {
  addSecondsIso,
  appendOAuthQuery,
  buildWorkosAuthorizeUrl,
  createPkcePair,
  isAllowedMcpOauthRedirect,
  isMcpOauthClientConfigured,
  isValidClientState,
  isValidPkceValue,
  MCP_OAUTH_ACCESS_PREFIX,
  MCP_OAUTH_ACCESS_TTL_SECONDS,
  MCP_OAUTH_CODE_TTL_SECONDS,
  MCP_OAUTH_REFRESH_PREFIX,
  MCP_OAUTH_REFRESH_TTL_SECONDS,
  MCP_OAUTH_TRANSACTION_TTL_SECONDS,
  pkceChallengeMatches,
  randomMcpOauthAccessToken,
  randomMcpOauthCode,
  randomMcpOauthGrantId,
  randomMcpOauthRefreshToken,
  randomMcpOauthState,
  readFormField,
  secretEqual,
  sha256Hex,
  type McpOauthIdentity,
  type PresentedOauthClient,
} from '../lib/mcpOauth.js';
import { resolveAllowlistedUser, verifyJwt, type VerifiedJwtIdentity } from '../middleware/auth.js';
import type { McpOauthStore } from './mcpOauthStore.js';

export const WORKOS_AUTHENTICATE_URL = 'https://api.workos.com/user_management/authenticate';

export interface WorkosCodeExchangeInput {
  clientId: string;
  code: string;
  codeVerifier: string;
}

export interface McpOauthFlowDeps {
  store: McpOauthStore;
  db?: Firestore;
  exchangeWorkosAuthorizationCode?: (input: WorkosCodeExchangeInput) => Promise<string>;
  verifyWorkosAccessToken?: (token: string, config: AppConfig) => Promise<VerifiedJwtIdentity>;
  resolveAllowlistedUserFn?: (identity: VerifiedJwtIdentity, db: Firestore) => Promise<unknown>;
  now?: () => Date;
  fetchFn?: typeof fetch;
}

export async function exchangeWorkosAuthorizationCode(
  input: WorkosCodeExchangeInput,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchFn(WORKOS_AUTHENTICATE_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      client_id: input.clientId,
      grant_type: 'authorization_code',
      code: input.code,
      code_verifier: input.codeVerifier,
    }),
  });
  if (!response.ok) {
    throw new Error('WorkOS authorization code exchange failed');
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('WorkOS authorization code exchange failed');
  }
  if (typeof body !== 'object' || body === null) {
    throw new Error('WorkOS authorization code exchange failed');
  }
  const accessToken = (body as { access_token?: unknown }).access_token;
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new Error('WorkOS authorization code exchange failed');
  }
  return accessToken;
}

export type OauthEndpointResult =
  | { kind: 'redirect'; url: string }
  | { kind: 'json'; status: number; body: Record<string, unknown>; authenticateHeader?: string }
  | { kind: 'empty'; status: number };

function configuredClient(
  config: AppConfig,
): { clientId: string; clientSecret: string; workosClientId: string } | null {
  if (!isMcpOauthClientConfigured(config)) {
    return null;
  }
  if (
    config.mcpOauthClientId === null ||
    config.mcpOauthClientSecret === null ||
    config.workosClientId === null
  ) {
    return null;
  }
  return {
    clientId: config.mcpOauthClientId,
    clientSecret: config.mcpOauthClientSecret,
    workosClientId: config.workosClientId,
  };
}

function clientMatches(config: AppConfig, presented: PresentedOauthClient | null): boolean {
  const client = configuredClient(config);
  if (!client || !presented) {
    return false;
  }
  return (
    secretEqual(presented.clientId, client.clientId) &&
    secretEqual(presented.clientSecret, client.clientSecret)
  );
}

function resolvePresentedClient(
  config: AppConfig,
  basic: PresentedOauthClient | null,
  body: unknown,
): PresentedOauthClient | null {
  const bodyId = readFormField(body, 'client_id');
  const bodySecret = readFormField(body, 'client_secret');
  if (basic && bodyId && !secretEqual(basic.clientId, bodyId)) {
    return null;
  }
  if (basic && bodySecret && !secretEqual(basic.clientSecret, bodySecret)) {
    return null;
  }
  const presented =
    basic ?? (bodyId && bodySecret ? { clientId: bodyId, clientSecret: bodySecret } : null);
  if (!clientMatches(config, presented)) {
    return null;
  }
  return presented;
}

export interface StartAuthorizationInput {
  config: AppConfig;
  origin: string;
  clientId: string | undefined;
  redirectUri: string | undefined;
  responseType: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  state: string | undefined;
}

export async function startMcpOauthAuthorization(
  input: StartAuthorizationInput,
  deps: McpOauthFlowDeps,
): Promise<OauthEndpointResult> {
  const client = configuredClient(input.config);
  if (!client) {
    return { kind: 'json', status: 404, body: { error: 'not_found' } };
  }
  const redirectAllowed =
    input.redirectUri !== undefined &&
    isAllowedMcpOauthRedirect(input.redirectUri, input.config.mcpOauthRedirectUris);
  const clientOk = input.clientId !== undefined && secretEqual(input.clientId, client.clientId);
  if (!clientOk || !redirectAllowed || input.redirectUri === undefined) {
    return { kind: 'json', status: 400, body: { error: 'invalid_request' } };
  }

  const challengeOk =
    input.responseType === 'code' &&
    input.codeChallengeMethod === 'S256' &&
    input.codeChallenge !== undefined &&
    isValidPkceValue(input.codeChallenge) &&
    input.state !== undefined &&
    isValidClientState(input.state);
  if (!challengeOk || input.codeChallenge === undefined || input.state === undefined) {
    return {
      kind: 'redirect',
      url: appendOAuthQuery(input.redirectUri, {
        error: 'invalid_request',
        // Echo the original state even when it is too long to store. Dropping
        // it makes Gemini show "state must be set" instead of the real error.
        state: input.state,
      }),
    };
  }

  const pkce = createPkcePair();
  const state = randomMcpOauthState();
  const now = (deps.now ?? (() => new Date()))();
  await deps.store.saveTransaction(state, {
    clientId: client.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    clientState: input.state,
    codeVerifier: pkce.verifier,
    expiresAt: addSecondsIso(now, MCP_OAUTH_TRANSACTION_TTL_SECONDS),
  });

  return {
    kind: 'redirect',
    url: buildWorkosAuthorizeUrl({
      clientId: client.workosClientId,
      redirectUri: `${input.origin}/oauth/callback`,
      state,
      codeChallenge: pkce.challenge,
    }),
  };
}

export interface CompleteAuthorizationInput {
  config: AppConfig;
  origin: string;
  code: string | undefined;
  state: string | undefined;
  oauthError: string | undefined;
  db: Firestore;
}

export async function completeMcpOauthAuthorization(
  input: CompleteAuthorizationInput,
  deps: McpOauthFlowDeps,
): Promise<OauthEndpointResult> {
  const client = configuredClient(input.config);
  if (!client) {
    return { kind: 'json', status: 404, body: { error: 'not_found' } };
  }
  if (input.state === undefined) {
    return { kind: 'json', status: 400, body: { error: 'invalid_request' } };
  }

  const now = (deps.now ?? (() => new Date()))();
  const transaction = await deps.store.claimTransaction(input.state, now.toISOString());
  if (!transaction || !secretEqual(transaction.clientId, client.clientId)) {
    return { kind: 'json', status: 400, body: { error: 'invalid_request' } };
  }

  const fail = (error: string): OauthEndpointResult => ({
    kind: 'redirect',
    url: appendOAuthQuery(transaction.redirectUri, {
      error,
      state: transaction.clientState,
    }),
  });

  if (input.oauthError !== undefined || input.code === undefined) {
    return fail('access_denied');
  }

  const exchange =
    deps.exchangeWorkosAuthorizationCode ??
    ((exchangeInput: WorkosCodeExchangeInput) =>
      exchangeWorkosAuthorizationCode(exchangeInput, deps.fetchFn));
  const verify = deps.verifyWorkosAccessToken ?? verifyJwt;
  const allow = deps.resolveAllowlistedUserFn ?? resolveAllowlistedUser;

  let workosAccessToken: string;
  try {
    workosAccessToken = await exchange({
      clientId: client.workosClientId,
      code: input.code,
      codeVerifier: transaction.codeVerifier,
    });
  } catch {
    return fail('access_denied');
  }

  let identity: VerifiedJwtIdentity;
  try {
    identity = await verify(workosAccessToken, input.config);
  } catch {
    return fail('access_denied');
  }

  try {
    await allow(identity, input.db);
  } catch {
    return fail('access_denied');
  }

  const code = randomMcpOauthCode();
  await deps.store.saveCode(sha256Hex(code), {
    clientId: client.clientId,
    redirectUri: transaction.redirectUri,
    codeChallenge: transaction.codeChallenge,
    workosUserId: identity.workosUserId,
    email: identity.email,
    emailVerified: identity.emailVerified,
    expiresAt: addSecondsIso(now, MCP_OAUTH_CODE_TTL_SECONDS),
  });

  return {
    kind: 'redirect',
    url: appendOAuthQuery(transaction.redirectUri, {
      code,
      state: transaction.clientState,
    }),
  };
}

export interface TokenRequestInput {
  config: AppConfig;
  basic: PresentedOauthClient | null;
  body: unknown;
}

interface TokenSuccess {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
}

function invalidClient(): OauthEndpointResult {
  return {
    kind: 'json',
    status: 401,
    body: { error: 'invalid_client' },
    authenticateHeader: 'Basic realm="mcp"',
  };
}

function invalidGrant(): OauthEndpointResult {
  return { kind: 'json', status: 400, body: { error: 'invalid_grant' } };
}

function tokenSuccess(tokens: TokenSuccess): OauthEndpointResult {
  return { kind: 'json', status: 200, body: { ...tokens } };
}

async function issueGrant(
  store: McpOauthStore,
  identity: McpOauthIdentity,
  clientId: string,
  now: Date,
): Promise<TokenSuccess> {
  const accessToken = randomMcpOauthAccessToken();
  const refreshToken = randomMcpOauthRefreshToken();
  const grantId = randomMcpOauthGrantId();
  await store.saveGrant(
    {
      id: grantId,
      clientId,
      workosUserId: identity.workosUserId,
      email: identity.email,
      emailVerified: identity.emailVerified,
      refreshTokenHash: sha256Hex(refreshToken),
      refreshExpiresAt: addSecondsIso(now, MCP_OAUTH_REFRESH_TTL_SECONDS),
      revoked: false,
      accessTokenHashes: [],
    },
    sha256Hex(accessToken),
    addSecondsIso(now, MCP_OAUTH_ACCESS_TTL_SECONDS),
  );
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: MCP_OAUTH_ACCESS_TTL_SECONDS,
    refresh_token: refreshToken,
  };
}

export async function exchangeMcpOauthToken(
  input: TokenRequestInput,
  deps: McpOauthFlowDeps,
): Promise<OauthEndpointResult> {
  const client = configuredClient(input.config);
  if (!client) {
    return { kind: 'json', status: 404, body: { error: 'not_found' } };
  }
  if (!resolvePresentedClient(input.config, input.basic, input.body)) {
    return invalidClient();
  }

  const grantType = readFormField(input.body, 'grant_type');
  const now = (deps.now ?? (() => new Date()))();
  const nowIso = now.toISOString();

  if (grantType === 'authorization_code') {
    const code = readFormField(input.body, 'code');
    const redirectUri = readFormField(input.body, 'redirect_uri');
    const verifier = readFormField(input.body, 'code_verifier');
    if (!code || !redirectUri || !verifier) {
      return invalidGrant();
    }
    const record = await deps.store.claimCode(sha256Hex(code), nowIso);
    if (
      !record ||
      !secretEqual(record.clientId, client.clientId) ||
      !secretEqual(record.redirectUri, redirectUri) ||
      !pkceChallengeMatches(verifier, record.codeChallenge)
    ) {
      return invalidGrant();
    }
    return tokenSuccess(
      await issueGrant(
        deps.store,
        {
          workosUserId: record.workosUserId,
          email: record.email,
          emailVerified: record.emailVerified,
        },
        client.clientId,
        now,
      ),
    );
  }

  if (grantType === 'refresh_token') {
    const refreshToken = readFormField(input.body, 'refresh_token');
    if (!refreshToken || !refreshToken.startsWith(MCP_OAUTH_REFRESH_PREFIX)) {
      return invalidGrant();
    }
    const grantId = await deps.store.findGrantIdByRefreshHash(sha256Hex(refreshToken));
    if (!grantId) {
      return invalidGrant();
    }
    const grant = await deps.store.readGrant(grantId);
    if (
      !grant ||
      grant.revoked ||
      grant.refreshExpiresAt <= nowIso ||
      !secretEqual(grant.clientId, client.clientId) ||
      !secretEqual(grant.refreshTokenHash, sha256Hex(refreshToken))
    ) {
      return invalidGrant();
    }
    const accessToken = randomMcpOauthAccessToken();
    const added = await deps.store.addAccessToken(
      grant.id,
      sha256Hex(accessToken),
      addSecondsIso(now, MCP_OAUTH_ACCESS_TTL_SECONDS),
      nowIso,
    );
    if (!added) {
      return invalidGrant();
    }
    return tokenSuccess({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: MCP_OAUTH_ACCESS_TTL_SECONDS,
      refresh_token: refreshToken,
    });
  }

  return { kind: 'json', status: 400, body: { error: 'unsupported_grant_type' } };
}

export async function revokeMcpOauthToken(
  input: TokenRequestInput,
  deps: McpOauthFlowDeps,
): Promise<OauthEndpointResult> {
  const client = configuredClient(input.config);
  if (!client) {
    return { kind: 'json', status: 404, body: { error: 'not_found' } };
  }
  if (!resolvePresentedClient(input.config, input.basic, input.body)) {
    return invalidClient();
  }
  const token = readFormField(input.body, 'token');
  if (!token) {
    return { kind: 'empty', status: 200 };
  }

  let grantId: string | null = null;
  if (token.startsWith(MCP_OAUTH_ACCESS_PREFIX)) {
    const access = await deps.store.readAccessToken(sha256Hex(token));
    grantId = access?.grantId ?? null;
  } else if (token.startsWith(MCP_OAUTH_REFRESH_PREFIX)) {
    grantId = await deps.store.findGrantIdByRefreshHash(sha256Hex(token));
  }

  if (grantId) {
    const grant = await deps.store.readGrant(grantId);
    if (grant && secretEqual(grant.clientId, client.clientId)) {
      await deps.store.revokeGrant(grantId);
    }
  }
  return { kind: 'empty', status: 200 };
}

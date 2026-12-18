import crypto from 'node:crypto';

/** Opaque access tokens issued to the confidential Gemini MCP client. */
export const MCP_OAUTH_ACCESS_PREFIX = 'mcoat_';
/** Opaque refresh tokens for that client. Not accepted as API bearer tokens. */
export const MCP_OAUTH_REFRESH_PREFIX = 'mcort_';
const MCP_OAUTH_CODE_PREFIX = 'mcoc_';

export const MCP_OAUTH_ACCESS_TTL_SECONDS = 60 * 60;
export const MCP_OAUTH_REFRESH_TTL_SECONDS = 90 * 24 * 60 * 60;
export const MCP_OAUTH_CODE_TTL_SECONDS = 5 * 60;
export const MCP_OAUTH_TRANSACTION_TTL_SECONDS = 10 * 60;

const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{15,127}$/;
const PKCE_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
/**
 * Gemini's custom-connector state is an opaque encrypted value around 2,400
 * characters. RFC 6749 sets no maximum and requires that exact value on the
 * redirect. 512 both rejected the request and omitted state from the error
 * redirect, which Gemini reports as a missing state parameter.
 */
export const MAX_CLIENT_STATE_LENGTH = 4096;

export interface McpOauthIdentity {
  workosUserId: string;
  email: string | null;
  emailVerified: boolean;
}

export function isMcpOauthAccessToken(token: string): boolean {
  return token.startsWith(MCP_OAUTH_ACCESS_PREFIX);
}

export function isMcpOauthClientConfigured(config: {
  authMode: 'workos' | 'emulator';
  workosClientId: string | null;
  mcpOauthClientId: string | null;
  mcpOauthClientSecret: string | null;
  mcpOauthRedirectUris: readonly string[];
}): boolean {
  return (
    config.authMode === 'workos' &&
    config.workosClientId !== null &&
    config.mcpOauthClientId !== null &&
    config.mcpOauthClientSecret !== null &&
    config.mcpOauthRedirectUris.length > 0
  );
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Compares UTF-8 strings in constant time by hashing both sides first. */
export function secretEqual(left: string, right: string): boolean {
  const leftHash = crypto.createHash('sha256').update(left, 'utf8').digest();
  const rightHash = crypto.createHash('sha256').update(right, 'utf8').digest();
  return crypto.timingSafeEqual(leftHash, rightHash);
}

export function isValidMcpOauthClientId(value: string): boolean {
  return CLIENT_ID_PATTERN.test(value);
}

export function isValidMcpOauthClientSecret(value: string): boolean {
  return value.length >= 32 && value.length <= 256 && !/\s/.test(value);
}

export function parseMcpOauthRedirectUris(raw: string): string[] {
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    throw new Error(
      'MCP_OAUTH_REDIRECT_URIS is empty. Set one or more comma-separated absolute redirect URIs.',
    );
  }

  const unique: string[] = [];
  for (const part of parts) {
    let url: URL;
    try {
      url = new URL(part);
    } catch {
      throw new Error('MCP_OAUTH_REDIRECT_URIS contains an invalid URL.');
    }
    if (url.username.length > 0 || url.password.length > 0 || url.hash.length > 0) {
      throw new Error(
        'MCP_OAUTH_REDIRECT_URIS entries must not include credentials or a fragment.',
      );
    }
    if (url.search.length > 0) {
      throw new Error('MCP_OAUTH_REDIRECT_URIS entries must not include a query string.');
    }
    const localhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    const httpsOk = url.protocol === 'https:';
    const httpLocal = url.protocol === 'http:' && localhost;
    if (!httpsOk && !httpLocal) {
      throw new Error('MCP_OAUTH_REDIRECT_URIS entries must be https URLs.');
    }
    if (!unique.includes(part)) {
      unique.push(part);
    }
  }
  return unique;
}

export function isAllowedMcpOauthRedirect(
  redirectUri: string,
  allowed: readonly string[],
): boolean {
  return allowed.some((entry) => secretEqual(entry, redirectUri));
}

export function isValidPkceValue(value: string): boolean {
  return PKCE_PATTERN.test(value);
}

export function isValidClientState(value: string): boolean {
  return value.length > 0 && value.length <= MAX_CLIENT_STATE_LENGTH;
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

export function createPkcePair(): PkcePair {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return {
    verifier,
    challenge: pkceS256Challenge(verifier),
  };
}

export function pkceS256Challenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

export function pkceChallengeMatches(verifier: string, challenge: string): boolean {
  if (!isValidPkceValue(verifier) || !isValidPkceValue(challenge)) {
    return false;
  }
  return secretEqual(pkceS256Challenge(verifier), challenge);
}

export function randomMcpOauthState(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function randomMcpOauthAccessToken(): string {
  return `${MCP_OAUTH_ACCESS_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function randomMcpOauthRefreshToken(): string {
  return `${MCP_OAUTH_REFRESH_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function randomMcpOauthCode(): string {
  return `${MCP_OAUTH_CODE_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

export function randomMcpOauthGrantId(): string {
  return `grant_${crypto.randomBytes(16).toString('base64url')}`;
}

export function addSecondsIso(now: Date, seconds: number): string {
  return new Date(now.getTime() + seconds * 1000).toISOString();
}

export interface McpOauthAuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  revocation_endpoint: string;
  response_types_supported: ['code'];
  grant_types_supported: ['authorization_code', 'refresh_token'];
  code_challenge_methods_supported: ['S256'];
  token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'];
  scopes_supported: ['openid', 'profile', 'email', 'offline_access'];
}

export function buildMcpOauthAuthorizationServerMetadata(
  origin: string,
): McpOauthAuthorizationServerMetadata {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
  };
}

export function buildWorkosAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL('https://api.workos.com/user_management/authorize');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('provider', 'authkit');
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', input.state);
  return url.toString();
}

export function appendOAuthQuery(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value.length > 0) {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

export interface PresentedOauthClient {
  clientId: string;
  clientSecret: string;
}

export function parseBasicClientCredentials(
  authorizationHeader: string | undefined,
): PresentedOauthClient | null {
  if (authorizationHeader === undefined) {
    return null;
  }
  const match = /^Basic\s+(\S+)$/i.exec(authorizationHeader.trim());
  const encoded = match?.[1];
  if (!encoded) {
    return null;
  }
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.includes('\uFFFD')) {
    return null;
  }
  const separator = decoded.indexOf(':');
  if (separator <= 0) {
    return null;
  }
  try {
    const clientId = decodeURIComponent(decoded.slice(0, separator));
    const clientSecret = decodeURIComponent(decoded.slice(separator + 1));
    if (clientId.length === 0 || clientSecret.length === 0) {
      return null;
    }
    return { clientId, clientSecret };
  } catch {
    return null;
  }
}

export function readFormField(body: unknown, key: string): string | undefined {
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

import {
  isValidMcpOauthClientId,
  isValidMcpOauthClientSecret,
  parseMcpOauthRedirectUris,
} from './lib/mcpOauth.js';

export type AuthMode = 'workos' | 'emulator';

export interface AppConfig {
  authMode: AuthMode;
  householdTimezone: string;
  autoArchiveDays: number;
  workosClientId: string | null;
  workosJwksUrl: string | null;
  workosIssuer: string | null;
  /** Confidential MCP OAuth client. Null unless id, secret, and redirect URIs are all set. */
  mcpOauthClientId: string | null;
  mcpOauthClientSecret: string | null;
  mcpOauthRedirectUris: readonly string[];
  webhookEncryptionKey: string | null;
  backupBucket: string | null;
  vapidPublicKey: string | null;
  vapidPrivateKey: string | null;
  vapidSubject: string | null;
  publicAppOrigin: string | null;
  isEmulator: boolean;
  isTest: boolean;
}

const DEFAULT_HOUSEHOLD_TIMEZONE = 'UTC';
const DEFAULT_AUTO_ARCHIVE_DAYS = 30;

function optionalEnv(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidIanaTimezone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

function parseAuthMode(
  raw: string | undefined,
  isEmulator: boolean,
  workosJwksUrl: string | null,
): AuthMode {
  const explicit = optionalEnv(raw)?.toLowerCase();
  if (explicit === undefined) {
    // In local Firebase Functions Emulator, default to emulator auth mode when
    // WorkOS JWKS is not configured so emulator test/dev workflows work without
    // requiring untracked .env files. Outside the emulator, always fail-closed
    // to 'workos'.
    return isEmulator && workosJwksUrl === null ? 'emulator' : 'workos';
  }
  if (explicit === 'workos' || explicit === 'emulator') {
    return explicit;
  }
  throw new Error(`Invalid AUTH_MODE "${explicit}". Expected "workos" or "emulator".`);
}

function parseAutoArchiveDays(raw: string | undefined): number {
  const trimmed = optionalEnv(raw);
  if (trimmed === null) {
    return DEFAULT_AUTO_ARCHIVE_DAYS;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid AUTO_ARCHIVE_DAYS "${trimmed}". Expected a positive integer.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid AUTO_ARCHIVE_DAYS "${trimmed}". Expected an integer >= 1.`);
  }
  return parsed;
}

function parseHouseholdTimezone(raw: string | undefined): string {
  const tz = optionalEnv(raw) ?? DEFAULT_HOUSEHOLD_TIMEZONE;
  if (!isValidIanaTimezone(tz)) {
    throw new Error(`Invalid HOUSEHOLD_TIMEZONE "${tz}". Expected a valid IANA timezone.`);
  }
  return tz;
}

/**
 * Enforces the hard security invariant that `AUTH_MODE=emulator` is strictly
 * prohibited outside Firebase Emulators (`FUNCTIONS_EMULATOR=true`) or test
 * environments (`NODE_ENV=test`).
 */
export function assertEmulatorAuthAllowed(
  config: Pick<AppConfig, 'authMode' | 'isEmulator' | 'isTest'>,
): void {
  if (config.authMode === 'emulator' && !config.isEmulator && !config.isTest) {
    throw new Error(
      'FATAL: AUTH_MODE=emulator is strictly prohibited outside Firebase Emulators (FUNCTIONS_EMULATOR=true) or test mode (NODE_ENV=test).',
    );
  }
}

function parseMcpOauthClient(env: NodeJS.ProcessEnv): {
  mcpOauthClientId: string | null;
  mcpOauthClientSecret: string | null;
  mcpOauthRedirectUris: readonly string[];
} {
  const clientId = optionalEnv(env.MCP_OAUTH_CLIENT_ID);
  const clientSecret = optionalEnv(env.MCP_OAUTH_CLIENT_SECRET);
  const redirectUris = optionalEnv(env.MCP_OAUTH_REDIRECT_URIS);
  if (clientId === null && clientSecret === null && redirectUris === null) {
    return {
      mcpOauthClientId: null,
      mcpOauthClientSecret: null,
      mcpOauthRedirectUris: [],
    };
  }
  if (clientId === null || clientSecret === null || redirectUris === null) {
    throw new Error(
      'MCP OAuth client requires MCP_OAUTH_CLIENT_ID, MCP_OAUTH_CLIENT_SECRET, and MCP_OAUTH_REDIRECT_URIS together.',
    );
  }
  if (!isValidMcpOauthClientId(clientId)) {
    throw new Error(
      'Invalid MCP_OAUTH_CLIENT_ID. Expected 16–128 characters of letters, digits, and . _ ~ -.',
    );
  }
  if (!isValidMcpOauthClientSecret(clientSecret)) {
    throw new Error(
      'Invalid MCP_OAUTH_CLIENT_SECRET. Expected 32–256 characters with no whitespace.',
    );
  }
  return {
    mcpOauthClientId: clientId,
    mcpOauthClientSecret: clientSecret,
    mcpOauthRedirectUris: parseMcpOauthRedirectUris(redirectUris),
  };
}

function parsePublicAppOrigin(raw: string | undefined): string | null {
  const trimmed = optionalEnv(raw);
  if (trimmed === null) {
    return null;
  }
  const stripped = trimmed.replace(/\/+$/, '');
  return stripped.length > 0 ? stripped : null;
}

export function isPushConfigured(
  config: Pick<
    AppConfig,
    'vapidPublicKey' | 'vapidPrivateKey' | 'vapidSubject' | 'publicAppOrigin'
  >,
): boolean {
  return (
    config.vapidPublicKey !== null &&
    config.vapidPrivateKey !== null &&
    config.vapidSubject !== null &&
    config.publicAppOrigin !== null
  );
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const isEmulator = env.FUNCTIONS_EMULATOR === 'true';
  const isTest = env.NODE_ENV === 'test';
  const workosJwksUrl = optionalEnv(env.WORKOS_JWKS_URL);
  const mcpOauth = parseMcpOauthClient(env);

  const config: AppConfig = {
    authMode: parseAuthMode(env.AUTH_MODE, isEmulator, workosJwksUrl),
    householdTimezone: parseHouseholdTimezone(env.HOUSEHOLD_TIMEZONE),
    autoArchiveDays: parseAutoArchiveDays(env.AUTO_ARCHIVE_DAYS),
    workosClientId: optionalEnv(env.WORKOS_CLIENT_ID),
    workosJwksUrl,
    ...mcpOauth,
    workosIssuer: optionalEnv(env.WORKOS_ISSUER),
    webhookEncryptionKey: optionalEnv(env.WEBHOOK_ENCRYPTION_KEY),
    backupBucket: optionalEnv(env.BACKUP_BUCKET),
    vapidPublicKey: optionalEnv(env.VAPID_PUBLIC_KEY),
    vapidPrivateKey: optionalEnv(env.VAPID_PRIVATE_KEY),
    vapidSubject: optionalEnv(env.VAPID_SUBJECT),
    publicAppOrigin: parsePublicAppOrigin(env.PUBLIC_APP_ORIGIN),
    isEmulator,
    isTest,
  };

  assertEmulatorAuthAllowed(config);
  return config;
}

export function getConfig(): AppConfig {
  return readConfig(process.env);
}

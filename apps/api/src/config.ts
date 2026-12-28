import { parseWorkosAuthkitDomain } from './lib/workosConnect.js';

export type AuthMode = 'workos' | 'emulator';

export interface AppConfig {
  authMode: AuthMode;
  householdTimezone: string;
  autoArchiveDays: number;
  workosClientId: string | null;
  workosJwksUrl: string | null;
  workosIssuer: string | null;
  /** WorkOS AuthKit / Connect domain used as the OAuth 2.1 Authorization Server for `/mcp`. */
  workosAuthkitDomain: string | null;
  /** Optional WorkOS API key for Connect app name lookups and upstream authorization revocation. */
  workosApiKey: string | null;
  webhookEncryptionKey: string | null;
  backupBucket: string | null;
  vapidPublicKey: string | null;
  vapidPrivateKey: string | null;
  vapidSubject: string | null;
  publicAppOrigin: string | null;
  authCacheTtlMs: number;
  isEmulator: boolean;
  isTest: boolean;
}

const DEFAULT_HOUSEHOLD_TIMEZONE = 'UTC';
const DEFAULT_AUTO_ARCHIVE_DAYS = 30;
export const DEFAULT_AUTH_CACHE_TTL_MS = 60_000;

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

function parseAuthCacheTtlMs(raw: string | undefined, isEmulator: boolean): number {
  const trimmed = optionalEnv(raw);
  if (trimmed === null) {
    // The Firebase Functions Emulator spawns multiple worker processes for
    // concurrent requests (e.g. MCP GET + POST), so local in-process cache
    // eviction on one worker does not reach sibling workers during integration
    // tests. Default to 0 in the emulator unless explicitly overridden.
    return isEmulator ? 0 : DEFAULT_AUTH_CACHE_TTL_MS;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid AUTH_CACHE_TTL_MS "${trimmed}". Expected a non-negative integer.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid AUTH_CACHE_TTL_MS "${trimmed}". Expected an integer >= 0.`);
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

export function parsePublicAppOrigin(raw: string | undefined): string | null {
  const trimmed = optionalEnv(raw);
  if (trimmed === null) {
    return null;
  }

  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Invalid PUBLIC_APP_ORIGIN. Query strings and fragments are not allowed.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid PUBLIC_APP_ORIGIN "${trimmed}". Expected an absolute HTTP(S) origin URL.`,
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid PUBLIC_APP_ORIGIN "${trimmed}". Expected an http:// or https:// origin URL.`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error('Invalid PUBLIC_APP_ORIGIN. Credentials are not allowed.');
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error('Invalid PUBLIC_APP_ORIGIN. Query strings and fragments are not allowed.');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('Invalid PUBLIC_APP_ORIGIN. Expected an origin without a path.');
  }

  return parsed.origin;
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

  const config: AppConfig = {
    authMode: parseAuthMode(env.AUTH_MODE, isEmulator, workosJwksUrl),
    householdTimezone: parseHouseholdTimezone(env.HOUSEHOLD_TIMEZONE),
    autoArchiveDays: parseAutoArchiveDays(env.AUTO_ARCHIVE_DAYS),
    workosClientId: optionalEnv(env.WORKOS_CLIENT_ID),
    workosJwksUrl,
    workosIssuer: optionalEnv(env.WORKOS_ISSUER),
    workosAuthkitDomain: parseWorkosAuthkitDomain(env.WORKOS_AUTHKIT_DOMAIN),
    workosApiKey: optionalEnv(env.WORKOS_API_KEY),
    webhookEncryptionKey: optionalEnv(env.WEBHOOK_ENCRYPTION_KEY),
    backupBucket: optionalEnv(env.BACKUP_BUCKET),
    vapidPublicKey: optionalEnv(env.VAPID_PUBLIC_KEY),
    vapidPrivateKey: optionalEnv(env.VAPID_PRIVATE_KEY),
    vapidSubject: optionalEnv(env.VAPID_SUBJECT),
    publicAppOrigin: parsePublicAppOrigin(env.PUBLIC_APP_ORIGIN),
    authCacheTtlMs: parseAuthCacheTtlMs(env.AUTH_CACHE_TTL_MS, isEmulator),
    isEmulator,
    isTest,
  };

  assertEmulatorAuthAllowed(config);
  return config;
}

export function getConfig(): AppConfig {
  return readConfig(process.env);
}

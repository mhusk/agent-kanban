import { logCaughtError } from '../lib/errorLog.js';
import { AppError } from '../lib/errors.js';
import { buildWorkosConnectMetadataUrl } from '../lib/workosConnect.js';

const WORKOS_API_BASE = 'https://api.workos.com';
const DEFAULT_METADATA_TTL_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_AUTHORIZED_APP_PAGES = 10;

interface CachedMetadata {
  value: Record<string, unknown>;
  expiresAtMs: number;
}

const metadataCache = new Map<string, CachedMetadata>();

export function clearMetadataCacheForTests(): void {
  metadataCache.clear();
}

export interface FetchMetadataOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
}

/**
 * Fetches and briefly caches OAuth 2.0 Authorization Server Metadata from the
 * configured WorkOS AuthKit domain for older MCP clients that probe the MCP origin.
 */
export async function fetchWorkosAuthorizationServerMetadata(
  authkitDomain: string,
  options: FetchMetadataOptions = {},
): Promise<Record<string, unknown>> {
  const nowMs = (options.now ?? Date.now)();
  const ttlMs = options.ttlMs ?? DEFAULT_METADATA_TTL_MS;
  const cached = metadataCache.get(authkitDomain);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.value;
  }

  const fetchImpl = options.fetchFn ?? fetch;
  const metadataUrl = buildWorkosConnectMetadataUrl(authkitDomain);

  let response: Response;
  try {
    response = await fetchImpl(metadataUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    logCaughtError('Failed to fetch WorkOS authorization server metadata', error);
    throw new AppError(
      502,
      'OAUTH_METADATA_UNAVAILABLE',
      'Unable to fetch OAuth authorization server metadata',
    );
  }

  if (!response.ok) {
    throw new AppError(
      502,
      'OAUTH_METADATA_UNAVAILABLE',
      'Upstream OAuth authorization server metadata request failed',
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AppError(
      502,
      'OAUTH_METADATA_UNAVAILABLE',
      'Upstream OAuth authorization server metadata was not valid JSON',
    );
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    typeof (body as Record<string, unknown>).issuer !== 'string' ||
    typeof (body as Record<string, unknown>).authorization_endpoint !== 'string'
  ) {
    throw new AppError(
      502,
      'OAUTH_METADATA_UNAVAILABLE',
      'Upstream OAuth authorization server metadata was missing required fields',
    );
  }

  const value = body as Record<string, unknown>;
  metadataCache.set(authkitDomain, { value, expiresAtMs: nowMs + ttlMs });
  return value;
}

export interface WorkosAuthorizedApplication {
  applicationId: string;
  clientId: string;
  name: string;
}

function parseAuthorizedApplicationItem(item: unknown): WorkosAuthorizedApplication | null {
  if (typeof item !== 'object' || item === null) {
    return null;
  }
  const app = (item as { application?: unknown }).application;
  if (typeof app !== 'object' || app === null) {
    return null;
  }
  const appRecord = app as Record<string, unknown>;
  const applicationId = typeof appRecord.id === 'string' ? appRecord.id.trim() : '';
  const clientId = typeof appRecord.client_id === 'string' ? appRecord.client_id.trim() : '';
  const name = typeof appRecord.name === 'string' ? appRecord.name.trim() : '';
  if (applicationId.length === 0 || clientId.length === 0) {
    return null;
  }
  return { applicationId, clientId, name };
}

/**
 * Lists all WorkOS Connect applications authorized by `workosUserId`, following
 * cursor pagination up to `MAX_AUTHORIZED_APP_PAGES`.
 */
export async function listUserAuthorizedApplications(
  workosUserId: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<WorkosAuthorizedApplication[]> {
  const results: WorkosAuthorizedApplication[] = [];
  let afterCursor: string | null = null;

  for (let page = 0; page < MAX_AUTHORIZED_APP_PAGES; page += 1) {
    const url = new URL(
      `${WORKOS_API_BASE}/user_management/users/${encodeURIComponent(workosUserId)}/authorized_applications`,
    );
    url.searchParams.set('limit', '100');
    if (afterCursor !== null) {
      url.searchParams.set('after', afterCursor);
    }

    const response = await fetchFn(url.toString(), {
      method: 'GET',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`WorkOS authorized_applications GET failed with HTTP ${response.status}`);
    }

    const body = (await response.json()) as {
      data?: unknown;
      list_metadata?: { after?: unknown };
    };
    const items = Array.isArray(body.data) ? body.data : [];
    for (const item of items) {
      const parsed = parseAuthorizedApplicationItem(item);
      if (parsed !== null) {
        results.push(parsed);
      }
    }

    const nextAfter = body.list_metadata?.after;
    if (typeof nextAfter === 'string' && nextAfter.length > 0) {
      afterCursor = nextAfter;
    } else {
      break;
    }
  }

  return results;
}

/**
 * Finds the authorized WorkOS Connect application matching `oauthClientId`.
 * Fails softly (logs and returns `null`) so MCP tool traffic is never blocked by
 * transient WorkOS Management API errors.
 */
export async function findUserAuthorizedApplicationByClientId(
  workosUserId: string,
  oauthClientId: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<WorkosAuthorizedApplication | null> {
  try {
    const apps = await listUserAuthorizedApplications(workosUserId, apiKey, fetchFn);
    return apps.find((app) => app.clientId === oauthClientId) ?? null;
  } catch (error) {
    logCaughtError('Failed to look up WorkOS authorized application', error);
    return null;
  }
}

/**
 * Revokes a user's authorization for a WorkOS Connect application so its refresh
 * tokens stop working upstream. Returns `true` for 200, 204, or 404 (already gone).
 */
export async function revokeUserAuthorizedApplication(
  workosUserId: string,
  applicationId: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  const url = `${WORKOS_API_BASE}/user_management/users/${encodeURIComponent(workosUserId)}/authorized_applications/${encodeURIComponent(applicationId)}`;
  try {
    const response = await fetchFn(url, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 200 || response.status === 204 || response.status === 404) {
      return true;
    }
    logCaughtError(
      `WorkOS authorized application revocation failed with HTTP ${response.status}`,
      new Error(`Unexpected HTTP status ${response.status}`),
    );
    return false;
  } catch (error) {
    logCaughtError('Failed to revoke WorkOS authorized application', error);
    return false;
  }
}

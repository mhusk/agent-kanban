import type { AppConfig } from '../config.js';
import {
  isMcpOauthAccessToken,
  isMcpOauthClientConfigured,
  secretEqual,
  sha256Hex,
  type McpOauthIdentity,
} from '../lib/mcpOauth.js';
import type { McpOauthStore } from './mcpOauthStore.js';

export async function resolveMcpOauthAccessIdentity(
  token: string,
  config: AppConfig,
  store: McpOauthStore,
  now: Date = new Date(),
): Promise<McpOauthIdentity | null> {
  if (!isMcpOauthClientConfigured(config) || !isMcpOauthAccessToken(token)) {
    return null;
  }
  const clientId = config.mcpOauthClientId;
  if (clientId === null) {
    return null;
  }
  const nowIso = now.toISOString();
  const accessHash = sha256Hex(token);
  const access = await store.readAccessToken(accessHash);
  if (!access) {
    return null;
  }
  if (access.expiresAt <= nowIso) {
    await store.deleteAccessToken(accessHash);
    return null;
  }
  const grant = await store.readGrant(access.grantId);
  if (
    !grant ||
    grant.revoked ||
    grant.refreshExpiresAt <= nowIso ||
    !secretEqual(grant.clientId, clientId)
  ) {
    await store.deleteAccessToken(accessHash);
    return null;
  }
  return {
    workosUserId: grant.workosUserId,
    email: grant.email,
    emailVerified: grant.emailVerified,
  };
}

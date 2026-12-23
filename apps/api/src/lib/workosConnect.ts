import crypto from 'node:crypto';

const MAX_PLATFORM_NAME_LENGTH = 100;
const MAX_CLIENT_INFO_NAME_LENGTH = 120;

const CLIENT_INFO_SLUG_NAMES: Readonly<Record<string, string>> = {
  antigravity: 'Antigravity',
  'google-antigravity': 'Antigravity',
  'claude-ai': 'Claude',
  claude: 'Claude',
  'claude-desktop': 'Claude Desktop',
  'claude-code': 'Claude Code',
  chatgpt: 'ChatGPT',
  codex: 'Codex',
  'openai-codex': 'Codex',
  gemini: 'Gemini',
  'gemini-app': 'Gemini',
  'google-gemini': 'Gemini',
  'meta-muse': 'Meta Muse',
  muse: 'Meta Muse',
  grok: 'GrokBot',
  grokbot: 'GrokBot',
  'grok-bot': 'GrokBot',
};

const GENERIC_CLIENT_INFO_NAMES = new Set(['mcp', 'mcp-client', 'mcp client', 'client']);

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength).trim() : value;
}

/**
 * Validates and normalizes `WORKOS_AUTHKIT_DOMAIN` as an HTTPS origin (no credentials,
 * query string, fragment, or non-root pathname). Trailing slashes are stripped.
 */
export function parseWorkosAuthkitDomain(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid WORKOS_AUTHKIT_DOMAIN "${trimmed}". Expected an absolute HTTPS origin.`,
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Invalid WORKOS_AUTHKIT_DOMAIN "${trimmed}". Expected an https:// origin URL.`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error('Invalid WORKOS_AUTHKIT_DOMAIN. Credentials are not allowed.');
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error('Invalid WORKOS_AUTHKIT_DOMAIN. Query strings and fragments are not allowed.');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('Invalid WORKOS_AUTHKIT_DOMAIN. Expected an origin without a path.');
  }

  return parsed.origin;
}

export function buildWorkosConnectJwksUrl(authkitDomain: string): string {
  return `${authkitDomain}/oauth2/jwks`;
}

export function buildWorkosConnectMetadataUrl(authkitDomain: string): string {
  return `${authkitDomain}/.well-known/oauth-authorization-server`;
}

export function resolveMcpResourceUri(origin: string, publicAppOrigin: string | null): string {
  const base = (publicAppOrigin ?? origin).replace(/\/+$/, '');
  return `${base}/mcp`;
}

export function oauthConnectionDocId(ownerUserId: string, oauthClientId: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${ownerUserId}\0${oauthClientId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `conn-oauth-${digest}`;
}

function readInitializeClientName(message: unknown): string | null {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return null;
  }
  const record = message as { method?: unknown; params?: unknown };
  if (record.method !== 'initialize') {
    return null;
  }
  if (typeof record.params !== 'object' || record.params === null || Array.isArray(record.params)) {
    return null;
  }
  const clientInfo = (record.params as { clientInfo?: unknown }).clientInfo;
  if (typeof clientInfo !== 'object' || clientInfo === null || Array.isArray(clientInfo)) {
    return null;
  }
  const name = (clientInfo as { name?: unknown }).name;
  if (typeof name !== 'string') {
    return null;
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return truncate(trimmed, MAX_CLIENT_INFO_NAME_LENGTH);
}

/** Extracts `params.clientInfo.name` from an MCP JSON-RPC `initialize` request body. */
export function extractMcpInitializeClientName(body: unknown): string | null {
  if (Array.isArray(body)) {
    if (body.length !== 1) {
      return null;
    }
    return readInitializeClientName(body[0]);
  }
  return readInitializeClientName(body);
}

function normalizeClientInfoName(clientInfoName: string | null | undefined): string | null {
  const trimmed = clientInfoName?.trim() ?? '';
  if (trimmed.length === 0) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (GENERIC_CLIENT_INFO_NAMES.has(lower)) {
    return null;
  }
  const mapped = CLIENT_INFO_SLUG_NAMES[lower];
  if (mapped !== undefined) {
    return mapped;
  }
  return truncate(trimmed, MAX_PLATFORM_NAME_LENGTH);
}

function friendlyCimdName(clientId: string): string | null {
  if (!clientId.startsWith('https://')) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  const hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = url.pathname.toLowerCase();

  if (hostname === 'chatgpt.com' || hostname.endsWith('.chatgpt.com')) {
    return pathname.includes('/codex/') ? 'Codex' : 'ChatGPT';
  }
  if (
    hostname === 'claude.ai' ||
    hostname === 'anthropic.com' ||
    hostname.endsWith('.anthropic.com')
  ) {
    return 'Claude';
  }
  if (hostname === 'antigravity.google' || hostname.endsWith('.antigravity.google')) {
    return 'Antigravity';
  }
  if (hostname === 'gemini.google.com' || hostname.endsWith('.gemini.google.com')) {
    return 'Gemini';
  }
  if (hostname === 'grok.com' || hostname.endsWith('.grok.com') || hostname === 'x.ai') {
    return 'GrokBot';
  }
  if (hostname === 'muse.meta.com' || hostname === 'meta.ai' || hostname.endsWith('.meta.ai')) {
    return 'Meta Muse';
  }
  if (hostname.length === 0) {
    return null;
  }
  return truncate(hostname, MAX_PLATFORM_NAME_LENGTH);
}

/**
 * Derives a human-readable platform name for an auto-created OAuth MCP connection.
 * Priority:
 * 1. Official WorkOS Connect application name (when `WORKOS_API_KEY` is configured)
 * 2. Non-generic MCP `initialize` `params.clientInfo.name`
 * 3. Friendly CIMD HTTPS URL / domain mapping
 * 4. Shortened `client_id` fallback
 */
export function deriveOauthHarnessPlatformName(input: {
  workosAppName?: string | null;
  clientInfoName?: string | null;
  clientId: string;
}): string {
  const workosName = input.workosAppName?.trim() ?? '';
  if (workosName.length > 0) {
    return truncate(workosName, MAX_PLATFORM_NAME_LENGTH);
  }

  const normalizedClientInfo = normalizeClientInfoName(input.clientInfoName);
  if (normalizedClientInfo !== null) {
    return normalizedClientInfo;
  }

  const trimmedClientId = input.clientId.trim();
  const cimdName = friendlyCimdName(trimmedClientId);
  if (cimdName !== null) {
    return cimdName;
  }

  if (trimmedClientId.length > 0) {
    return truncate(`OAuth MCP (${trimmedClientId.slice(0, 16)})`, MAX_PLATFORM_NAME_LENGTH);
  }
  return 'OAuth Client';
}

/** Returns a compact display hint for an OAuth client ID (domain for CIMD URLs, prefix otherwise). */
export function formatOauthClientIdHint(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.startsWith('https://')) {
    try {
      const url = new URL(trimmed);
      return url.hostname.replace(/^www\./, '');
    } catch {
      return trimmed.slice(0, 24);
    }
  }
  if (trimmed.length <= 24) {
    return trimmed;
  }
  return `${trimmed.slice(0, 20)}…`;
}

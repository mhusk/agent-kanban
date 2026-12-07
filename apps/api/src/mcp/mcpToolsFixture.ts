/**
 * Pins the MCP tools/list payload to SHARED_VERSION.
 * Grok Bot caches tools/list until that version changes, so a schema edit must bump both.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SHARED_VERSION } from '@agent-kanban/shared';
import { createMcpServer } from './server.js';
import type { AuthContext } from '../types/express.js';

export const MCP_TOOLS_FIXTURE_RELATIVE = 'apps/api/fixtures/mcp-tools-version.json';

const UPDATE_COMMAND = 'pnpm mcp:tools-fixture';

const FINGERPRINT_AUTH: AuthContext = {
  userId: 'user-fixture',
  ownerUserId: 'user-fixture',
  role: 'member',
  actorType: 'human',
  displayName: 'Fixture User',
  handle: 'fixture',
  email: 'fixture@example.test',
  workosUserId: null,
};

export interface McpToolsFixture {
  version: string;
  toolsHash: string;
  previousVersion: string;
  previousToolsHash: string;
}

export type McpToolsFixturePlan =
  | { action: 'unchanged'; fixture: McpToolsFixture }
  | { action: 'write'; fixture: McpToolsFixture }
  | { action: 'reject'; message: string };

type ListedTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];

export function mcpToolsFixturePath(): string {
  return fileURLToPath(new URL('../../fixtures/mcp-tools-version.json', import.meta.url));
}

function compareKeys(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function stableNormalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stableNormalize(entry));
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => compareKeys(left, right));
    const normalized: Record<string, unknown> = {};
    for (const [key, entry] of entries) {
      normalized[key] = stableNormalize(entry);
    }
    return normalized;
  }
  return value;
}

/** Canonical JSON for tools/list: wire-safe values, sorted object keys, stable arrays. */
export function stableToolsJson(tools: unknown): string {
  const wired = JSON.parse(JSON.stringify(tools)) as unknown;
  return JSON.stringify(stableNormalize(wired));
}

export function hashToolsJson(toolsJson: string): string {
  return createHash('sha256').update(toolsJson).digest('hex');
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isMcpToolsFixture(value: unknown): value is McpToolsFixture {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    isNonEmptyString(record.version) &&
    isSha256(record.toolsHash) &&
    isNonEmptyString(record.previousVersion) &&
    isSha256(record.previousToolsHash)
  );
}

export function readMcpToolsFixture(): McpToolsFixture {
  const fixturePath = mcpToolsFixturePath();
  const parsed: unknown = JSON.parse(readFileSync(fixturePath, 'utf8'));
  if (!isMcpToolsFixture(parsed)) {
    throw new Error(
      `Invalid MCP tools fixture at ${MCP_TOOLS_FIXTURE_RELATIVE}. Expected { version, toolsHash, previousVersion, previousToolsHash }.`,
    );
  }
  return parsed;
}

function bumpMessage(actualToolsHash: string): string {
  return `MCP tools/list changed (sha256 ${actualToolsHash}). Bump SHARED_VERSION and update the tools fixture with \`${UPDATE_COMMAND}\`.`;
}

/**
 * Returns a failure message when the committed hash/version pair does not describe the current tools.
 * A hash change that leaves the version untouched fails here too.
 */
export function mcpToolsFixtureMismatch(input: {
  sharedVersion: string;
  actualToolsHash: string;
  fixture: McpToolsFixture;
}): string | null {
  const { sharedVersion, actualToolsHash, fixture } = input;

  if (actualToolsHash !== fixture.toolsHash && sharedVersion === fixture.version) {
    return bumpMessage(actualToolsHash);
  }

  if (actualToolsHash !== fixture.toolsHash) {
    return `MCP tools fixture hash is stale (fixture ${fixture.toolsHash}, current ${actualToolsHash}). Bump SHARED_VERSION and update the tools fixture with \`${UPDATE_COMMAND}\`.`;
  }

  if (sharedVersion !== fixture.version) {
    return `Tools fixture version is ${fixture.version} but SHARED_VERSION is ${sharedVersion}. Bump SHARED_VERSION and update the tools fixture with \`${UPDATE_COMMAND}\`.`;
  }

  if (
    fixture.toolsHash !== fixture.previousToolsHash &&
    fixture.version === fixture.previousVersion
  ) {
    return `The tools hash fixture changed but the version did not (still ${fixture.version}). Bump SHARED_VERSION and update the tools fixture with \`${UPDATE_COMMAND}\`.`;
  }

  return null;
}

function baselineFixture(version: string, toolsHash: string): McpToolsFixture {
  return {
    version,
    toolsHash,
    previousVersion: version,
    previousToolsHash: toolsHash,
  };
}

export function planMcpToolsFixtureUpdate(input: {
  sharedVersion: string;
  actualToolsHash: string;
  existing: McpToolsFixture | null;
}): McpToolsFixturePlan {
  const { sharedVersion, actualToolsHash, existing } = input;

  if (existing === null) {
    return { action: 'write', fixture: baselineFixture(sharedVersion, actualToolsHash) };
  }

  if (existing.version === sharedVersion && existing.toolsHash !== actualToolsHash) {
    return { action: 'reject', message: bumpMessage(actualToolsHash) };
  }

  if (existing.version === sharedVersion && existing.toolsHash === actualToolsHash) {
    const message = mcpToolsFixtureMismatch({ sharedVersion, actualToolsHash, fixture: existing });
    if (message !== null) {
      return { action: 'reject', message };
    }
    return { action: 'unchanged', fixture: existing };
  }

  const fixture: McpToolsFixture = {
    version: sharedVersion,
    toolsHash: actualToolsHash,
    previousVersion: existing.version,
    previousToolsHash: existing.toolsHash,
  };
  const message = mcpToolsFixtureMismatch({ sharedVersion, actualToolsHash, fixture });
  if (message !== null) {
    return { action: 'reject', message };
  }
  return { action: 'write', fixture };
}

export async function listMcpTools(): Promise<ListedTool[]> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(FINGERPRINT_AUTH);
  const client = new Client({ name: 'mcp-tools-fingerprint', version: '0.0.0' });
  try {
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    const listed = await client.listTools();
    return listed.tools;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

export async function hashMcpToolsList(): Promise<{ toolsHash: string; toolCount: number }> {
  const first = await listMcpTools();
  const second = await listMcpTools();
  if (first.length === 0) {
    throw new Error('MCP tools/list returned no tools.');
  }
  const firstJson = stableToolsJson(first);
  const secondJson = stableToolsJson(second);
  if (firstJson !== secondJson) {
    throw new Error(
      'MCP tools/list JSON is not deterministic, so it cannot be pinned to SHARED_VERSION.',
    );
  }
  return { toolsHash: hashToolsJson(firstJson), toolCount: first.length };
}

export async function applyMcpToolsFixtureUpdate(): Promise<
  | { action: 'unchanged'; fixture: McpToolsFixture }
  | { action: 'written'; fixture: McpToolsFixture }
  | { action: 'reject'; message: string }
> {
  const { toolsHash } = await hashMcpToolsList();
  const existing = existsSync(mcpToolsFixturePath()) ? readMcpToolsFixture() : null;
  const plan = planMcpToolsFixtureUpdate({
    sharedVersion: SHARED_VERSION,
    actualToolsHash: toolsHash,
    existing,
  });

  switch (plan.action) {
    case 'unchanged':
    case 'reject':
      return plan;
    case 'write': {
      const fixturePath = mcpToolsFixturePath();
      mkdirSync(dirname(fixturePath), { recursive: true });
      writeFileSync(fixturePath, `${JSON.stringify(plan.fixture, null, 2)}\n`);
      return { action: 'written', fixture: plan.fixture };
    }
    default: {
      const unexpected: never = plan;
      throw new Error(`Unexpected MCP tools fixture plan: ${JSON.stringify(unexpected)}`);
    }
  }
}

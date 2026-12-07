import { SHARED_VERSION } from '@agent-kanban/shared';
import { describe, expect, it } from 'vitest';
import {
  hashMcpToolsList,
  mcpToolsFixtureMismatch,
  planMcpToolsFixtureUpdate,
  readMcpToolsFixture,
  stableToolsJson,
  type McpToolsFixture,
} from '../mcp/mcpToolsFixture.js';

const SAMPLE_HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);

function fixture(overrides: Partial<McpToolsFixture> = {}): McpToolsFixture {
  return {
    version: '0.3.0',
    toolsHash: SAMPLE_HASH,
    previousVersion: '0.3.0',
    previousToolsHash: SAMPLE_HASH,
    ...overrides,
  };
}

describe('MCP tools/list version pin', () => {
  it('hashes the in-memory tools/list and matches the fixture for SHARED_VERSION', async () => {
    const { toolsHash, toolCount } = await hashMcpToolsList();
    expect(toolCount).toBeGreaterThan(0);

    const committed = readMcpToolsFixture();
    const message = mcpToolsFixtureMismatch({
      sharedVersion: SHARED_VERSION,
      actualToolsHash: toolsHash,
      fixture: committed,
    });
    expect(message, message ?? 'tools fixture matches SHARED_VERSION').toBeNull();
    expect(committed.version).toBe(SHARED_VERSION);
    expect(committed.toolsHash).toBe(toolsHash);
  });

  it('fails when tools change without a fixture update', () => {
    const message = mcpToolsFixtureMismatch({
      sharedVersion: '0.3.0',
      actualToolsHash: OTHER_HASH,
      fixture: fixture(),
    });
    expect(message).toContain('Bump SHARED_VERSION');
    expect(message).toContain('update the tools fixture');
    expect(message).toContain('pnpm mcp:tools-fixture');
  });

  it('fails when the hash fixture changes but the version does not', () => {
    const message = mcpToolsFixtureMismatch({
      sharedVersion: '0.3.0',
      actualToolsHash: OTHER_HASH,
      fixture: fixture({
        toolsHash: OTHER_HASH,
        previousToolsHash: SAMPLE_HASH,
        previousVersion: '0.3.0',
      }),
    });
    expect(message).toContain('hash fixture changed but the version did not');
    expect(message).toContain('Bump SHARED_VERSION');
    expect(message).toContain('update the tools fixture');
  });

  it('fails when the fixture hash matches but its version does not match SHARED_VERSION', () => {
    const message = mcpToolsFixtureMismatch({
      sharedVersion: '0.4.0',
      actualToolsHash: SAMPLE_HASH,
      fixture: fixture({ version: '0.3.0' }),
    });
    expect(message).toContain('but SHARED_VERSION is');
    expect(message).toContain('Bump SHARED_VERSION');
  });

  it('refuses to rewrite the fixture until SHARED_VERSION is bumped', () => {
    const rejected = planMcpToolsFixtureUpdate({
      sharedVersion: '0.3.0',
      actualToolsHash: OTHER_HASH,
      existing: fixture(),
    });
    expect(rejected.action).toBe('reject');
    if (rejected.action === 'reject') {
      expect(rejected.message).toContain('Bump SHARED_VERSION');
    }

    const written = planMcpToolsFixtureUpdate({
      sharedVersion: '0.4.0',
      actualToolsHash: OTHER_HASH,
      existing: fixture(),
    });
    expect(written).toEqual({
      action: 'write',
      fixture: {
        version: '0.4.0',
        toolsHash: OTHER_HASH,
        previousVersion: '0.3.0',
        previousToolsHash: SAMPLE_HASH,
      },
    });
  });

  it('sorts object keys so the tools hash ignores JSON key order', () => {
    const left = stableToolsJson([
      {
        name: 'list_cards',
        inputSchema: {
          type: 'object',
          properties: { b: { type: 'string' }, a: { type: 'number' } },
        },
      },
    ]);
    const right = stableToolsJson([
      {
        inputSchema: {
          properties: { a: { type: 'number' }, b: { type: 'string' } },
          type: 'object',
        },
        name: 'list_cards',
      },
    ]);
    expect(left).toBe(right);
  });
});

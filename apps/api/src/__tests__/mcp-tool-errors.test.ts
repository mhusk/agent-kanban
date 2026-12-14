import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { write } from 'firebase-functions/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listUsersHandler } from '../handlers/users.js';
import { AppError } from '../lib/errors.js';
import { createMcpServer } from '../mcp/server.js';

vi.mock('firebase-functions/logger', () => ({
  write: vi.fn(),
}));

vi.mock('../handlers/users.js', () => ({
  listUsersHandler: vi.fn(),
}));

const REQUEST_ID = 'req_test-1';
const SAFE_MESSAGE =
  'The server hit an unexpected error while running this tool. Retrying once is reasonable; if the same call fails again, stop retrying and report the server-side problem.';

const auth = {
  userId: 'user-alex',
  ownerUserId: 'user-alex',
  role: 'member' as const,
  actorType: 'human' as const,
  displayName: 'Alex Rivera',
  handle: 'alex',
  email: 'alex@example.test',
  workosUserId: null,
};

function sampleApiKey(): string {
  return ['ak', 'example1', 'a'.repeat(24)].join('_');
}

function parseToolError(result: unknown): {
  isError?: boolean;
  text: string;
  error: { code: string; message: string; details?: unknown };
} {
  const res = result as { content: Array<{ text?: string }>; isError?: boolean };
  const text = res.content[0]?.text ?? '';
  const parsed = JSON.parse(text) as {
    error: { code: string; message: string; details?: unknown };
  };
  return { isError: res.isError, text, error: parsed.error };
}

async function connectClient(
  requestId?: string,
  headerAgentName?: string,
): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createMcpServer(auth, { requestId, headerAgentName });
  const client = new Client({ name: 'mcp-tool-errors', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('MCP tool errors', () => {
  const listUsers = vi.mocked(listUsersHandler);

  beforeEach(() => {
    listUsers.mockReset();
    vi.mocked(write).mockClear();
  });

  afterEach(() => {
    vi.mocked(write).mockClear();
  });

  it('keeps AppError codes and messages and does not log them as internal failures', async () => {
    const session = await connectClient(REQUEST_ID);
    try {
      const missingId = parseToolError(
        await session.client.callTool({ name: 'get_card', arguments: {} }),
      );
      expect(missingId.isError).toBe(true);
      expect(missingId.error).toEqual({
        code: 'VALIDATION_ERROR',
        message: 'Either "cardId" or "id" is required',
      });

      listUsers.mockRejectedValue(
        new AppError(400, 'UNKNOWN_USER', 'Unknown user id or handle "casey"', {
          identifier: 'casey',
        }),
      );
      const unknownUser = parseToolError(
        await session.client.callTool({ name: 'list_users', arguments: {} }),
      );
      expect(unknownUser.isError).toBe(true);
      expect(unknownUser.error).toEqual({
        code: 'UNKNOWN_USER',
        message: 'Unknown user id or handle "casey"',
        details: { identifier: 'casey' },
      });

      listUsers.mockRejectedValue(
        new AppError(500, 'INTERNAL_ERROR', 'Unable to build the analytics window'),
      );
      const knownInternal = parseToolError(
        await session.client.callTool({ name: 'list_users', arguments: {} }),
      );
      expect(knownInternal.error).toEqual({
        code: 'INTERNAL_ERROR',
        message: 'Unable to build the analytics window',
      });
      expect(write).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it('returns INTERNAL_ERROR for an unexpected failure and logs redacted detail', async () => {
    const apiKey = sampleApiKey();
    const bearer = `Bearer ${'x'.repeat(32)}`;
    const email = 'alex@example.test';
    const firestoreDetail =
      '9 FAILED_PRECONDITION: The query requires an index. You can create it here: https://console.firebase.google.com/project/demo-agent-kanban/firestore/indexes';
    const failure = new Error(`${firestoreDetail} caller=${email} key=${apiKey} auth=${bearer}`);
    failure.name = 'FirebaseError';
    (failure as Error & { code: number }).code = 9;
    listUsers.mockRejectedValue(failure);

    const session = await connectClient(REQUEST_ID, 'Chief of Staff');
    try {
      const result = parseToolError(
        await session.client.callTool({ name: 'list_users', arguments: {} }),
      );
      expect(result.isError).toBe(true);
      expect(result.error).toEqual({
        code: 'INTERNAL_ERROR',
        message: `${SAFE_MESSAGE} Include request id ${REQUEST_ID}.`,
        details: { requestId: REQUEST_ID },
      });
      expect(result.text).not.toContain('FAILED_PRECONDITION');
      expect(result.text).not.toContain('console.firebase');
      expect(result.text).not.toContain(email);
      expect(result.text).not.toContain(apiKey);
      expect(result.text).not.toContain(bearer);

      expect(write).toHaveBeenCalledTimes(1);
      const logged = vi.mocked(write).mock.calls[0]?.[0] as {
        message: string;
        errorMessage?: string;
        stack?: string;
      };
      expect(logged).toMatchObject({
        severity: 'ERROR',
        tool: 'list_users',
        method: 'POST',
        route: '/mcp',
        requestId: REQUEST_ID,
        agentName: 'Chief of Staff',
        errorName: 'FirebaseError',
        errorCode: 9,
      });
      expect(logged.message).toContain(
        `[${REQUEST_ID}] Unhandled MCP tool error (tool list_users)`,
      );
      expect(logged.message).toContain('FAILED_PRECONDITION');
      expect(logged.errorMessage).toContain('[redacted-email]');
      expect(logged.errorMessage).toContain('[redacted-token]');
      expect(logged.errorMessage).toContain('Bearer [redacted]');
      expect(logged.errorMessage).not.toContain(email);
      expect(logged.errorMessage).not.toContain(apiKey);
      expect(logged.stack).not.toContain(email);
      expect(logged.stack).not.toContain(apiKey);
      expect(JSON.stringify(logged)).not.toContain(bearer);
    } finally {
      await session.close();
    }
  });

  it('does not log or return a thrown object payload', async () => {
    const privateNote = 'private-task-oat-milk';
    listUsers.mockRejectedValue({ note: privateNote, token: sampleApiKey() });

    const session = await connectClient(REQUEST_ID);
    try {
      const result = parseToolError(
        await session.client.callTool({ name: 'list_users', arguments: {} }),
      );
      expect(result.error).toEqual({
        code: 'INTERNAL_ERROR',
        message: `${SAFE_MESSAGE} Include request id ${REQUEST_ID}.`,
        details: { requestId: REQUEST_ID },
      });
      expect(result.text).not.toContain(privateNote);
      expect(vi.mocked(write).mock.calls[0]?.[0]).toMatchObject({
        severity: 'ERROR',
        tool: 'list_users',
        errorName: 'NonError',
        errorMessage: 'thrown object',
      });
      expect(JSON.stringify(vi.mocked(write).mock.calls)).not.toContain(privateNote);
    } finally {
      await session.close();
    }
  });

  it('redacts a thrown string and omits an unsafe request id', async () => {
    const email = 'sam@example.test';
    listUsers.mockRejectedValue(`caller ${email} exploded`);

    const session = await connectClient('not a safe id');
    try {
      const result = parseToolError(
        await session.client.callTool({ name: 'list_users', arguments: {} }),
      );
      expect(result.error).toEqual({
        code: 'INTERNAL_ERROR',
        message: SAFE_MESSAGE,
      });
      expect(result.text).not.toContain(email);
      expect(result.text).not.toContain('not a safe id');
      const logged = vi.mocked(write).mock.calls[0]?.[0] as { message: string };
      expect(logged).toMatchObject({
        severity: 'ERROR',
        tool: 'list_users',
        errorName: 'NonError',
        errorMessage: 'caller [redacted-email] exploded',
      });
      expect(logged.message.startsWith('Unhandled MCP tool error')).toBe(true);
      expect(JSON.stringify(logged)).not.toContain('not a safe id');
      expect(JSON.stringify(logged)).not.toContain(email);
    } finally {
      await session.close();
    }
  });

  it('omits the request id when the server was not given one', async () => {
    listUsers.mockRejectedValue(new Error('9 FAILED_PRECONDITION: missing index'));

    const session = await connectClient();
    try {
      const result = parseToolError(
        await session.client.callTool({ name: 'list_users', arguments: {} }),
      );
      expect(result.error).toEqual({
        code: 'INTERNAL_ERROR',
        message: SAFE_MESSAGE,
      });
      expect(result.text).not.toContain('FAILED_PRECONDITION');
      const logged = vi.mocked(write).mock.calls[0]?.[0] as {
        message: string;
        errorMessage?: string;
        requestId?: string;
      };
      expect(logged.errorMessage).toBe('9 FAILED_PRECONDITION: missing index');
      expect(logged.message).toContain('Unhandled MCP tool error (tool list_users)');
      expect(logged.requestId).toBeUndefined();
    } finally {
      await session.close();
    }
  });
});

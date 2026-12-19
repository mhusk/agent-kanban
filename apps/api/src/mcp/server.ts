import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { APP_NAME, SHARED_VERSION } from '@agent-kanban/shared';
import { logCaughtError } from '../lib/errorLog.js';
import { AppError } from '../lib/errors.js';
import { MCP_PAGE_BYTE_BUDGET } from '../lib/responseBudget.js';
import type { AuthContext } from '../types/express.js';
import { registerBulkTools } from './tools/bulk.js';
import { registerCardItemTools } from './tools/cardItems.js';
import { registerCardReadTools } from './tools/cardsRead.js';
import { registerCardWriteTools } from './tools/cardsWrite.js';
import { registerEventsAndWebhookTools } from './tools/eventsAndWebhooks.js';
import { registerNoteTools } from './tools/notes.js';
import type { CreateMcpServerOptions, McpToolContext } from './tools/shared.js';
import { registerWorkspaceTools } from './tools/workspace.js';

export type { CreateMcpServerOptions };

const MAX_AGENT_NAME_LENGTH = 120;
export const DEFAULT_MCP_MAX_RESPONSE_BYTES = 18_000;
const MCP_DEFAULT_PAGE_LIMIT = 25;
const activeToolName = new AsyncLocalStorage<string>();

/**
 * Stamps `actorType: 'agent'` on every `/mcp` invocation (including OAuth 2.1 JWT
 * callers) so MCP writes obey agent attribution and loop suppression.
 */
export function toMcpAgentAuth(
  baseAuth: AuthContext,
  headerAgentName?: string,
  argAgentName?: string,
): AuthContext {
  const resolvedAgentName = (
    argAgentName?.trim() ||
    headerAgentName?.trim() ||
    baseAuth.agentName?.trim() ||
    'MCP Client'
  ).slice(0, MAX_AGENT_NAME_LENGTH);
  const resolvedPlatform = (baseAuth.platform?.trim() || 'MCP').slice(0, MAX_AGENT_NAME_LENGTH);

  return {
    ...baseAuth,
    actorType: 'agent',
    agentName: resolvedAgentName,
    platform: resolvedPlatform,
  };
}

export function okToolResult(
  data: unknown,
  maxResponseBytes: number = DEFAULT_MCP_MAX_RESPONSE_BYTES,
) {
  const text = JSON.stringify(data);
  const sizeBytes = Buffer.byteLength(text, 'utf8');
  if (sizeBytes > maxResponseBytes) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: {
              code: 'RESPONSE_TOO_LARGE',
              message:
                'Tool response exceeds maximum safe size; use pagination (limit/cursor) or compact view.',
              details: { sizeBytes, maxBytes: maxResponseBytes },
            },
          }),
        },
      ],
    };
  }

  return {
    content: [{ type: 'text' as const, text }],
  };
}

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const UNEXPECTED_TOOL_ERROR_MESSAGE =
  'The server hit an unexpected error while running this tool. Retrying once is reasonable; if the same call fails again, stop retrying and report the server-side problem.';

function safeRequestId(requestId: string | undefined): string | undefined {
  if (requestId !== undefined && SAFE_REQUEST_ID_PATTERN.test(requestId)) {
    return requestId;
  }
  return undefined;
}

function logUnexpectedToolError(
  error: unknown,
  requestId: string | undefined,
  agentName: string | undefined,
): void {
  logCaughtError('Unhandled MCP tool error', error, {
    requestId,
    tool: activeToolName.getStore(),
    method: 'POST',
    route: '/mcp',
    agentName,
  });
}

function unexpectedToolErrorMessage(requestId: string | undefined): string {
  if (requestId === undefined) {
    return UNEXPECTED_TOOL_ERROR_MESSAGE;
  }
  return `${UNEXPECTED_TOOL_ERROR_MESSAGE} Include request id ${requestId}.`;
}

function errorToolResult(error: unknown, requestId?: string, agentName?: string) {
  if (error instanceof AppError) {
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({
            error: {
              code: error.code,
              message: error.message,
              ...(error.details !== undefined ? { details: error.details } : {}),
            },
          }),
        },
      ],
    };
  }

  logUnexpectedToolError(error, requestId, agentName);
  const id = safeRequestId(requestId);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          error: {
            code: 'INTERNAL_ERROR',
            message: unexpectedToolErrorMessage(id),
            ...(id !== undefined ? { details: { requestId: id } } : {}),
          },
        }),
      },
    ],
  };
}

async function runTool(
  fn: () => Promise<unknown>,
  maxResponseBytes: number | undefined,
  requestId: string | undefined,
  agentName: string | undefined,
) {
  try {
    return okToolResult(await fn(), maxResponseBytes);
  } catch (error) {
    return errorToolResult(error, requestId, agentName);
  }
}

export function createMcpServer(
  baseAuth: AuthContext,
  options: CreateMcpServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: APP_NAME,
    version: SHARED_VERSION,
  });

  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MCP_MAX_RESPONSE_BYTES;
  const requestId = options.requestId;
  const headerAgentName = options.headerAgentName;
  const invokeTool = (fn: () => Promise<unknown>) =>
    runTool(fn, maxResponseBytes, requestId, headerAgentName);
  const registerToolOnServer = server.registerTool.bind(server);
  const registerTool: McpServer['registerTool'] = (name, config, cb) => {
    // The SDK callback is generic. Keep the registered name on the async context
    // so the error log can name the tool without threading it through every handler.
    const tracked = ((...callArgs: unknown[]) =>
      activeToolName.run(name, () =>
        (cb as (...args: unknown[]) => ReturnType<typeof cb>)(...callArgs),
      )) as unknown as typeof cb;
    return registerToolOnServer(name, config, tracked);
  };
  const agentAuth = (argAgentName?: string) =>
    toMcpAgentAuth(baseAuth, options.headerAgentName, argAgentName);

  const ctx: McpToolContext = {
    registerTool,
    invokeTool,
    agentAuth,
    options,
    defaultPageLimit: MCP_DEFAULT_PAGE_LIMIT,
    pageByteBudget: MCP_PAGE_BYTE_BUDGET,
  };

  // Registration order is pinned by apps/api/fixtures/mcp-tools-version.json.
  registerCardReadTools(ctx);
  registerWorkspaceTools(ctx);
  registerCardWriteTools(ctx);
  registerBulkTools(ctx);
  registerCardItemTools(ctx);
  registerEventsAndWebhookTools(ctx);
  registerNoteTools(ctx);

  return server;
}

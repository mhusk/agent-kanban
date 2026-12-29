import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { MAX_IDEMPOTENCY_KEY_LENGTH } from '../../services/idempotency.js';
import type { AuthContext } from '../../types/express.js';

export interface CreateMcpServerOptions {
  headerAgentName?: string;
  householdTimezone?: string;
  publicOrigin?: string;
  maxResponseBytes?: number;
  /** Already-validated `X-Request-Id` from the HTTP request, when the caller has one. */
  requestId?: string;
}

export interface McpToolContext {
  registerTool: McpServer['registerTool'];
  invokeTool: (fn: () => Promise<unknown>) => Promise<{
    isError?: boolean;
    content: Array<{ type: 'text'; text: string }>;
  }>;
  agentAuth: (argAgentName?: string) => AuthContext;
  options: CreateMcpServerOptions;
  defaultPageLimit: number;
  pageByteBudget: number;
}

export const PRIORITY_SCORE_READ_NOTE =
  '`priorityScore` is the stored floor plus a time bonus; `priorityBaseScore` is the floor. `priorityEscalationReason` summarizes the bonus, and full card reads include `priorityBreakdown` (`{ base, effective, dueDateBonus, rawDueDateBonus, overdueBonus, daysUntilDue, curve, capped, escalation }`). `priorityEscalation: "locked"` keeps the score at the floor.';

export const PRIORITY_SCORE_WRITE_NOTE =
  'Reads add a time bonus on top and return that effective score as `priorityScore`, with the floor in `priorityBaseScore`. Optional `priorityBaseScore` sets the floor and wins when both are sent. Sending the returned `priorityScore` back, without `priorityBaseScore`, does not raise the floor when it matches the effective score. `priorityEscalation: "locked"` keeps the score at the floor; `"auto"` lets it climb.';

/** Fresh Zod instance per call so MCP JSON Schema does not alias fields via `$ref`. */
export function idempotencyKeyInputSchema() {
  return z
    .string()
    .trim()
    .min(1)
    .max(MAX_IDEMPOTENCY_KEY_LENGTH)
    .describe(
      'Optional client-supplied idempotency key (1-256 chars, valid 24h). Repeating the same key replays the original result with `replayed: true` instead of creating a duplicate.',
    );
}

/** Resolves a `cardId` / `id` alias pair, rejecting conflicting or missing values. */
export function resolveCardIdAlias({ cardId, id }: { cardId?: string; id?: string }): string {
  if (cardId !== undefined && id !== undefined && cardId !== id) {
    throw new AppError(400, 'VALIDATION_ERROR', '"cardId" and "id" cannot have different values');
  }
  const resolvedId = cardId ?? id;
  if (!resolvedId) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Either "cardId" or "id" is required');
  }
  return resolvedId;
}

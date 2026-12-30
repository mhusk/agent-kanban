import type { ActorType, User, UserRole } from '@agent-kanban/shared';

export interface AuthContext {
  userId: string;
  ownerUserId: string;
  role: UserRole;
  actorType: ActorType;
  displayName: string;
  handle: string;
  email: string;
  workosUserId: string | null;
  user?: User;
  agentName?: string;
  platform?: string;
  connectionId?: string;
}

/** Set by the MCP route so the request log can time tool calls and read the outcome. */
export interface McpObservation {
  startedNs: bigint;
  readResponseText: () => string | null;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      auth?: AuthContext;
      mcpObservation?: McpObservation;
    }
  }
}

export {};

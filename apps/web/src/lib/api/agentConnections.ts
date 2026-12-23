import { AgentConnectionSchema, type AgentConnection } from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export async function fetchAgentConnections(
  getAccessToken: AccessTokenProvider,
  signal?: AbortSignal,
): Promise<AgentConnection[]> {
  const data = await apiRequest<{ connections: unknown }>('/api/agent-connections', {
    getAccessToken,
    signal,
  });
  return AgentConnectionSchema.array().parse(data.connections);
}

export async function createAgentConnection(
  getAccessToken: AccessTokenProvider,
  payload: { platform: string; defaultAgentName?: string | null; handle?: string | null },
): Promise<{ connection: AgentConnection; apiKey: string }> {
  const data = await apiRequest<{ connection: unknown; apiKey: string }>('/api/agent-connections', {
    method: 'POST',
    body: {
      platform: payload.platform,
      ...(payload.defaultAgentName !== undefined
        ? { defaultAgentName: payload.defaultAgentName }
        : {}),
      ...(payload.handle !== undefined ? { handle: payload.handle } : {}),
    },
    getAccessToken,
  });
  return {
    connection: AgentConnectionSchema.parse(data.connection),
    apiKey: data.apiKey,
  };
}

export async function updateAgentConnection(
  getAccessToken: AccessTokenProvider,
  connectionId: string,
  payload: { platform?: string; defaultAgentName?: string | null; handle?: string | null },
): Promise<AgentConnection> {
  const data = await apiRequest<{ connection: unknown }>(
    `/api/agent-connections/${encodeURIComponent(connectionId)}`,
    {
      method: 'PATCH',
      body: payload,
      getAccessToken,
    },
  );
  return AgentConnectionSchema.parse(data.connection);
}

export async function rotateAgentConnection(
  getAccessToken: AccessTokenProvider,
  connectionId: string,
): Promise<{ connection: AgentConnection; apiKey: string }> {
  const data = await apiRequest<{ connection: unknown; apiKey: string }>(
    `/api/agent-connections/${encodeURIComponent(connectionId)}/rotate`,
    {
      method: 'POST',
      body: {},
      getAccessToken,
    },
  );
  return {
    connection: AgentConnectionSchema.parse(data.connection),
    apiKey: data.apiKey,
  };
}

export async function reenableAgentConnection(
  getAccessToken: AccessTokenProvider,
  connectionId: string,
): Promise<AgentConnection> {
  const data = await apiRequest<{ connection: unknown }>(
    `/api/agent-connections/${encodeURIComponent(connectionId)}/reenable`,
    {
      method: 'POST',
      body: {},
      getAccessToken,
    },
  );
  return AgentConnectionSchema.parse(data.connection);
}

export async function revokeAgentConnection(
  getAccessToken: AccessTokenProvider,
  connectionId: string,
): Promise<AgentConnection> {
  const data = await apiRequest<{ connection: unknown }>(
    `/api/agent-connections/${encodeURIComponent(connectionId)}`,
    {
      method: 'DELETE',
      getAccessToken,
    },
  );
  return AgentConnectionSchema.parse(data.connection);
}

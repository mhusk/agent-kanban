import type { AgentConnection } from '@agent-kanban/shared';

export function connectionOwnerLabel(
  connection: Pick<AgentConnection, 'platform' | 'defaultAgentName' | 'handle'>,
): string {
  const named = connection.defaultAgentName?.trim() ?? '';
  const name = named.length > 0 ? named : connection.platform;
  return connection.handle ? `${name} (@${connection.handle})` : name;
}

export function ownerConnectionChoices<T extends { id: string; revoked: boolean }>(
  connections: readonly T[],
  selectedId: string | null,
): T[] {
  return connections.filter((connection) => !connection.revoked || connection.id === selectedId);
}

export function subscriptionOwnerValue(
  connectionId: string | null | undefined,
  drafts: Readonly<Record<string, string>>,
  subscriptionId: string,
): string {
  if (Object.prototype.hasOwnProperty.call(drafts, subscriptionId)) {
    return drafts[subscriptionId] ?? '';
  }
  return connectionId ?? '';
}

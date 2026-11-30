export interface MentionPerson {
  id: string;
  handle: string;
  displayName: string;
}

export interface MentionAgentConnection {
  id: string;
  handle: string | null;
  defaultAgentName: string | null;
  platform: string;
  revoked: boolean;
}

export type MentionSuggestion =
  | { kind: 'person'; id: string; handle: string; label: string }
  | {
      kind: 'agent';
      id: string;
      handle: string;
      label: string;
      platform: string;
    };

function matchesQuery(query: string, values: readonly (string | null)[]): boolean {
  if (query.length === 0) {
    return true;
  }
  return values.some((value) => value !== null && value.toLowerCase().includes(query));
}

/**
 * People first, then the signed-in user's own non-revoked connections that have a handle.
 * Matching includes handle, display name, default agent name, and platform.
 */
export function listMentionSuggestions(params: {
  users: readonly MentionPerson[];
  connections: readonly MentionAgentConnection[];
  query: string;
}): MentionSuggestion[] {
  const query = params.query.toLowerCase();
  const people: MentionSuggestion[] = params.users
    .filter((user) => matchesQuery(query, [user.handle, user.displayName]))
    .map((user) => ({
      kind: 'person',
      id: user.id,
      handle: user.handle,
      label: user.displayName,
    }));

  const agents: MentionSuggestion[] = params.connections
    .filter(
      (connection) =>
        !connection.revoked &&
        connection.handle !== null &&
        connection.handle.length > 0 &&
        matchesQuery(query, [connection.handle, connection.defaultAgentName, connection.platform]),
    )
    .map((connection) => ({
      kind: 'agent',
      id: connection.id,
      handle: connection.handle ?? '',
      label: connection.defaultAgentName ?? connection.platform,
      platform: connection.platform,
    }));

  return [...people, ...agents];
}

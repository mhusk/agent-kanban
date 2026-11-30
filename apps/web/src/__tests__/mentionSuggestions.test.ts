import { describe, expect, it } from 'vitest';
import {
  listMentionSuggestions,
  type MentionAgentConnection,
  type MentionPerson,
} from '../lib/mentionSuggestions.js';

const PEOPLE: MentionPerson[] = [
  { id: 'user-alex', handle: 'alex', displayName: 'Alex Rivera' },
  { id: 'user-sam', handle: 'sam', displayName: 'Sam Rivera' },
];

const CONNECTIONS: MentionAgentConnection[] = [
  {
    id: 'conn-grok',
    handle: 'grok',
    defaultAgentName: 'Chief of Staff',
    platform: 'Grok',
    revoked: false,
  },
  {
    id: 'conn-revoked',
    handle: 'oldbot',
    defaultAgentName: null,
    platform: 'Relay',
    revoked: true,
  },
  {
    id: 'conn-blank',
    handle: null,
    defaultAgentName: 'Unnamed',
    platform: 'Cursor',
    revoked: false,
  },
];

describe('listMentionSuggestions', () => {
  it('lists people before the signed-in user agents and omits revoked or handle-less connections', () => {
    const suggestions = listMentionSuggestions({
      users: PEOPLE,
      connections: CONNECTIONS,
      query: '',
    });
    expect(suggestions.map((item) => `${item.kind}:${item.handle}`)).toEqual([
      'person:alex',
      'person:sam',
      'agent:grok',
    ]);
  });

  it('matches people by handle or name and agents by handle, default name, or platform', () => {
    expect(
      listMentionSuggestions({ users: PEOPLE, connections: CONNECTIONS, query: 'sam' }).map(
        (item) => item.id,
      ),
    ).toEqual(['user-sam']);
    expect(
      listMentionSuggestions({ users: PEOPLE, connections: CONNECTIONS, query: 'chief' }).map(
        (item) => item.id,
      ),
    ).toEqual(['conn-grok']);
    expect(
      listMentionSuggestions({ users: PEOPLE, connections: CONNECTIONS, query: 'grok' }).map(
        (item) => item.id,
      ),
    ).toEqual(['conn-grok']);
    expect(
      listMentionSuggestions({ users: PEOPLE, connections: CONNECTIONS, query: 'oldbot' }),
    ).toEqual([]);
  });
});

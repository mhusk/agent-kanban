import { describe, expect, it } from 'vitest';
import {
  connectionOwnerLabel,
  ownerConnectionChoices,
  subscriptionOwnerValue,
} from '../lib/webhookOwner.js';

describe('webhook owner choice', () => {
  it('labels the owning connection by agent name and handle', () => {
    expect(
      connectionOwnerLabel({
        platform: 'Cursor',
        defaultAgentName: 'Grok Bot',
        handle: 'grokbot',
      }),
    ).toBe('Grok Bot (@grokbot)');
    expect(
      connectionOwnerLabel({
        platform: 'Relay Bot',
        defaultAgentName: null,
        handle: null,
      }),
    ).toBe('Relay Bot');
  });

  it('offers active connections and keeps a revoked owner that is already selected', () => {
    const connections = [
      { id: 'conn-grok', revoked: false },
      { id: 'conn-old', revoked: true },
    ];
    expect(ownerConnectionChoices(connections, null).map((item) => item.id)).toEqual(['conn-grok']);
    expect(ownerConnectionChoices(connections, 'conn-old').map((item) => item.id)).toEqual([
      'conn-grok',
      'conn-old',
    ]);
  });

  it('keeps an unsaved owner draft without dropping a stored connection', () => {
    expect(subscriptionOwnerValue('conn-grok', {}, 'sub-1')).toBe('conn-grok');
    expect(subscriptionOwnerValue('conn-grok', { 'sub-1': '' }, 'sub-1')).toBe('');
    expect(subscriptionOwnerValue(null, {}, 'sub-1')).toBe('');
  });
});

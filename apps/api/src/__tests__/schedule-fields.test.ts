import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CreateCardInputSchema,
  UpdateCardInputSchema,
  resolveActionableFromIso,
  resolveCheckBackAtIso,
} from '@agent-kanban/shared';
import { normalizeDueWrite } from '../handlers/cards.js';
import { createMcpServer } from '../mcp/server.js';

const DUE = '2026-12-11T17:00:00-05:00';
const CHECK_BACK = '2026-12-09T14:30:00-05:00';
const FOLLOW_UP = '2026-12-10T09:15:00-05:00';
const DEFER_UNTIL = '2026-12-08T08:00:00-05:00';
const ACTIONABLE_FROM = '2026-12-07T11:00:00-05:00';
const TZ = 'America/New_York';
const FOCUS_SKIP_SENTENCE = 'Skip a card for focus when actionableFrom is in the future.';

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

function schemaHasRef(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(schemaHasRef);
  }
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.$ref === 'string') {
    return true;
  }
  return Object.values(record).some(schemaHasRef);
}

function toolProperties(schema: unknown): Record<string, unknown> {
  if (schema === null || typeof schema !== 'object' || !('properties' in schema)) {
    return {};
  }
  const properties = (schema as { properties?: unknown }).properties;
  if (properties === null || typeof properties !== 'object') {
    return {};
  }
  return properties as Record<string, unknown>;
}

describe('MCP schedule fields stay independent', () => {
  const client = new Client({ name: 'schedule-fields-test', version: '0.0.0' });
  let tools: Awaited<ReturnType<Client['listTools']>>['tools'] = [];
  let closeServer: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const server = createMcpServer(auth, { householdTimezone: TZ });
    closeServer = () => server.close();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    tools = (await client.listTools()).tools;
  });

  afterAll(async () => {
    await client.close();
    await closeServer?.();
  });

  it('does not alias due, checkBackAt, followUpAt, deferUntil, or actionableFrom with $ref', () => {
    for (const name of ['create_card', 'update_card'] as const) {
      const tool = tools.find((entry) => entry.name === name);
      const properties = toolProperties(tool?.inputSchema);
      for (const key of [
        'due',
        'checkBackAt',
        'followUpAt',
        'deferUntil',
        'actionableFrom',
      ] as const) {
        const field = properties[key];
        expect(schemaHasRef(field), `${name}.${key} ${JSON.stringify(field)}`).toBe(false);
      }
      expect(JSON.stringify(properties.checkBackAt)).toContain('09:00');
      expect(JSON.stringify(properties.checkBackAt)).not.toContain('#/properties/due');
      expect(JSON.stringify(properties.actionableFrom)).toContain('09:00');
      expect(JSON.stringify(properties.actionableFrom)).not.toContain('#/properties/due');
      expect(JSON.stringify(properties.actionableFrom)).not.toContain('#/properties/checkBackAt');
      expect(JSON.stringify(properties.due)).toContain('date-time');
      expect(JSON.stringify(properties.followUpAt)).toContain('date-time');
      expect(JSON.stringify(properties.deferUntil)).toContain('date-time');
    }

    for (const name of ['list_cards', 'get_workspace_snapshot'] as const) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool?.description).toContain(FOCUS_SKIP_SENTENCE);
    }

    const bulk = tools.find((entry) => entry.name === 'bulk_update_cards');
    const updates = toolProperties(bulk?.inputSchema).updates as {
      items?: { properties?: Record<string, unknown> };
    };
    const itemProperties = updates.items?.properties ?? {};
    for (const key of ['due', 'followUpAt', 'deferUntil'] as const) {
      expect(schemaHasRef(itemProperties[key]), `bulk ${key}`).toBe(false);
    }
  });
});

describe('schedule writes keep each field', () => {
  it('stores a timed due with dueHasTime true beside a different checkBackAt', () => {
    const parsed = CreateCardInputSchema.parse({
      title: 'Offset due with check-back',
      due: DUE,
      dueHasTime: true,
      checkBackAt: CHECK_BACK,
    });

    expect(normalizeDueWrite(parsed.due, parsed.dueHasTime)).toEqual({
      due: DUE,
      dueHasTime: true,
    });
    expect(resolveCheckBackAtIso(parsed.checkBackAt, TZ)).toBe(CHECK_BACK);
    expect(parsed.followUpAt).toBeNull();
    expect(parsed.deferUntil).toBeNull();
  });

  it('keeps a date-only due when checkBackAt has a time', () => {
    const parsed = CreateCardInputSchema.parse({
      title: 'Date-only due',
      due: '2026-12-11',
      dueHasTime: false,
      checkBackAt: CHECK_BACK,
    });

    expect(normalizeDueWrite(parsed.due, parsed.dueHasTime)).toEqual({
      due: '2026-12-11',
      dueHasTime: false,
    });
    expect(resolveCheckBackAtIso(parsed.checkBackAt, TZ)).toBe(CHECK_BACK);
  });

  it('does not borrow checkBackAt when due is a datetime and dueHasTime is omitted', () => {
    const parsed = CreateCardInputSchema.parse({
      title: 'Due without dueHasTime',
      due: DUE,
      checkBackAt: CHECK_BACK,
      deferUntil: DEFER_UNTIL,
    });

    expect(parsed.dueHasTime).toBe(false);
    expect(normalizeDueWrite(parsed.due, parsed.dueHasTime)).toEqual({
      due: DUE,
      dueHasTime: false,
    });
    expect(resolveCheckBackAtIso(parsed.checkBackAt, TZ)).toBe(CHECK_BACK);
    expect(parsed.deferUntil).toBe(DEFER_UNTIL);
  });

  it('parses the same pair on update_card without mixing follow-up or defer', () => {
    const parsed = UpdateCardInputSchema.parse({
      due: DUE,
      dueHasTime: true,
      checkBackAt: CHECK_BACK,
      followUpAt: FOLLOW_UP,
      deferUntil: DEFER_UNTIL,
    });

    expect(parsed.due).toBe(DUE);
    expect(parsed.dueHasTime).toBe(true);
    expect(parsed.checkBackAt).toBe(CHECK_BACK);
    expect(parsed.followUpAt).toBe(FOLLOW_UP);
    expect(parsed.deferUntil).toBe(DEFER_UNTIL);
    expect(normalizeDueWrite(parsed.due ?? null, parsed.dueHasTime ?? false)).toEqual({
      due: DUE,
      dueHasTime: true,
    });
    expect(resolveCheckBackAtIso(parsed.checkBackAt ?? null, TZ)).toBe(CHECK_BACK);
  });

  it('stores and clears actionableFrom without borrowing due or checkBackAt', () => {
    const created = CreateCardInputSchema.parse({
      title: 'Wait for the reminder',
      due: '2026-12-20',
      dueHasTime: false,
      checkBackAt: CHECK_BACK,
      actionableFrom: '2026-12-15',
    });
    expect(created.due).toBe('2026-12-20');
    expect(created.dueHasTime).toBe(false);
    expect(created.checkBackAt).toBe(CHECK_BACK);
    expect(created.actionableFrom).toBe('2026-12-15');
    expect(created.deferUntil).toBeNull();
    expect(resolveActionableFromIso(created.actionableFrom, TZ)).toBe('2026-12-15T14:00:00.000Z');
    expect(resolveCheckBackAtIso(created.checkBackAt, TZ)).toBe(CHECK_BACK);

    const updated = UpdateCardInputSchema.parse({
      actionableFrom: ACTIONABLE_FROM,
      due: DUE,
      dueHasTime: true,
    });
    expect(updated.actionableFrom).toBe(ACTIONABLE_FROM);
    expect(updated.due).toBe(DUE);
    expect(updated.checkBackAt).toBeUndefined();
    expect(UpdateCardInputSchema.parse({ actionableFrom: null }).actionableFrom).toBeNull();
    expect(CreateCardInputSchema.parse({ title: 'Open now' }).actionableFrom).toBeNull();
  });
});

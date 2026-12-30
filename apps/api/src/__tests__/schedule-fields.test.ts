import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CreateCardInputSchema,
  UpdateCardInputSchema,
  resolveActionableFromIso,
  resolveCheckBackAtIso,
  resolveNextActionAtIso,
} from '@agent-kanban/shared';
import { normalizeDueWrite } from '../handlers/cards.js';
import { createMcpServer } from '../mcp/server.js';

const DUE = '2026-12-11T17:00:00-05:00';
const CHECK_BACK = '2026-12-09T14:30:00-05:00';
const FOLLOW_UP = '2026-12-10T09:15:00-05:00';
const DEFER_UNTIL = '2026-12-08T08:00:00-05:00';
const ACTIONABLE_FROM = '2026-12-07T11:00:00-05:00';
const TZ = 'America/New_York';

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

describe('MCP schedule fields are consolidated and independent', () => {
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

  it('exposes only consolidated date fields without $ref and omits legacy aliases', () => {
    for (const name of ['create_card', 'update_card'] as const) {
      const tool = tools.find((entry) => entry.name === name);
      const properties = toolProperties(tool?.inputSchema);
      for (const key of [
        'due',
        'dueInDays',
        'nextActionAt',
        'nextActionInDays',
        'nextActionReason',
        'waitingOn',
        'recurrence',
      ] as const) {
        const field = properties[key];
        expect(field, `${name}.${key} should be exposed`).toBeDefined();
        expect(schemaHasRef(field), `${name}.${key} ${JSON.stringify(field)}`).toBe(false);
        expect(JSON.stringify(field)).toContain('description');
      }
      for (const legacy of ['checkBackAt', 'followUpAt', 'deferUntil', 'actionableFrom'] as const) {
        expect(properties[legacy], `${name}.${legacy} must not be exposed on MCP`).toBeUndefined();
      }
    }

    for (const name of ['list_cards', 'get_workspace_snapshot'] as const) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool?.description).toContain('attention');
      expect(tool?.description).toContain('nextActionAt');
    }

    const bulk = tools.find((entry) => entry.name === 'bulk_update_cards');
    const updates = toolProperties(bulk?.inputSchema).updates as {
      items?: { properties?: Record<string, unknown> };
    };
    const itemProperties = updates.items?.properties ?? {};
    for (const key of [
      'priorityScore',
      'priorityBaseScore',
      'priorityEscalation',
      'priorityReason',
      'due',
      'dueInDays',
      'nextActionAt',
      'nextActionInDays',
      'nextActionReason',
      'waitingOn',
    ] as const) {
      expect(itemProperties[key], `bulk ${key} should be exposed`).toBeDefined();
      expect(schemaHasRef(itemProperties[key]), `bulk ${key}`).toBe(false);
      expect(JSON.stringify(itemProperties[key])).toContain('description');
    }
    for (const legacy of ['checkBackAt', 'followUpAt', 'deferUntil', 'actionableFrom'] as const) {
      expect(itemProperties[legacy], `bulk ${legacy} must not be exposed on MCP`).toBeUndefined();
    }

    const manageChecklist = tools.find((entry) => entry.name === 'manage_checklist');
    const checklistProps = toolProperties(manageChecklist?.inputSchema);
    for (const key of ['position', 'afterItemId', 'beforeItemId', 'itemIds'] as const) {
      const field = checklistProps[key];
      expect(field, `manage_checklist.${key} should be exposed`).toBeDefined();
      expect(schemaHasRef(field), `manage_checklist.${key} ${JSON.stringify(field)}`).toBe(false);
      expect(JSON.stringify(field)).toContain('description');
    }
  });
});

describe('schedule writes accept consolidated fields and REST legacy aliases', () => {
  it('stores a timed due with dueHasTime true beside consolidated nextActionAt', () => {
    const parsed = CreateCardInputSchema.parse({
      title: 'Offset due with next action',
      due: DUE,
      dueHasTime: true,
      nextActionAt: CHECK_BACK,
      nextActionReason: 'waiting_on_person',
    });

    expect(normalizeDueWrite(parsed.due, parsed.dueHasTime)).toEqual({
      due: DUE,
      dueHasTime: true,
    });
    expect(resolveNextActionAtIso(parsed.nextActionAt ?? null, TZ)).toBe(
      '2026-12-09T19:30:00.000Z',
    );
    expect(parsed.nextActionReason).toBe('waiting_on_person');
  });

  it('keeps REST legacy aliases accepted and parses date-only instants cleanly', () => {
    const parsed = CreateCardInputSchema.parse({
      title: 'Date-only due with legacy checkBackAt',
      due: '2026-12-11',
      dueHasTime: false,
      checkBackAt: CHECK_BACK,
    });

    expect(normalizeDueWrite(parsed.due, parsed.dueHasTime)).toEqual({
      due: '2026-12-11',
      dueHasTime: false,
    });
    expect(resolveCheckBackAtIso(parsed.checkBackAt ?? null, TZ)).toBe(CHECK_BACK);
  });

  it('does not borrow legacy checkBackAt when due is a datetime and dueHasTime is omitted', () => {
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
    expect(resolveCheckBackAtIso(parsed.checkBackAt ?? null, TZ)).toBe(CHECK_BACK);
    expect(parsed.deferUntil).toBe(DEFER_UNTIL);
  });

  it('parses REST update_card aliases and relative offsets without mixing fields', () => {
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

    const relative = UpdateCardInputSchema.parse({
      dueInDays: 5,
      nextActionInDays: 2,
      nextActionReason: 'deferred',
    });
    expect(relative.dueInDays).toBe(5);
    expect(relative.nextActionInDays).toBe(2);
    expect(relative.nextActionReason).toBe('deferred');
  });

  it('resolves legacy actionableFrom on REST without altering due or checkBackAt', () => {
    const created = CreateCardInputSchema.parse({
      title: 'Wait for the reminder',
      due: '2026-12-20',
      dueHasTime: false,
      checkBackAt: CHECK_BACK,
      actionableFrom: '2026-12-15',
    });
    expect(created.due).toBe('2026-12-20');
    expect(created.actionableFrom).toBe('2026-12-15');
    expect(resolveActionableFromIso(created.actionableFrom ?? null, TZ)).toBe(
      '2026-12-15T14:00:00.000Z',
    );
    expect(resolveCheckBackAtIso(created.checkBackAt ?? null, TZ)).toBe(CHECK_BACK);

    const updated = UpdateCardInputSchema.parse({
      actionableFrom: ACTIONABLE_FROM,
      due: DUE,
      dueHasTime: true,
    });
    expect(updated.actionableFrom).toBe(ACTIONABLE_FROM);
    expect(updated.due).toBe(DUE);
    expect(updated.checkBackAt).toBeUndefined();
    expect(UpdateCardInputSchema.parse({ actionableFrom: null }).actionableFrom).toBeNull();
    expect(CreateCardInputSchema.parse({ title: 'Open now' }).actionableFrom).toBeUndefined();
  });
});

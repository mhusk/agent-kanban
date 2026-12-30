import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  SHARED_VERSION,
  type Activity,
  type AgentConnection,
  type Card,
  type CompactCard,
  type PublicCard,
} from '@agent-kanban/shared';
import { seedEmulator } from '../../../scripts/seed-emulator.js';
import { DEFAULT_MCP_MAX_RESPONSE_BYTES } from '../src/mcp/server.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const REGION = 'us-central1';
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:5001';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/${REGION}/api`;

function getTestFirestore(): Firestore {
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId: PROJECT_ID });
  return getFirestore(app);
}

async function clearFirestoreEmulator(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: HTTP ${res.status}`);
  }
}

async function getAuthToken(handle: 'alex' | 'sam'): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/dev/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  });
  if (!res.ok) {
    throw new Error(`Failed to get dev token for ${handle}: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { token: string };
  return data.token;
}

async function connectMcpClient(
  token: string,
  extraHeaders: Record<string, string> = {},
): Promise<Client> {
  const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: {
      headers: {
        authorization: `Bearer ${token}`,
        ...extraHeaders,
      },
    },
  });
  await client.connect(transport);
  return client;
}

function parseToolText<T>(result: unknown): T {
  const res = result as { content: Array<{ type: string; text?: string }>; isError?: boolean };
  const text = res.content[0]?.text ?? '';
  return JSON.parse(text) as T;
}

describe('Stateless Streamable HTTP /mcp & RFC 9728 OAuth metadata (Emulator)', () => {
  let db: Firestore;
  let alexToken: string;
  let samToken: string;
  let samApiKey: string;

  beforeAll(async () => {
    db = getTestFirestore();
    await clearFirestoreEmulator();
    await seedEmulator(db);
    alexToken = await getAuthToken('alex');
    samToken = await getAuthToken('sam');

    const connRes = await fetch(`${BASE_URL}/api/agent-connections`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${samToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ platform: 'MCP Bot' }),
    });
    expect(connRes.status).toBe(201);
    const connData = (await connRes.json()) as { connection: AgentConnection; apiKey: string };
    samApiKey = connData.apiKey;
  });

  it('serves RFC 9728 OAuth metadata, enforces 401 WWW-Authenticate on unauthenticated /mcp, and returns 405 for GET/DELETE', async () => {
    const wellKnown = await fetch(`${BASE_URL}/.well-known/oauth-protected-resource`);
    expect(wellKnown.status).toBe(200);
    const metadata = (await wellKnown.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
      scopes_supported: string[];
    };
    expect(metadata.resource).toMatch(/\/mcp$/);
    expect(metadata.authorization_servers.length).toBeGreaterThan(0);
    expect(metadata.bearer_methods_supported).toEqual(['header']);
    expect(metadata.scopes_supported).toEqual(['openid', 'profile', 'email', 'offline_access']);

    const unauthPost = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(unauthPost.status).toBe(401);
    const wwwAuth = unauthPost.headers.get('www-authenticate');
    expect(wwwAuth).toContain('Bearer');
    expect(wwwAuth).toContain('/.well-known/oauth-protected-resource');

    const getRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'GET',
      headers: { authorization: `Bearer ${alexToken}` },
    });
    expect(getRes.status).toBe(405);

    const deleteRes = await fetch(`${BASE_URL}/mcp`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${alexToken}` },
    });
    expect(deleteRes.status).toBe(405);
  });

  it('authenticates via JWT (OAuth path) and API key, lists 30 tools, enforces visibility, and stamps actorType: agent', async () => {
    // 1. JWT path (Alex)
    const alexClient = await connectMcpClient(alexToken);
    expect(alexClient.getServerVersion()?.version).toBe(SHARED_VERSION);

    const directToolsList = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alexToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(directToolsList.status).toBe(200);
    expect(directToolsList.headers.get('cache-control')).toContain('no-store');

    const toolsList = await alexClient.listTools();
    const toolNames = toolsList.tools.map((t) => t.name);
    expect(toolNames).toHaveLength(30);
    for (const expected of [
      'list_cards',
      'list_recurring_cards',
      'list_tags',
      'list_users',
      'get_card',
      'get_card_by_trello',
      'search_cards',
      'get_workspace_snapshot',
      'get_activity',
      'create_card',
      'update_card',
      'change_card_status',
      'complete_card',
      'request_card_rescore',
      'archive_card',
      'bulk_update_cards',
      'bulk_complete_cards',
      'add_comment',
      'manage_checklist',
      'toggle_checklist_item',
      'manage_link',
      'manage_card_shipment',
      'list_events',
      'manage_subscriptions',
      'get_weekly_analytics',
      'list_notes',
      'get_note',
      'search_notes',
      'create_note',
      'update_note',
    ]) {
      expect(toolNames).toContain(expected);
    }
    for (const removed of [
      'smart_query_cards',
      'bulk_update_priorities',
      'archive_note',
      'export_notes',
    ]) {
      expect(toolNames).not.toContain(removed);
    }

    // Create private Alex card via MCP JWT with agentName
    const createdPrivate = await alexClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'MCP JWT private card',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        agentName: 'Claude Desktop',
        note: 'Created via MCP',
      },
    });
    const privateCardPayload = parseToolText<{ id: string; cardUrl: string; card: Card }>(
      createdPrivate,
    );
    const privateCardId = privateCardPayload.card.id;
    expect(privateCardPayload.id).toBe(privateCardId);
    expect(privateCardPayload.cardUrl).toMatch(new RegExp(`/cards/${privateCardId}$`));
    expect('searchTokens' in privateCardPayload.card).toBe(false);

    const listed = await alexClient.callTool({
      name: 'list_cards',
      arguments: {},
    });
    const listedRawText = (listed as { content: Array<{ text?: string }> }).content[0]?.text ?? '';
    const listedPayload = JSON.parse(listedRawText) as { cards: Card[] };
    expect(listedPayload.cards.every((c) => !('searchTokens' in c))).toBe(true);

    // Bulk reprioritize via MCP JWT using bulk_update_cards
    const bulkPrio = await alexClient.callTool({
      name: 'bulk_update_cards',
      arguments: {
        updates: [
          {
            cardId: privateCardId,
            priorityScore: 95,
            priorityReason: 'Top MCP item',
          },
        ],
        agentName: 'Claude Desktop',
        note: 'Scored via MCP',
      },
    });
    const bulkPayload = parseToolText<{ cards: Card[] }>(bulkPrio);
    expect(bulkPayload.cards[0]!.priorityScore).toBe(95);

    // Workspace snapshot via MCP JWT
    const snapRes = await alexClient.callTool({
      name: 'get_workspace_snapshot',
      arguments: {},
    });
    const snap = parseToolText<{ cards: Card[] }>(snapRes);
    expect(snap.cards.some((c) => c.id === privateCardId)).toBe(true);

    // Activity logs must attribute actorType: 'agent' even for JWT caller
    const actRes = await alexClient.callTool({
      name: 'get_activity',
      arguments: { cardId: privateCardId },
    });
    const actPayload = parseToolText<{ activity: Activity[] }>(actRes);
    const createAct = actPayload.activity.find((a) => a.action === 'card.created');
    expect(createAct?.actorType).toBe('agent');
    expect(createAct?.agentName).toBe('Claude Desktop');

    await alexClient.close();

    // 2. API key path (Sam)
    const samClient = await connectMcpClient(samApiKey, {
      'X-Agent-Name': 'Sam MCP Harness',
    });

    // Visibility isolation: Sam cannot read Alex's private card
    const samGetPrivate = await samClient.callTool({
      name: 'get_card',
      arguments: { cardId: privateCardId },
    });
    expect((samGetPrivate as { isError?: boolean }).isError).toBe(true);
    const errBody = parseToolText<{ error: { code: string } }>(samGetPrivate);
    expect(errBody.error.code).toBe('CARD_NOT_FOUND');

    // Sam's snapshot omits Alex's private card
    const samSnapRes = await samClient.callTool({
      name: 'get_workspace_snapshot',
      arguments: {},
    });
    const samSnap = parseToolText<{ cards: Card[] }>(samSnapRes);
    expect(samSnap.cards.some((c) => c.id === privateCardId)).toBe(false);

    // Sam creates a shared card via MCP API key
    const samCreated = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Sam MCP shared card',
        awareUserIds: ['user-alex'],
        note: 'Created by Sam MCP',
      },
    });
    const samCard = parseToolText<{ card: Card }>(samCreated).card;
    const samActRes = await samClient.callTool({
      name: 'get_activity',
      arguments: { cardId: samCard.id },
    });
    const samAct = parseToolText<{ activity: Activity[] }>(samActRes).activity[0];
    expect(samAct?.actorType).toBe('agent');
    expect(samAct?.agentName).toBe('Sam MCP Harness');
    expect(samAct?.platform).toBe('MCP Bot');

    await samClient.close();
  });

  it('lists recurring schedules and suppresses card.rescore_requested for MCP agent callers', async () => {
    const alexClient = await connectMcpClient(alexToken);
    const created = await alexClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'MCP snoozed fern',
        pinned: true,
        nextActionAt: '2027-03-01T15:00:00.000Z',
        nextActionReason: 'deferred',
        priorityScore: 70,
        priorityReason: 'Waiting on spring',
        status: 'todo',
        assignedUserIds: ['user-alex'],
      },
    });
    const card = parseToolText<{ card: Card }>(created).card;
    expect(card.pinned).toBe(true);
    expect(card.nextActionAt).toBe('2027-03-01T15:00:00.000Z');
    expect(card.nextActionReason).toBe('deferred');
    expect(card.deferUntil).toBe('2027-03-01T15:00:00.000Z');

    const hidden = await alexClient.callTool({
      name: 'list_cards',
      arguments: { status: 'todo', includeDeferred: 'false' },
    });
    expect(parseToolText<{ cards: Card[] }>(hidden).cards.some((item) => item.id === card.id)).toBe(
      false,
    );

    const shown = await alexClient.callTool({
      name: 'list_cards',
      arguments: { status: 'todo', includeDeferred: 'true' },
    });
    expect(parseToolText<{ cards: Card[] }>(shown).cards.some((item) => item.id === card.id)).toBe(
      true,
    );

    const recurring = await alexClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'MCP weekly plant check',
        recurrence: {
          type: 'interval_after_completion',
          every: 7,
          unit: 'days',
          timezone: 'UTC',
          leadDays: 1,
        },
        due: '2026-12-01T00:00:00.000Z',
        assignedUserIds: ['user-alex'],
      },
    });
    const recurringCard = parseToolText<{ card: Card }>(recurring).card;

    const recurringRows: Array<{ card: Card; cadence: string; effectiveLeadDays: number }> = [];
    const deferredCards: Card[] = [];
    let scheduleCursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
      const schedule = await alexClient.callTool({
        name: 'list_recurring_cards',
        arguments: {
          horizonDays: 90,
          ...(scheduleCursor !== undefined ? { cursor: scheduleCursor } : {}),
        },
      });
      const scheduleBody = parseToolText<{
        horizonDays: number;
        returned: number;
        hasMore: boolean;
        nextCursor: string | null;
        recurring: Array<{ card: Card; cadence: string; effectiveLeadDays: number }>;
        deferredCards: Card[];
        followUpCards: Card[];
      }>(schedule);
      expect(scheduleBody.horizonDays).toBe(90);
      expect(scheduleBody.returned).toBe(
        scheduleBody.recurring.length +
          scheduleBody.deferredCards.length +
          scheduleBody.followUpCards.length,
      );
      expect(Buffer.byteLength(JSON.stringify(scheduleBody), 'utf8')).toBeLessThanOrEqual(
        DEFAULT_MCP_MAX_RESPONSE_BYTES,
      );
      recurringRows.push(...scheduleBody.recurring);
      deferredCards.push(...scheduleBody.deferredCards);
      if (scheduleBody.hasMore !== true) {
        expect(scheduleBody.nextCursor).toBeNull();
        break;
      }
      scheduleCursor = scheduleBody.nextCursor ?? undefined;
    }
    const listed = recurringRows.find((entry) => entry.card.id === recurringCard.id);
    expect(listed?.cadence).toBe('every 7 days');
    expect(listed?.effectiveLeadDays).toBe(1);
    expect(deferredCards.some((item) => item.id === card.id)).toBe(true);
    expect(recurringRows.some((entry) => entry.card.id === card.id)).toBe(false);

    const rescore = await alexClient.callTool({
      name: 'request_card_rescore',
      arguments: { cardId: card.id, note: 'Please score again', agentName: 'MCP Rescore' },
    });
    const rescored = parseToolText<{ card: Card }>(rescore).card;
    expect(rescored.priorityScore).toBeNull();
    expect(rescored.priorityReason).toBeNull();
    expect(rescored.pinned).toBe(true);

    const events = await db.collection('events').where('cardId', '==', card.id).get();
    expect(events.docs.some((doc) => doc.data().type === 'card.rescore_requested')).toBe(false);

    const activity = await alexClient.callTool({
      name: 'get_activity',
      arguments: { cardId: card.id },
    });
    const rescoreActivity = parseToolText<{ activity: Activity[] }>(activity).activity.find(
      (entry) => entry.action === 'card.rescore_requested',
    );
    expect(rescoreActivity?.actorType).toBe('agent');
    expect(rescoreActivity?.note).toBe('Please score again');

    // Phase 1 oversized response guard: > 20 KB single card returns structured RESPONSE_TOO_LARGE JSON (never truncated)
    const largeCardRes = await fetch(`${BASE_URL}/api/cards`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alexToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Oversized description card',
        description: 'a'.repeat(19500),
        assignedUserIds: ['user-alex'],
      }),
    });
    expect(largeCardRes.status).toBe(201);
    const largeCardId = ((await largeCardRes.json()) as { id: string }).id;
    const hugeGet = await alexClient.callTool({
      name: 'get_card',
      arguments: { cardId: largeCardId },
    });
    expect((hugeGet as { isError?: boolean }).isError).toBe(true);
    const hugeErr = parseToolText<{
      error: { code: string; details: { sizeBytes: number; maxBytes: number } };
    }>(hugeGet);
    expect(hugeErr.error.code).toBe('RESPONSE_TOO_LARGE');
    expect(hugeErr.error.details.sizeBytes).toBeGreaterThan(hugeErr.error.details.maxBytes);

    await alexClient.close();
  });

  it('defaults list_cards and get_workspace_snapshot to compact paged responses for large boards', async () => {
    const bulkDb = getTestFirestore();
    await clearFirestoreEmulator();
    await seedEmulator(bulkDb);
    const freshSamToken = await getAuthToken('sam');
    const samClient = await connectMcpClient(freshSamToken);

    const longDesc = 'Morning brief detail line. '.repeat(48); // ~1.3 KB each -> >39 KB total
    const createdIds: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const res = await fetch(`${BASE_URL}/api/cards`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${freshSamToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: `Bulk board card ${String(i).padStart(2, '0')}`,
          description: longDesc,
          assignedUserIds: ['user-sam'],
          trelloShortLink: `Tr${String(i).padStart(4, '0')}`,
        }),
      });
      expect(res.status).toBe(201);
      createdIds.push(((await res.json()) as { id: string }).id);
    }

    // 1. Page list_cards (defaults to compact + limit 25)
    const listedIds: string[] = [];
    let listCursor: string | undefined;
    let listPages = 0;
    do {
      const res = await samClient.callTool({
        name: 'list_cards',
        arguments: listCursor ? { cursor: listCursor } : {},
      });
      expect((res as { isError?: boolean }).isError).not.toBe(true);
      const rawText = (res as { content: Array<{ text?: string }> }).content[0]?.text ?? '';
      expect(Buffer.byteLength(rawText, 'utf8')).toBeLessThanOrEqual(18_000);
      const parsed = JSON.parse(rawText) as {
        cards: Array<Record<string, unknown>>;
        compact: boolean;
        returned: number;
        limit: number | null;
        nextCursor: string | null;
        hasMore: boolean;
        totalCount: number;
      };
      expect(parsed.compact).toBe(true);
      expect(parsed.returned).toBe(parsed.cards.length);
      expect(parsed.limit).toBe(25);
      expect(parsed.cards.length).toBeGreaterThan(0);
      for (const row of parsed.cards) {
        expect('description' in row).toBe(false);
        expect('searchTokens' in row).toBe(false);
        expect(row).toHaveProperty('id');
        expect(row).toHaveProperty('title');
        expect(row).toHaveProperty('status');
        expect(row).toHaveProperty('priorityScore');
        expect(row).toHaveProperty('due');
        expect(row).toHaveProperty('trelloShortLink');
        listedIds.push(String(row.id));
      }
      listCursor = parsed.nextCursor ?? undefined;
      listPages += 1;
    } while (listCursor !== undefined);

    expect(listPages).toBeGreaterThanOrEqual(2);
    expect(new Set(listedIds).size).toBe(listedIds.length);
    for (const id of createdIds) {
      expect(listedIds).toContain(id);
    }

    // 2. Page get_workspace_snapshot (defaults to compact + paged)
    const snapIds: string[] = [];
    let snapCursor: string | undefined;
    let snapPages = 0;
    do {
      const res = await samClient.callTool({
        name: 'get_workspace_snapshot',
        arguments: snapCursor ? { cursor: snapCursor } : {},
      });
      expect((res as { isError?: boolean }).isError).not.toBe(true);
      const rawText = (res as { content: Array<{ text?: string }> }).content[0]?.text ?? '';
      expect(Buffer.byteLength(rawText, 'utf8')).toBeLessThanOrEqual(18_000);
      const parsed = JSON.parse(rawText) as {
        cards: Array<Record<string, unknown>>;
        compact: boolean;
        returned: number;
        limit: number | null;
        nextCursor: string | null;
        hasMore: boolean;
        totalOpenCount: number;
      };
      expect(parsed.compact).toBe(true);
      expect(parsed.returned).toBe(parsed.cards.length);
      expect(parsed.limit).toBe(25);
      for (const row of parsed.cards) {
        expect('description' in row).toBe(false);
        expect('searchTokens' in row).toBe(false);
        snapIds.push(String(row.id));
      }
      snapCursor = parsed.nextCursor ?? undefined;
      snapPages += 1;
    } while (snapCursor !== undefined);

    expect(snapPages).toBeGreaterThanOrEqual(2);
    expect(new Set(snapIds).size).toBe(snapIds.length);
    for (const id of createdIds) {
      expect(snapIds).toContain(id);
    }

    // 3. get_card still returns the full card detail without searchTokens
    const fullGet = await samClient.callTool({
      name: 'get_card',
      arguments: { cardId: createdIds[0]! },
    });
    const fullCard = parseToolText<{ card: Card }>(fullGet).card;
    expect(fullCard.description).toBe(longDesc);
    expect('searchTokens' in fullCard).toBe(false);

    // Phase 4: duplicate trelloShortLink via MCP create_card fails and names existingCardId without adding a second card
    const existingTrelloCard = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Unique Trello card',
        trelloShortLink: 'UnIqT01',
        assignedUserIds: ['user-sam'],
      },
    });
    expect((existingTrelloCard as { isError?: boolean }).isError).not.toBe(true);
    const existingId = parseToolText<{ id: string }>(existingTrelloCard).id;

    const dupCreate = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Duplicate Trello card',
        trelloUrl: 'https://trello.com/c/UnIqT01/duplicate-slug',
        assignedUserIds: ['user-sam'],
      },
    });
    expect((dupCreate as { isError?: boolean }).isError).toBe(true);
    const dupErr = parseToolText<{
      error: { code: string; message: string; details?: { existingCardId?: string } };
    }>(dupCreate);
    expect(dupErr.error.code).toBe('DUPLICATE_TRELLO_CARD');
    expect(dupErr.error.message).toContain(existingId);
    expect(dupErr.error.details?.existingCardId).toBe(existingId);

    const searchAfterDup = await samClient.callTool({
      name: 'search_cards',
      arguments: { q: 'Trello card' },
    });
    const searchHits = parseToolText<{ cards: Card[] }>(searchAfterDup).cards.filter(
      (c) => c.trelloShortLink === 'UnIqT01',
    );
    expect(searchHits).toHaveLength(1);

    // Phase 5: date-only due is stored as plain YYYY-MM-DD with dueHasTime: false
    const dateOnlyCreate = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Blood Pressure Reading',
        due: '2026-11-29',
        assignedUserIds: ['user-sam'],
      },
    });
    expect((dateOnlyCreate as { isError?: boolean }).isError).not.toBe(true);
    const dateOnlyCard = parseToolText<{ card: Card }>(dateOnlyCreate).card;
    expect(dateOnlyCard.due).toBe('2026-11-29');
    expect(dateOnlyCard.dueHasTime).toBe(false);

    // Phase 6: update_card accepts links, rejects unknown fields, and manage_link still works
    const updatedWithLink = await samClient.callTool({
      name: 'update_card',
      arguments: {
        cardId: dateOnlyCard.id,
        links: [{ url: 'https://example.test/bp-log', label: 'BP Log' }],
      },
    });
    expect((updatedWithLink as { isError?: boolean }).isError).not.toBe(true);
    const cardAfterUpdateLink = parseToolText<{ card: Card }>(updatedWithLink).card;
    expect(cardAfterUpdateLink.links).toHaveLength(1);
    expect(cardAfterUpdateLink.links[0]?.url).toBe('https://example.test/bp-log');

    const badUpdate = await samClient.callTool({
      name: 'update_card',
      arguments: {
        cardId: dateOnlyCard.id,
        title: 'Should not save',
        prioriyScore: 50,
      },
    });
    expect((badUpdate as { isError?: boolean }).isError).toBe(true);

    const cardUnchanged = parseToolText<{ card: Card }>(
      await samClient.callTool({
        name: 'get_card',
        arguments: { cardId: dateOnlyCard.id },
      }),
    ).card;
    expect(cardUnchanged.title).toBe('Blood Pressure Reading');
    expect(cardUnchanged.updatedAt).toBe(cardAfterUpdateLink.updatedAt);

    const managedAdd = await samClient.callTool({
      name: 'manage_link',
      arguments: {
        action: 'add',
        cardId: dateOnlyCard.id,
        url: 'https://example.test/chart',
        label: 'Chart',
      },
    });
    expect((managedAdd as { isError?: boolean }).isError).not.toBe(true);
    expect(parseToolText<{ card: Card }>(managedAdd).card.links).toHaveLength(2);

    // Phase 7: list_users and handle resolution in assignedUserIds/awareUserIds
    const usersRes = await samClient.callTool({
      name: 'list_users',
      arguments: {},
    });
    expect((usersRes as { isError?: boolean }).isError).not.toBe(true);
    const usersList = parseToolText<{
      users: Array<{ id: string; handle: string; displayName: string }>;
    }>(usersRes).users;
    expect(usersList).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'user-alex', handle: 'alex' }),
        expect.objectContaining({ id: 'user-sam', handle: 'sam' }),
      ]),
    );

    const handleAssignedCreate = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Assign by handle test',
        assignedUserIds: ['alex'],
        awareUserIds: ['@sam'],
      },
    });
    expect((handleAssignedCreate as { isError?: boolean }).isError).not.toBe(true);
    const handleCard = parseToolText<{ card: Card }>(handleAssignedCreate).card;
    expect(handleCard.assignedUserIds).toEqual(['user-alex']);
    expect(handleCard.awareUserIds).toEqual(['user-sam']);

    const handleAssignedUpdate = await samClient.callTool({
      name: 'update_card',
      arguments: {
        cardId: handleCard.id,
        assignedUserIds: ['@sam'],
      },
    });
    expect((handleAssignedUpdate as { isError?: boolean }).isError).not.toBe(true);
    expect(parseToolText<{ card: Card }>(handleAssignedUpdate).card.assignedUserIds).toEqual([
      'user-sam',
    ]);

    const badHandleCreate = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Unknown handle card',
        assignedUserIds: ['nonexistent_handle'],
      },
    });
    expect((badHandleCreate as { isError?: boolean }).isError).toBe(true);
    expect(parseToolText<{ error: { code: string } }>(badHandleCreate).error.code).toBe(
      'UNKNOWN_USER',
    );

    // Phase 8: tool schemas publish aliases and handlers resolve trelloUrl/trelloShortLink and query
    const listedTools = await samClient.listTools();
    const searchTool = listedTools.tools.find((t) => t.name === 'search_cards');
    const searchProps = Object.keys(
      (searchTool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {},
    );
    expect(searchProps).toEqual(expect.arrayContaining(['q', 'query', 'archived']));
    const searchRequired = (searchTool?.inputSchema as { required?: string[] })?.required ?? [];
    expect(searchRequired).not.toContain('q');

    const trelloTool = listedTools.tools.find((t) => t.name === 'get_card_by_trello');
    const trelloProps = Object.keys(
      (trelloTool?.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {},
    );
    expect(trelloProps).toEqual(
      expect.arrayContaining(['url', 'shortLink', 'trelloUrl', 'trelloShortLink']),
    );

    const byShortLink = parseToolText<{ card: Card }>(
      await samClient.callTool({
        name: 'get_card_by_trello',
        arguments: { shortLink: 'UnIqT01' },
      }),
    ).card;
    const byTrelloShortLink = parseToolText<{ card: Card }>(
      await samClient.callTool({
        name: 'get_card_by_trello',
        arguments: { trelloShortLink: 'UnIqT01' },
      }),
    ).card;
    const byTrelloUrl = parseToolText<{ card: Card }>(
      await samClient.callTool({
        name: 'get_card_by_trello',
        arguments: { trelloUrl: 'https://trello.com/c/UnIqT01/any-slug' },
      }),
    ).card;
    expect(byTrelloShortLink.id).toBe(byShortLink.id);
    expect(byTrelloUrl.id).toBe(byShortLink.id);

    const searchByQ = parseToolText<{ cards: Card[] }>(
      await samClient.callTool({
        name: 'search_cards',
        arguments: { q: 'Blood Pressure' },
      }),
    ).cards;
    const searchByQuery = parseToolText<{ cards: Card[] }>(
      await samClient.callTool({
        name: 'search_cards',
        arguments: { query: 'Blood Pressure' },
      }),
    ).cards;
    expect(searchByQuery.map((c) => c.id)).toEqual(searchByQ.map((c) => c.id));
    expect(searchByQuery.length).toBeGreaterThanOrEqual(1);

    // Consolidated nextActionAt / nextActionInDays / nextActionReason & structured waitingOn on MCP
    const waitingCreate = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Waiting on contractor quote',
        status: 'blocked',
        waitingOn: 'Contractor estimate',
        nextActionAt: '2026-12-10T14:00:00.000Z',
        nextActionReason: 'waiting_on_person',
        assignedUserIds: ['sam'],
      },
    });
    expect((waitingCreate as { isError?: boolean }).isError).not.toBe(true);
    const waitingCard = parseToolText<{ card: Card }>(waitingCreate).card;
    expect(waitingCard.waitingOn).toMatchObject({ person: 'Contractor estimate', reason: null });
    expect(waitingCard.nextActionAt).toBe('2026-12-10T14:00:00.000Z');
    expect(waitingCard.nextActionReason).toBe('waiting_on_person');
    expect(waitingCard.checkBackAt).toBe('2026-12-10T14:00:00.000Z');

    const waitingUpdate = await samClient.callTool({
      name: 'update_card',
      arguments: {
        cardId: waitingCard.id,
        waitingOn: 'Updated vendor contact',
        nextActionAt: '2026-12-12T15:00:00.000Z',
        nextActionReason: 'waiting_on_person',
      },
    });
    expect((waitingUpdate as { isError?: boolean }).isError).not.toBe(true);
    const updatedWaiting = parseToolText<{ card: Card }>(waitingUpdate).card;
    expect(updatedWaiting.waitingOn).toMatchObject({
      person: 'Updated vendor contact',
      reason: null,
    });
    expect(updatedWaiting.nextActionAt).toBe('2026-12-12T15:00:00.000Z');
    expect(updatedWaiting.checkBackAt).toBe('2026-12-12T15:00:00.000Z');
    expect(updatedWaiting.status).toBe('blocked');

    const followUpAt = '2026-06-01T13:00:00.000Z';
    const followUpCreate = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'MCP blocked follow-up',
        status: 'blocked',
        nextActionAt: followUpAt,
        nextActionReason: 'follow_up',
        assignedUserIds: ['sam'],
      },
    });
    expect((followUpCreate as { isError?: boolean }).isError).not.toBe(true);
    const followUpCard = parseToolText<{ card: Card }>(followUpCreate).card;
    expect(followUpCard.nextActionAt).toBe(followUpAt);
    expect(followUpCard.nextActionReason).toBe('follow_up');
    expect(followUpCard.followUpAt).toBe(followUpAt);

    const followUpUpdate = await samClient.callTool({
      name: 'update_card',
      arguments: {
        cardId: followUpCard.id,
        nextActionAt: '2026-06-08T13:00:00.000Z',
        nextActionReason: 'follow_up',
      },
    });
    expect((followUpUpdate as { isError?: boolean }).isError).not.toBe(true);
    expect(parseToolText<{ card: Card }>(followUpUpdate).card.followUpAt).toBe(
      '2026-06-08T13:00:00.000Z',
    );

    const rejectedFollowUp = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'MCP todo follow-up',
        status: 'todo',
        nextActionAt: followUpAt,
        nextActionReason: 'follow_up',
        assignedUserIds: ['sam'],
      },
    });
    expect((rejectedFollowUp as { isError?: boolean }).isError).toBe(true);

    const bulkFollowUp = await samClient.callTool({
      name: 'bulk_update_cards',
      arguments: {
        updates: [{ cardId: followUpCard.id, nextActionAt: null }],
      },
    });
    expect((bulkFollowUp as { isError?: boolean }).isError).not.toBe(true);
    expect(parseToolText<{ cards: Card[] }>(bulkFollowUp).cards[0]?.followUpAt).toBeNull();
    expect(parseToolText<{ cards: Card[] }>(bulkFollowUp).cards[0]?.nextActionAt).toBeNull();

    // Legacy aliases are rejected on MCP writes
    const rejectedLegacy = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Should reject legacy checkBackAt',
        checkBackAt: '2026-12-02',
      },
    });
    expect((rejectedLegacy as { isError?: boolean }).isError).toBe(true);

    // waitingOn object { person, reason? } normalization + relative nextActionInDays + handle assignees
    const waitingObjCreate = await samClient.callTool({
      name: 'create_card',
      arguments: {
        title: 'Waiting object normalization',
        assignedUserIds: ['sam', '@alex'],
        waitingOn: { person: 'External vendor', reason: 'Quote confirmation' },
        dueInDays: 5,
        nextActionInDays: 2,
      },
    });
    expect((waitingObjCreate as { isError?: boolean }).isError).not.toBe(true);
    const waitingObjCard = parseToolText<{ card: Card }>(waitingObjCreate).card;
    expect(waitingObjCard.assignedUserIds).toEqual(['user-sam', 'user-alex']);
    expect(waitingObjCard.waitingOn).toMatchObject({
      person: 'External vendor',
      reason: 'Quote confirmation',
    });
    expect(waitingObjCard.due).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(waitingObjCard.nextActionReason).toBe('waiting_on_person');
    expect(waitingObjCard.nextActionAt).toBeTruthy();

    const waitingObjUpdate = await samClient.callTool({
      name: 'update_card',
      arguments: {
        cardId: waitingObjCard.id,
        waitingOn: { person: 'Inspector', reason: null },
      },
    });
    expect((waitingObjUpdate as { isError?: boolean }).isError).not.toBe(true);
    expect(parseToolText<{ card: Card }>(waitingObjUpdate).card.waitingOn).toMatchObject({
      person: 'Inspector',
      reason: null,
    });

    // Clearing nextActionAt while waitingOn remains set succeeds with non-blocking warning
    const warnClear = await samClient.callTool({
      name: 'update_card',
      arguments: {
        cardId: waitingObjCard.id,
        nextActionAt: null,
      },
    });
    expect((warnClear as { isError?: boolean }).isError).not.toBe(true);
    expect(parseToolText<{ warnings?: Array<{ code: string }> }>(warnClear).warnings).toEqual([
      expect.objectContaining({ code: 'WAITING_ON_MISSING_NEXT_ACTION' }),
    ]);

    // get_card supports `id` alias and rejects conflicting cardId + id
    const getByIdAlias = await samClient.callTool({
      name: 'get_card',
      arguments: { id: waitingObjCard.id },
    });
    expect((getByIdAlias as { isError?: boolean }).isError).not.toBe(true);
    expect(parseToolText<{ card: Card }>(getByIdAlias).card.id).toBe(waitingObjCard.id);

    const getConflictingIds = await samClient.callTool({
      name: 'get_card',
      arguments: { cardId: waitingObjCard.id, id: waitingCard.id },
    });
    expect((getConflictingIds as { isError?: boolean }).isError).toBe(true);
    expect(parseToolText<{ error: { code: string } }>(getConflictingIds).error.code).toBe(
      'VALIDATION_ERROR',
    );

    // Compact responses normalize legacy date-only ISO strings (dueHasTime: false) while keeping timed ISO strings
    const nowIso = new Date().toISOString();
    const legacyMidnightId = 'card-legacy-midnight-due';
    const legacyHourId = 'card-legacy-hour-due';
    const timedDueId = 'card-timed-due';
    const baseLegacy = {
      description: '',
      status: 'todo',
      tags: ['legacy-due-check'],
      assignedUserIds: ['user-sam'],
      awareUserIds: [],
      visibleToUserIds: ['user-sam'],
      priorityScore: 50,
      priorityReason: 'Legacy due formatting check',
      dueFirm: false,
      recurrence: null,
      pinned: false,
      deferUntil: null,
      waitingOn: null,
      checkBackAt: null,
      checkBackNotifiedAt: null,
      lastCompletedAt: null,
      links: [],
      checklists: [],
      commentCount: 0,
      archived: false,
      enteredStatusAt: nowIso,
      lastTouchedAt: nowIso,
      createdBy: 'user-sam',
      createdAt: nowIso,
      updatedAt: nowIso,
      searchTokens: ['legacy', 'due', 'check'],
      trelloUrl: null,
      trelloShortLink: null,
      dueSoonNotifiedAt: null,
      overdueNotifiedAt: null,
    };
    await db
      .collection('cards')
      .doc(legacyMidnightId)
      .set({
        ...baseLegacy,
        id: legacyMidnightId,
        title: 'Legacy midnight UTC date-only',
        due: '2026-12-05T00:00:00.000Z',
        dueHasTime: false,
      });
    await db
      .collection('cards')
      .doc(legacyHourId)
      .set({
        ...baseLegacy,
        id: legacyHourId,
        title: 'Legacy morning UTC date-only',
        due: '2026-12-05T10:00:00.000Z',
        dueHasTime: false,
      });
    await db
      .collection('cards')
      .doc(timedDueId)
      .set({
        ...baseLegacy,
        id: timedDueId,
        title: 'Actual timed due',
        due: '2026-12-05T17:00:00-05:00',
        dueHasTime: true,
      });

    const compactLegacyList = parseToolText<{
      cards: Array<{ id: string; due: string | null; dueHasTime: boolean }>;
      compact: boolean;
      returned: number;
    }>(
      await samClient.callTool({
        name: 'list_cards',
        arguments: { tag: 'legacy-due-check' },
      }),
    );
    expect(compactLegacyList.compact).toBe(true);
    expect(compactLegacyList.returned).toBe(3);
    expect(compactLegacyList.cards.find((c) => c.id === legacyMidnightId)?.due).toBe('2026-12-05');
    expect(compactLegacyList.cards.find((c) => c.id === legacyHourId)?.due).toBe('2026-12-05');
    expect(compactLegacyList.cards.find((c) => c.id === timedDueId)?.due).toBe(
      '2026-12-05T17:00:00-05:00',
    );

    const compactLegacySnapshot = parseToolText<{
      compact: boolean;
      returned: number;
      limit: number | null;
      cards: Array<{ id: string; due: string | null }>;
    }>(
      await samClient.callTool({
        name: 'get_workspace_snapshot',
        arguments: { limit: 200 },
      }),
    );
    expect(compactLegacySnapshot.compact).toBe(true);
    expect(compactLegacySnapshot.limit).toBe(200);
    expect(compactLegacySnapshot.returned).toBe(compactLegacySnapshot.cards.length);
    expect(compactLegacySnapshot.cards.find((c) => c.id === legacyMidnightId)?.due).toBe(
      '2026-12-05',
    );
    expect(compactLegacySnapshot.cards.find((c) => c.id === legacyHourId)?.due).toBe('2026-12-05');
    expect(compactLegacySnapshot.cards.find((c) => c.id === timedDueId)?.due).toBe(
      '2026-12-05T17:00:00-05:00',
    );

    await samClient.close();
  });

  it('writes notes through MCP without events and keeps search_notes inside the response budget', async () => {
    const client = await connectMcpClient(alexToken, { 'X-Agent-Name': 'Household Notes Bot' });
    const eventsBefore = (await db.collection('events').get()).size;

    const created = await client.callTool({
      name: 'create_note',
      arguments: {
        title: 'Northwind Zoo',
        body: 'The butterfly house at Northwind Zoo opens at noon.',
        tags: ['index'],
        agentName: 'Household Notes Bot',
      },
    });
    expect((created as { isError?: boolean }).isError).not.toBe(true);
    const createdNote = parseToolText<{
      id: string;
      note: { createdBy: { actorType: string; agentName: string | null } };
    }>(created);
    expect(createdNote.note.createdBy.actorType).toBe('agent');
    expect(createdNote.note.createdBy.agentName).toBe('Household Notes Bot');

    const updated = await client.callTool({
      name: 'update_note',
      arguments: {
        noteId: createdNote.id,
        body: 'The butterfly house at Northwind Zoo opens at one.',
      },
    });
    expect((updated as { isError?: boolean }).isError).not.toBe(true);
    expect((await db.collection('events').get()).size).toBe(eventsBefore);

    const searched = await client.callTool({
      name: 'search_notes',
      arguments: { q: 'northwind' },
    });
    const searchedRaw = searched as { content: Array<{ text?: string }>; isError?: boolean };
    expect(searchedRaw.isError).not.toBe(true);
    const searchedText = searchedRaw.content[0]?.text ?? '';
    expect(Buffer.byteLength(searchedText, 'utf8')).toBeLessThanOrEqual(
      DEFAULT_MCP_MAX_RESPONSE_BYTES,
    );
    const hits = JSON.parse(searchedText) as {
      notes: Array<{ id: string; excerpt: string }>;
    };
    const hit = hits.notes.find((note) => note.id === createdNote.id);
    expect(hit?.excerpt.toLowerCase()).toContain('northwind');

    await client.close();
  });

  it('keeps get_workspace_snapshot under the MCP response cap with many deferred cards and oversized full view', async () => {
    const snapDb = getTestFirestore();
    await clearFirestoreEmulator();
    await seedEmulator(snapDb);
    const freshSamToken = await getAuthToken('sam');
    const samClient = await connectMcpClient(freshSamToken);

    const openIds: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      const res = await fetch(`${BASE_URL}/api/cards`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${freshSamToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: `Snapshot budget open card ${String(i).padStart(2, '0')}`,
          description: i === 0 ? 'B'.repeat(19_500) : `Open detail ${i}`,
          assignedUserIds: ['user-sam'],
          priorityScore: 100 - i,
          ...(i === 0 ? { pinned: true } : {}),
        }),
      });
      expect(res.status).toBe(201);
      openIds.push(((await res.json()) as { id: string }).id);
    }

    const baseMs = Date.now();
    for (let i = 0; i < 30; i += 1) {
      const res = await fetch(`${BASE_URL}/api/cards`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${freshSamToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: `Snapshot budget deferred card ${String(i).padStart(2, '0')}`,
          deferUntil: new Date(baseMs + (i + 2) * 86_400_000).toISOString(),
          assignedUserIds: ['user-sam'],
        }),
      });
      expect(res.status).toBe(201);
    }

    // 1. Default compact snapshot pages cleanly with deferredTruncated: true on page 1
    const seenOpenIds: string[] = [];
    let cursor: string | undefined;
    let pageIdx = 0;
    do {
      const res = await samClient.callTool({
        name: 'get_workspace_snapshot',
        arguments: cursor ? { cursor } : {},
      });
      expect((res as { isError?: boolean }).isError).not.toBe(true);
      const rawText = (res as { content: Array<{ text?: string }> }).content[0]?.text ?? '';
      expect(Buffer.byteLength(rawText, 'utf8')).toBeLessThanOrEqual(
        DEFAULT_MCP_MAX_RESPONSE_BYTES,
      );
      const parsed = JSON.parse(rawText) as {
        cards: Array<{ id: string }>;
        deferredCards: Array<{ id: string }>;
        deferredTruncated?: boolean;
        counts: { deferred: number };
        returned: number;
        nextCursor: string | null;
      };
      expect(parsed.returned).toBe(parsed.cards.length);
      expect(parsed.counts.deferred).toBe(30);
      if (pageIdx === 0) {
        expect(parsed.cards.length).toBeGreaterThan(0);
        expect(parsed.deferredCards.length).toBeGreaterThan(0);
        expect(parsed.deferredTruncated).toBe(true);
      } else {
        expect(parsed.deferredCards).toEqual([]);
        expect(parsed.deferredTruncated).toBeUndefined();
      }
      seenOpenIds.push(...parsed.cards.map((c) => c.id));
      cursor = parsed.nextCursor ?? undefined;
      pageIdx += 1;
    } while (cursor !== undefined && pageIdx < 10);

    expect(cursor).toBeUndefined();
    for (const id of openIds) {
      expect(seenOpenIds).toContain(id);
    }

    // 2. Full view with a 19.5 KB card description trims and stays under the cap
    const fullRes = await samClient.callTool({
      name: 'get_workspace_snapshot',
      arguments: { view: 'full' },
    });
    expect((fullRes as { isError?: boolean }).isError).not.toBe(true);
    const fullRaw = (fullRes as { content: Array<{ text?: string }> }).content[0]?.text ?? '';
    expect(Buffer.byteLength(fullRaw, 'utf8')).toBeLessThanOrEqual(DEFAULT_MCP_MAX_RESPONSE_BYTES);
    const fullParsed = JSON.parse(fullRaw) as {
      cards: Array<{ id: string; description: string; textTrimmed?: boolean }>;
      deferredTruncated?: boolean;
    };
    expect(fullParsed.cards).toHaveLength(1);
    expect(fullParsed.cards[0]?.id).toBe(openIds[0]);
    expect(fullParsed.cards[0]?.textTrimmed).toBe(true);
    expect(fullParsed.cards[0]?.description.length).toBeLessThan(19_500);
    expect(fullParsed.deferredTruncated).toBe(true);

    await samClient.close();
  });

  it('auto-onboards distinct OAuth MCP harnesses, enforces /api isolation, preserves edits, and handles disconnect/re-enable/reactivation', async () => {
    const mintOauthToken = async (
      handle: 'alex' | 'sam',
      oauthClientId: string,
      oauthSessionId: string,
    ): Promise<string> => {
      const res = await fetch(`${BASE_URL}/api/dev/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle, oauthClientId, oauthSessionId }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { token: string };
      return data.token;
    };

    const connectNamed = async (token: string, clientName: string): Promise<Client> => {
      const client = new Client({ name: clientName, version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
        requestInit: {
          headers: { authorization: `Bearer ${token}` },
        },
      });
      await client.connect(transport);
      return client;
    };

    const antigravityToken = await mintOauthToken('alex', 'client_dcr_antigravity_01', 'sid_ag_1');
    const chatgptToken = await mintOauthToken(
      'alex',
      'https://chatgpt.com/oauth/client.json',
      'sid_cg_1',
    );

    // 1. OAuth MCP tokens are strictly rejected on human/REST /api/* routes
    for (const path of ['/api/me', '/api/cards', '/api/agent-connections']) {
      const apiRes = await fetch(`${BASE_URL}${path}`, {
        headers: { authorization: `Bearer ${antigravityToken}` },
      });
      expect(apiRes.status).toBe(401);
    }

    // Create a card as Alex (human) so we can verify zero agent events are emitted
    const cardRes = await fetch(`${BASE_URL}/api/cards`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alexToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'OAuth harness attribution card' }),
    });
    expect(cardRes.status).toBe(201);
    const cardId = ((await cardRes.json()) as { card: Card }).card.id;
    const eventsBefore = (await db.collection('events').get()).size;

    // 2. Connect two harnesses and post comments via MCP
    const agClient = await connectNamed(antigravityToken, 'antigravity');
    const cgClient = await connectNamed(chatgptToken, 'mcp-client');

    const agComment = await agClient.callTool({
      name: 'add_comment',
      arguments: { cardId, text: 'Note from Antigravity' },
    });
    expect((agComment as { isError?: boolean }).isError).not.toBe(true);
    const agParsed = parseToolText<{
      comment: { actorType: string; platform: string | null; agentName: string | null };
    }>(agComment);
    expect(agParsed.comment.actorType).toBe('agent');
    expect(agParsed.comment.platform).toBe('Antigravity');
    expect(agParsed.comment.agentName).toBe('Antigravity');

    const cgComment = await cgClient.callTool({
      name: 'add_comment',
      arguments: { cardId, text: 'Note from ChatGPT' },
    });
    expect((cgComment as { isError?: boolean }).isError).not.toBe(true);
    const cgParsed = parseToolText<{
      comment: { actorType: string; platform: string | null; agentName: string | null };
    }>(cgComment);
    expect(cgParsed.comment.actorType).toBe('agent');
    expect(cgParsed.comment.platform).toBe('ChatGPT');
    expect(cgParsed.comment.agentName).toBe('ChatGPT');

    await agClient.close();
    await cgClient.close();

    // Agent-loop suppression: neither OAuth harness write emitted events
    expect((await db.collection('events').get()).size).toBe(eventsBefore);

    // 3. Both auto-created connections appear in Alex's /api/agent-connections (and not Sam's)
    const listRes = await fetch(`${BASE_URL}/api/agent-connections`, {
      headers: { authorization: `Bearer ${alexToken}` },
    });
    expect(listRes.status).toBe(200);
    const { connections } = (await listRes.json()) as { connections: AgentConnection[] };
    const agConn = connections.find((c) => c.oauthClientId === 'client_dcr_antigravity_01');
    const cgConn = connections.find(
      (c) => c.oauthClientId === 'https://chatgpt.com/oauth/client.json',
    );
    expect(agConn?.authType).toBe('oauth');
    expect(agConn?.platform).toBe('Antigravity');
    expect(cgConn?.authType).toBe('oauth');
    expect(cgConn?.platform).toBe('ChatGPT');

    // 4. PATCH renames platform + defaultAgentName + handle; subsequent initialize preserves edits
    const patchRes = await fetch(`${BASE_URL}/api/agent-connections/${agConn!.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${alexToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        platform: 'Custom Harness',
        defaultAgentName: 'Chief of Staff',
        handle: 'custom_ag',
      }),
    });
    expect(patchRes.status).toBe(200);

    const agClient2 = await connectNamed(antigravityToken, 'antigravity-renamed-upstream');
    const renamedComment = await agClient2.callTool({
      name: 'add_comment',
      arguments: { cardId, text: 'Note after rename' },
    });
    const renamedParsed = parseToolText<{
      comment: { platform: string | null; agentName: string | null };
    }>(renamedComment);
    expect(renamedParsed.comment.platform).toBe('Custom Harness');
    expect(renamedParsed.comment.agentName).toBe('Chief of Staff');
    await agClient2.close();

    // 5. Rotate is rejected on OAuth connections
    const rotateRes = await fetch(`${BASE_URL}/api/agent-connections/${agConn!.id}/rotate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alexToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(rotateRes.status).toBe(400);

    // 6. Disconnect immediately blocks old sid with 401; re-enable restores access
    const disconnectRes = await fetch(`${BASE_URL}/api/agent-connections/${agConn!.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${alexToken}` },
    });
    expect(disconnectRes.status).toBe(200);

    const blockedAfterDisconnect = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${antigravityToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(blockedAfterDisconnect.status).toBe(401);

    const reenableRes = await fetch(`${BASE_URL}/api/agent-connections/${agConn!.id}/reenable`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alexToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(reenableRes.status).toBe(200);

    const allowedAfterReenable = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${antigravityToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(allowedAfterReenable.status).toBe(200);

    // 7. Disconnect again -> fresh consent sid issued after revocation auto-reactivates preserving custom metadata; old sid stays 401
    const disconnectAgain = await fetch(`${BASE_URL}/api/agent-connections/${agConn!.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${alexToken}` },
    });
    expect(disconnectAgain.status).toBe(200);

    // JWT `iat` has 1-second resolution; wait until the next second so fresh consent has iat > revokedAt.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const freshAgToken = await mintOauthToken('alex', 'client_dcr_antigravity_01', 'sid_ag_2');
    const agClientFresh = await connectNamed(freshAgToken, 'antigravity');
    const freshComment = await agClientFresh.callTool({
      name: 'add_comment',
      arguments: { cardId, text: 'Note after fresh consent' },
    });
    const freshParsed = parseToolText<{
      comment: { platform: string | null; agentName: string | null };
    }>(freshComment);
    expect(freshParsed.comment.platform).toBe('Custom Harness');
    expect(freshParsed.comment.agentName).toBe('Chief of Staff');
    await agClientFresh.close();

    const oldSidStillBlocked = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${antigravityToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(oldSidStillBlocked.status).toBe(401);
  });

  it('supports add_comment with agentName and replays write tools safely via idempotencyKey', async () => {
    const client = await connectMcpClient(alexToken);
    try {
      const created = await client.callTool({
        name: 'create_card',
        arguments: {
          title: 'MCP idempotent writes card',
          assignedUserIds: ['user-alex'],
          awareUserIds: ['user-sam'],
          due: '2026-05-03',
          recurrence: {
            type: 'interval_after_completion',
            every: 7,
            unit: 'days',
          },
          idempotencyKey: 'mcp-create-idem-1',
        },
      });
      expect((created as { isError?: boolean }).isError).not.toBe(true);
      const createdBody = parseToolText<{ id: string; card: Card; replayed: boolean }>(created);
      expect(createdBody.replayed).toBe(false);
      const cardId = createdBody.id;

      // add_comment with explicit agentName + idempotencyKey
      const cmt1 = await client.callTool({
        name: 'add_comment',
        arguments: {
          cardId,
          text: 'Verified card state',
          agentName: 'Comment Bot',
          idempotencyKey: 'mcp-comment-idem-1',
        },
      });
      expect((cmt1 as { isError?: boolean }).isError).not.toBe(true);
      const cmt1Body = parseToolText<{
        comment: { id: string; actorType: string; agentName: string | null };
        card: Card;
        replayed: boolean;
      }>(cmt1);
      expect(cmt1Body.replayed).toBe(false);
      expect(cmt1Body.comment.actorType).toBe('agent');
      expect(cmt1Body.comment.agentName).toBe('Comment Bot');
      expect('searchTokens' in cmt1Body.card).toBe(false);
      expect(cmt1Body.card.commentCount).toBe(1);

      const cmt2 = await client.callTool({
        name: 'add_comment',
        arguments: {
          cardId,
          text: 'Verified card state',
          agentName: 'Comment Bot',
          idempotencyKey: 'mcp-comment-idem-1',
        },
      });
      expect((cmt2 as { isError?: boolean }).isError).not.toBe(true);
      const cmt2Body = parseToolText<{
        comment: { id: string };
        card: Card;
        replayed: boolean;
      }>(cmt2);
      expect(cmt2Body.replayed).toBe(true);
      expect(cmt2Body.comment.id).toBe(cmt1Body.comment.id);
      expect(cmt2Body.card.commentCount).toBe(1);
      expect((await db.collection('cards').doc(cardId).collection('comments').get()).size).toBe(1);

      // manage_checklist: create_checklist
      const chk1 = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'create_checklist',
          cardId,
          title: 'Prep steps',
          idempotencyKey: 'mcp-chk-create-1',
        },
      });
      const chk2 = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'create_checklist',
          cardId,
          title: 'Prep steps',
          idempotencyKey: 'mcp-chk-create-1',
        },
      });
      const chk1Body = parseToolText<{ checklist: { id: string }; card: Card; replayed: boolean }>(
        chk1,
      );
      const chk2Body = parseToolText<{ checklist: { id: string }; card: Card; replayed: boolean }>(
        chk2,
      );
      expect(chk1Body.replayed).toBe(false);
      expect(chk2Body.replayed).toBe(true);
      expect(chk2Body.checklist.id).toBe(chk1Body.checklist.id);
      expect(chk2Body.card.checklists).toHaveLength(1);
      const checklistId = chk1Body.checklist.id;

      // manage_checklist: add_item
      const item1 = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'add_item',
          cardId,
          checklistId,
          text: 'Inspect latch',
          idempotencyKey: 'mcp-chk-item-1',
        },
      });
      const item2 = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'add_item',
          cardId,
          checklistId,
          text: 'Inspect latch',
          idempotencyKey: 'mcp-chk-item-1',
        },
      });
      const item1Body = parseToolText<{ item: { id: string }; card: Card; replayed: boolean }>(
        item1,
      );
      const item2Body = parseToolText<{ item: { id: string }; card: Card; replayed: boolean }>(
        item2,
      );
      expect(item1Body.replayed).toBe(false);
      expect(item2Body.replayed).toBe(true);
      expect(item2Body.item.id).toBe(item1Body.item.id);
      expect(item2Body.card.checklists[0]?.items).toHaveLength(1);
      const itemId = item1Body.item.id;

      // toggle_checklist_item
      const tog1 = await client.callTool({
        name: 'toggle_checklist_item',
        arguments: {
          cardId,
          checklistId,
          itemId,
          checked: true,
          idempotencyKey: 'mcp-chk-toggle-1',
        },
      });
      const tog2 = await client.callTool({
        name: 'toggle_checklist_item',
        arguments: {
          cardId,
          checklistId,
          itemId,
          checked: true,
          idempotencyKey: 'mcp-chk-toggle-1',
        },
      });
      const tog1Body = parseToolText<{
        item: { checked: boolean };
        card: Card;
        replayed: boolean;
      }>(tog1);
      const tog2Body = parseToolText<{
        item: { checked: boolean };
        card: Card;
        replayed: boolean;
      }>(tog2);
      expect(tog1Body.replayed).toBe(false);
      expect(tog1Body.item.checked).toBe(true);
      expect(tog2Body.replayed).toBe(true);
      expect(tog2Body.card.updatedAt).toBe(tog1Body.card.updatedAt);

      // manage_link: add
      const lnk1 = await client.callTool({
        name: 'manage_link',
        arguments: {
          action: 'add',
          cardId,
          url: 'https://example.test/guide',
          label: 'Guide',
          idempotencyKey: 'mcp-link-add-1',
        },
      });
      const lnk2 = await client.callTool({
        name: 'manage_link',
        arguments: {
          action: 'add',
          cardId,
          url: 'https://example.test/guide',
          label: 'Guide',
          idempotencyKey: 'mcp-link-add-1',
        },
      });
      const lnk1Body = parseToolText<{ link: { id: string }; card: Card; replayed: boolean }>(lnk1);
      const lnk2Body = parseToolText<{ link: { id: string }; card: Card; replayed: boolean }>(lnk2);
      expect(lnk1Body.replayed).toBe(false);
      expect(lnk2Body.replayed).toBe(true);
      expect(lnk2Body.link.id).toBe(lnk1Body.link.id);
      expect(lnk2Body.card.links).toHaveLength(1);

      // complete_card on recurring card advances once
      const comp1 = await client.callTool({
        name: 'complete_card',
        arguments: {
          cardId,
          idempotencyKey: 'mcp-complete-rec-1',
        },
      });
      const comp2 = await client.callTool({
        name: 'complete_card',
        arguments: {
          cardId,
          idempotencyKey: 'mcp-complete-rec-1',
        },
      });
      const comp1Body = parseToolText<{ card: Card; recurringReset: boolean; replayed: boolean }>(
        comp1,
      );
      const comp2Body = parseToolText<{ card: Card; recurringReset: boolean; replayed: boolean }>(
        comp2,
      );
      expect(comp1Body.replayed).toBe(false);
      expect(comp1Body.recurringReset).toBe(true);
      expect(comp2Body.replayed).toBe(true);
      expect(comp2Body.recurringReset).toBe(true);
      expect(comp2Body.card.due).toBe(comp1Body.card.due);
      expect(comp2Body.card.lastCompletedAt).toBe(comp1Body.card.lastCompletedAt);
    } finally {
      await client.close();
    }
  });

  it('supports plain-language recurrence presets, cadence, priorityBreakdown, and transparent pagination metadata', async () => {
    const client = await connectMcpClient(alexToken);
    try {
      const createdPreset = await client.callTool({
        name: 'create_card',
        arguments: {
          title: 'Monthly appliance filter maintenance',
          assignedUserIds: ['user-alex'],
          awareUserIds: ['user-sam'],
          priorityScore: 40,
          due: '2026-12-26',
          dueFirm: true,
          recurrence: 'second_saturday_monthly',
        },
      });
      expect((createdPreset as { isError?: boolean }).isError).not.toBe(true);
      const createdBody = parseToolText<{ id: string; card: PublicCard }>(createdPreset);
      expect(createdBody.card.recurrence).toEqual({
        type: 'monthly_nth_weekday',
        nth: 2,
        weekday: 6,
        hour: 9,
        minute: 0,
      });
      expect(createdBody.card.cadence).toBe('2nd Saturday of each month at 9:00 AM');
      expect(createdBody.card.priorityBreakdown).toMatchObject({
        base: 40,
        curve: 'firm',
        escalation: 'auto',
      });
      expect(createdBody.card.priorityBreakdown.effective).toBe(
        createdBody.card.priorityBreakdown.base! + createdBody.card.priorityBreakdown.dueDateBonus,
      );

      const updatedPreset = await client.callTool({
        name: 'update_card',
        arguments: {
          cardId: createdBody.id,
          recurrence: { preset: 'last_saturday_monthly', time: '09:00', timezone: 'UTC' },
        },
      });
      expect((updatedPreset as { isError?: boolean }).isError).not.toBe(true);

      const fetched = await client.callTool({
        name: 'get_card',
        arguments: { cardId: createdBody.id },
      });
      const fetchedCard = parseToolText<{ card: PublicCard }>(fetched).card;
      expect(fetchedCard.recurrence).toEqual({
        type: 'monthly_nth_weekday',
        nth: -1,
        weekday: 6,
        hour: 9,
        minute: 0,
        timezone: 'UTC',
      });
      expect(fetchedCard.cadence).toBe('Last Saturday of each month at 9:00 AM');
      expect(fetchedCard.priorityBreakdown.effective).toBe(fetchedCard.priorityScore);

      const plainCard = await client.callTool({
        name: 'create_card',
        arguments: {
          title: 'Non-recurring checklist errand',
          assignedUserIds: ['user-alex'],
        },
      });
      const plainCardId = parseToolText<{ id: string }>(plainCard).id;

      const listed = await client.callTool({
        name: 'list_cards',
        arguments: { view: 'compact', limit: 100 },
      });
      const listBody = parseToolText<{
        cards: CompactCard[];
        maxLimit: number;
        pageByteBudget: number | null;
        cappedBy: 'byte_budget' | 'limit' | 'scan_limit' | null;
        totalCount: number;
        statusCounts: { todo: number; doing: number; blocked: number; done: number };
      }>(listed);
      expect(listBody.maxLimit).toBe(200);
      expect(listBody.pageByteBudget).toBe(15_000);
      expect(
        listBody.statusCounts.todo +
          listBody.statusCounts.doing +
          listBody.statusCounts.blocked +
          listBody.statusCounts.done,
      ).toBe(listBody.totalCount);
      const compactRecurring = listBody.cards.find((entry) => entry.id === createdBody.id);
      const compactPlain = listBody.cards.find((entry) => entry.id === plainCardId);
      if (compactRecurring) {
        expect(compactRecurring.cadence).toBe('Last Saturday of each month at 9:00 AM');
      }
      if (compactPlain) {
        expect('cadence' in compactPlain).toBe(false);
      }

      const recurringRes = await client.callTool({
        name: 'list_recurring_cards',
        arguments: { horizonDays: 90, limit: 50 },
      });
      const recurringBody = parseToolText<{
        recurring: Array<{
          card: PublicCard;
          cadence: string;
          cadenceLabel: string;
          nextOccurrences: string[];
        }>;
        counts: {
          recurring: number;
          deferredCards: number;
          followUpCards: number;
          checkBackCards: number;
        };
        totalCount: number;
        maxLimit: number;
        limit: number | null;
        pageByteBudget: number | null;
        cappedBy: 'byte_budget' | 'limit' | null;
      }>(recurringRes);
      expect(recurringBody.maxLimit).toBe(50);
      expect(recurringBody.limit).toBe(50);
      expect(recurringBody.pageByteBudget).toBe(15_000);
      expect(recurringBody.totalCount).toBe(
        recurringBody.counts.recurring +
          recurringBody.counts.deferredCards +
          recurringBody.counts.followUpCards +
          recurringBody.counts.checkBackCards,
      );
      const monthlyEntry = recurringBody.recurring.find(
        (entry) => entry.card.id === createdBody.id,
      );
      if (monthlyEntry) {
        expect(monthlyEntry.cadence).toBe('Last Saturday of each month at 9:00 AM');
        expect(monthlyEntry.cadenceLabel).toBe('Last Saturday of each month at 9:00 AM');
      }

      const completed = await client.callTool({
        name: 'complete_card',
        arguments: { cardId: createdBody.id },
      });
      const completedBody = parseToolText<{ card: PublicCard; recurringReset: boolean }>(completed);
      expect(completedBody.recurringReset).toBe(true);
      expect(completedBody.card.cadence).toBe('Last Saturday of each month at 9:00 AM');
      const nextDueDate = new Date(completedBody.card.due!);
      expect(nextDueDate.getUTCDay()).toBe(6);
      expect(nextDueDate.getUTCHours()).toBe(9);
      expect(nextDueDate.getUTCMinutes()).toBe(0);
      const weekLater = new Date(nextDueDate.getTime() + 7 * 86_400_000);
      expect(weekLater.getUTCMonth()).not.toBe(nextDueDate.getUTCMonth());
    } finally {
      await client.close();
    }
  });

  it('positions checklist items on add_item and reorders via manage_checklist reorder_items with idempotency', async () => {
    const client = await connectMcpClient(alexToken);
    try {
      const created = await client.callTool({
        name: 'create_card',
        arguments: {
          title: 'Monthly home checklist',
          assignedUserIds: ['user-alex'],
          checklists: [
            {
              title: 'Monthly maintenance',
              items: [{ text: 'Disposal' }, { text: 'Shower' }],
            },
          ],
        },
      });
      expect((created as { isError?: boolean }).isError).not.toBe(true);
      const card = parseToolText<{ id: string; card: PublicCard }>(created).card;
      const checklist = card.checklists[0]!;
      const disposalId = checklist.items[0]!.id;
      const showerId = checklist.items[1]!.id;

      // Insert afterItemId: Disposal -> Washing machine -> Shower
      const addedAfter = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'add_item',
          cardId: card.id,
          checklistId: checklist.id,
          text: 'Washing machine: run a cleaning cycle',
          afterItemId: disposalId,
          idempotencyKey: 'mcp-pos-after-1',
        },
      });
      expect((addedAfter as { isError?: boolean }).isError).not.toBe(true);
      const addedAfterBody = parseToolText<{
        card: PublicCard;
        item: { id: string; text: string };
      }>(addedAfter);
      expect(addedAfterBody.card.checklists[0]?.items.map((item) => item.text)).toEqual([
        'Disposal',
        'Washing machine: run a cleaning cycle',
        'Shower',
      ]);

      // Replay idempotently
      const addedAfterReplay = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'add_item',
          cardId: card.id,
          checklistId: checklist.id,
          text: 'Washing machine: run a cleaning cycle',
          afterItemId: disposalId,
          idempotencyKey: 'mcp-pos-after-1',
        },
      });
      expect((addedAfterReplay as { isError?: boolean }).isError).not.toBe(true);
      const replayBody = parseToolText<{
        card: PublicCard;
        item: { id: string; text: string };
      }>(addedAfterReplay);
      expect(replayBody.item.id).toBe(addedAfterBody.item.id);
      expect(replayBody.card.checklists[0]?.items).toHaveLength(3);

      // Insert at position 0
      const addedTop = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'add_item',
          cardId: card.id,
          checklistId: checklist.id,
          text: 'Smoke detector check',
          position: 0,
        },
      });
      expect((addedTop as { isError?: boolean }).isError).not.toBe(true);
      const addedTopBody = parseToolText<{ card: PublicCard; item: { id: string } }>(addedTop);
      expect(addedTopBody.card.checklists[0]?.items.map((item) => item.text)).toEqual([
        'Smoke detector check',
        'Disposal',
        'Washing machine: run a cleaning cycle',
        'Shower',
      ]);

      // Insert beforeItemId
      const addedBefore = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'add_item',
          cardId: card.id,
          checklistId: checklist.id,
          text: 'Bathroom fan dust',
          beforeItemId: showerId,
        },
      });
      expect((addedBefore as { isError?: boolean }).isError).not.toBe(true);
      const addedBeforeBody = parseToolText<{ card: PublicCard; item: { id: string } }>(
        addedBefore,
      );
      expect(addedBeforeBody.card.checklists[0]?.items.map((item) => item.text)).toEqual([
        'Smoke detector check',
        'Disposal',
        'Washing machine: run a cleaning cycle',
        'Bathroom fan dust',
        'Shower',
      ]);

      const washerId = addedAfterBody.item.id;
      const topId = addedTopBody.item.id;
      const fanId = addedBeforeBody.item.id;

      // Single-item reorder via reorder_items
      const singleMove = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'reorder_items',
          cardId: card.id,
          checklistId: checklist.id,
          itemId: showerId,
          position: 0,
        },
      });
      expect((singleMove as { isError?: boolean }).isError).not.toBe(true);
      const singleMoveBody = parseToolText<{ card: PublicCard }>(singleMove);
      expect(singleMoveBody.card.checklists[0]?.items.map((item) => item.id)).toEqual([
        showerId,
        topId,
        disposalId,
        washerId,
        fanId,
      ]);

      // Full permutation reorder_items + idempotencyKey replay
      const targetOrder = [fanId, washerId, disposalId, topId, showerId];
      const perm1 = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'reorder_items',
          cardId: card.id,
          checklistId: checklist.id,
          itemIds: targetOrder,
          idempotencyKey: 'mcp-reorder-perm-1',
        },
      });
      const perm2 = await client.callTool({
        name: 'manage_checklist',
        arguments: {
          action: 'reorder_items',
          cardId: card.id,
          checklistId: checklist.id,
          itemIds: targetOrder,
          idempotencyKey: 'mcp-reorder-perm-1',
        },
      });
      expect((perm1 as { isError?: boolean }).isError).not.toBe(true);
      expect((perm2 as { isError?: boolean }).isError).not.toBe(true);
      const perm1Body = parseToolText<{ card: PublicCard }>(perm1);
      const perm2Body = parseToolText<{ card: PublicCard }>(perm2);
      expect(perm1Body.card.checklists[0]?.items.map((item) => item.id)).toEqual(targetOrder);
      expect(perm2Body.card.checklists[0]?.items.map((item) => item.id)).toEqual(targetOrder);
      expect(perm2Body.card.updatedAt).toBe(perm1Body.card.updatedAt);
    } finally {
      await client.close();
    }
  });
});

import { expect, test, type Page } from '@playwright/test';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';

async function hasHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const win = globalThis as unknown as {
      innerWidth: number;
      document: { documentElement: { scrollWidth: number } };
    };
    return win.document.documentElement.scrollWidth > win.innerWidth;
  });
}

async function seedUsersAndSampleCard(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: HTTP ${res.status}`);
  }

  const { getApp, getApps, initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { seedEmulator } = await import('../scripts/seed-emulator.js');

  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore(app);
  await seedEmulator(db);
}

test.describe('M2.3 PWA Settings: Household Roster & Agent Connection API Keys', () => {
  test.beforeAll(async () => {
    await seedUsersAndSampleCard();
  });

  test('manages household roster, creates copy-once API key, verifies /api/workspace/snapshot access, reloads hidden, and revokes key', async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    // Sign in as Alex (admin) and navigate to Settings
    await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    // Household roster lists Alex & Sam; admin adds Taylor Rivera
    await expect(page.getByText('Sam Rivera')).toBeVisible();
    await page.getByLabel('Display name').fill('Taylor Rivera');
    await page.getByLabel('Email').fill('taylor@example.test');
    await page.getByLabel('Handle', { exact: true }).fill('taylor');
    await page.getByRole('button', { name: 'Add member' }).click();
    await expect(page.getByText('Added Taylor Rivera (@taylor).')).toBeVisible();
    await expect(page.getByText('taylor@example.test')).toBeVisible();

    // Create Automation Bot API key and capture copy-once secret
    await page.getByLabel('Platform name').fill('Automation Bot');
    await page.getByRole('button', { name: 'Create API key' }).click();

    const revealedCode = page.getByTestId('revealed-api-key');
    await expect(revealedCode).toBeVisible();
    const apiKey = (await revealedCode.innerText()).trim();
    expect(apiKey.startsWith('ak_')).toBe(true);

    await page.getByRole('button', { name: 'Done' }).click();
    await expect(revealedCode).toHaveCount(0);

    // Use captured ak_... key directly against GET /api/workspace/snapshot -> 200
    const snapshotOk = await request.get('/api/workspace/snapshot', {
      headers: {
        authorization: `Bearer ${apiKey}`,
        'x-agent-name': 'Chief of Staff',
      },
    });
    expect(snapshotOk.status()).toBe(200);
    const snapshotBody = (await snapshotOk.json()) as {
      ownerUserId: string;
      cards: unknown[];
    };
    expect(snapshotBody.ownerUserId).toBe('user-alex');
    expect(snapshotBody.cards.length).toBeGreaterThan(0);

    // Reload Settings -> secret is hidden, Automation Bot & prefix still displayed
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    await expect(page.getByText('Automation Bot', { exact: true })).toBeVisible();
    const pageTextAfterReload = await page.locator('body').innerText();
    expect(pageTextAfterReload).not.toContain(apiKey);
    expect(await hasHorizontalOverflow(page)).toBe(false);

    // Edit connection inline: update Platform name and Default agent name without rotating the key
    const connectionItem = page.locator('li', { hasText: 'Automation Bot' });
    await connectionItem.getByRole('button', { name: 'Edit' }).click();
    const editingItem = page
      .locator('li')
      .filter({ has: page.getByRole('button', { name: 'Save' }) });
    await editingItem.getByLabel('Platform name').fill('Relay Bot');
    await editingItem.getByLabel(/Default agent name/i).fill('Chief of Staff');
    await editingItem.getByRole('button', { name: 'Save' }).click();

    await expect(page.getByText('Relay Bot', { exact: true })).toBeVisible();
    await expect(page.getByText('Displays as: Chief of Staff via Relay Bot (agent)')).toBeVisible();

    // Reload and confirm updated metadata persists without horizontal overflow
    await page.reload();
    await expect(page.getByText('Relay Bot', { exact: true })).toBeVisible();
    await expect(page.getByText('Displays as: Chief of Staff via Relay Bot (agent)')).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    // Existing API key (without X-Agent-Name) now attributes writes using updated connection metadata
    const createdCardRes = await request.post('/api/cards', {
      headers: { authorization: `Bearer ${apiKey}` },
      data: { title: 'Renamed connection attribution check' },
    });
    expect(createdCardRes.status()).toBe(201);
    const createdCardJson = (await createdCardRes.json()) as { card: { id: string } };

    const commentRes = await request.post(`/api/cards/${createdCardJson.card.id}/comments`, {
      headers: { authorization: `Bearer ${apiKey}` },
      data: { text: 'Attributed from renamed connection' },
    });
    expect(commentRes.status()).toBe(201);
    const commentJson = (await commentRes.json()) as {
      comment: { agentName: string | null; platform: string | null };
    };
    expect(commentJson.comment.agentName).toBe('Chief of Staff');
    expect(commentJson.comment.platform).toBe('Relay Bot');

    // Revoke key -> connection marked Revoked -> snapshot returns 401
    await page.getByRole('button', { name: 'Revoke' }).click();
    await page.getByRole('button', { name: 'Confirm revoke' }).click();
    await expect(page.getByText('Revoked')).toBeVisible();

    const snapshotRevoked = await request.get('/api/workspace/snapshot', {
      headers: {
        authorization: `Bearer ${apiKey}`,
        'x-agent-name': 'Chief of Staff',
      },
    });
    expect(snapshotRevoked.status()).toBe(401);
  });

  test('displays auto-onboarded OAuth harnesses in Settings, edits attribution, disconnects, and re-enables', async ({
    page,
    request,
  }) => {
    await seedUsersAndSampleCard();
    await page.setViewportSize({ width: 390, height: 844 });

    // Mint human token and two distinct emulator OAuth MCP tokens
    const alexDevRes = await request.post('/api/dev/token', {
      data: { handle: 'alex' },
    });
    expect(alexDevRes.status()).toBe(200);
    const alexToken = ((await alexDevRes.json()) as { token: string }).token;

    const agTokenRes = await request.post('/api/dev/token', {
      data: {
        handle: 'alex',
        oauthClientId: 'client_dcr_e2e_ag_01',
        oauthSessionId: 'sid_e2e_ag_1',
      },
    });
    expect(agTokenRes.status()).toBe(200);
    const agToken = ((await agTokenRes.json()) as { token: string }).token;

    const cgTokenRes = await request.post('/api/dev/token', {
      data: {
        handle: 'alex',
        oauthClientId: 'https://chatgpt.com/oauth/client.json',
        oauthSessionId: 'sid_e2e_cg_1',
      },
    });
    expect(cgTokenRes.status()).toBe(200);
    const cgToken = ((await cgTokenRes.json()) as { token: string }).token;

    // Create a card and initialize both harnesses via /mcp
    const cardRes = await request.post('/api/cards', {
      headers: { authorization: `Bearer ${alexToken}` },
      data: { title: 'OAuth harness E2E card' },
    });
    expect(cardRes.status()).toBe(201);
    const cardId = ((await cardRes.json()) as { card: { id: string } }).card.id;

    const initMcp = async (token: string, clientName: string) => {
      const res = await request.post('/mcp', {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
        },
        data: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: clientName, version: '1.0.0' },
          },
        },
      });
      expect(res.status()).toBe(200);
    };

    const addMcpComment = async (token: string, text: string) => {
      const res = await request.post('/mcp', {
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
        },
        data: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'add_comment',
            arguments: { cardId, text },
          },
        },
      });
      expect(res.status()).toBe(200);
    };

    await initMcp(agToken, 'antigravity');
    await initMcp(cgToken, 'mcp-client');
    await addMcpComment(agToken, 'Comment from Antigravity E2E');
    await addMcpComment(cgToken, 'Comment from ChatGPT E2E');

    // Open Settings and verify both OAuth rows appear without Rotate buttons
    await page.goto('/');
    await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    const agItem = page.locator('li', { hasText: 'Antigravity' });
    const cgItem = page.locator('li', { hasText: 'ChatGPT' });
    await expect(agItem).toBeVisible();
    await expect(cgItem).toBeVisible();
    await expect(agItem.getByText('OAuth', { exact: true })).toBeVisible();
    await expect(agItem.getByRole('button', { name: 'Rotate' })).toHaveCount(0);
    await expect(agItem.getByRole('button', { name: 'Disconnect' })).toBeVisible();

    // Edit Antigravity row inline
    await agItem.getByRole('button', { name: 'Edit' }).click();
    const editingItem = page
      .locator('li')
      .filter({ has: page.getByRole('button', { name: 'Save' }) });
    await editingItem.getByLabel('Platform name').fill('Antigravity Dev');
    await editingItem.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Antigravity Dev', { exact: true })).toBeVisible();

    // Disconnect -> /mcp returns 401 -> Re-enable -> /mcp returns 200
    const renamedItem = page.locator('li', { hasText: 'Antigravity Dev' });
    await renamedItem.getByRole('button', { name: 'Disconnect' }).click();
    await renamedItem.getByRole('button', { name: 'Confirm disconnect' }).click();
    await expect(renamedItem.getByText('Revoked')).toBeVisible();
    await expect(renamedItem.getByRole('button', { name: 'Re-enable' })).toBeVisible();

    const blockedRes = await request.post('/mcp', {
      headers: {
        authorization: `Bearer ${agToken}`,
        accept: 'application/json, text/event-stream',
      },
      data: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
    });
    expect(blockedRes.status()).toBe(401);

    await renamedItem.getByRole('button', { name: 'Re-enable' }).click();
    await expect(renamedItem.getByText('Active')).toBeVisible();

    const restoredRes = await request.post('/mcp', {
      headers: {
        authorization: `Bearer ${agToken}`,
        accept: 'application/json, text/event-stream',
      },
      data: { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} },
    });
    expect(restoredRes.status()).toBe(200);

    // Check card detail shows distinct per-harness comment attribution
    await page.goto(`/cards/${cardId}`);
    const commentsSection = page.getByRole('region', { name: /Comments/i });
    await expect(commentsSection.getByText('Antigravity (agent)')).toBeVisible();
    await expect(commentsSection.getByText('ChatGPT (agent)')).toBeVisible();
  });
});

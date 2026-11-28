import { expect, test, type Page } from '@playwright/test';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:5050';

async function clearFirestore(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: HTTP ${res.status}`);
  }
}

async function seedUsersViaFirestoreRest(): Promise<void> {
  const { getApp, getApps, initializeApp } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const { SEED_USERS } = await import('../scripts/seed-emulator.js');

  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore(app);
  for (const user of SEED_USERS) {
    await db.collection('users').doc(user.id).set(user);
  }
}

async function getDevToken(handle: 'alex'): Promise<string> {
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

async function createCardViaApi(token: string, body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/cards`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Failed to create card: HTTP ${res.status} ${await res.text()}`);
  }
  const data = (await res.json()) as { card: { id: string } };
  return data.card.id;
}

async function prepareDesktopBoard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.removeItem('agent-kanban:desktop-view');
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
}

function trackConsoleErrors(page: Page): string[] {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => {
    consoleErrors.push(error.message);
  });
  return consoleErrors;
}

test.describe('M9.1 desktop kanban board', () => {
  test.beforeAll(async () => {
    await clearFirestore();
    await seedUsersViaFirestoreRest();
    const token = await getDevToken('alex');
    const todos = [90, 80, 70, 60, 50, 10];
    for (const [index, priorityScore] of todos.entries()) {
      await createCardViaApi(token, {
        title: `Board Todo ${index + 1}`,
        status: 'todo',
        priorityScore,
        priorityReason: 'Seeded for the board',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      });
    }
    await createCardViaApi(token, {
      title: 'Board Doing',
      status: 'doing',
      assignedUserIds: ['user-alex'],
      awareUserIds: ['user-sam'],
    });
    await createCardViaApi(token, {
      title: 'Board Blocked',
      status: 'blocked',
      assignedUserIds: ['user-alex'],
      awareUserIds: ['user-sam'],
    });
    await createCardViaApi(token, {
      title: 'Board Done',
      status: 'done',
      assignedUserIds: ['user-alex'],
      awareUserIds: ['user-sam'],
    });
    await createCardViaApi(token, {
      title: 'Board Snoozed',
      status: 'todo',
      deferUntil: '2027-06-01T15:00:00.000Z',
      assignedUserIds: ['user-alex'],
      awareUserIds: ['user-sam'],
    });
  });

  test('shows columns, keeps the board under the drawer, and toggles list', async ({ page }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    await prepareDesktopBoard(page);

    await expect(page.getByRole('button', { name: 'Board', pressed: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    const todo = page.getByRole('region', { name: 'To-Do' });
    const doing = page.getByRole('region', { name: 'Doing' });
    const blocked = page.getByRole('region', { name: 'Blocked' });
    const done = page.getByRole('region', { name: 'Done' });
    await expect(todo).toBeVisible();
    await expect(doing).toBeVisible();
    await expect(blocked).toBeVisible();
    await expect(done).toBeVisible();
    await expect(todo.getByText('Top 5')).toBeVisible();
    await expect(todo.getByRole('link', { name: 'Board Todo 6' })).toHaveCount(0);
    await todo.getByRole('button', { name: 'Show 1 more' }).click();
    await expect(todo.getByRole('link', { name: 'Board Todo 6' })).toBeVisible();
    await expect(todo.getByRole('link', { name: 'Board Snoozed' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Show Snoozed', pressed: false }).click();
    const scroller = page.locator('[data-kanban-scroll]');
    const canScroll = await scroller.evaluate((node) => node.scrollWidth > node.clientWidth + 8);
    expect(canScroll).toBe(true);
    await scroller.evaluate((node) => {
      node.scrollLeft = node.scrollWidth;
    });
    const snoozed = page.getByRole('region', { name: 'Snoozed' });
    const snoozedCard = snoozed.getByRole('link', { name: 'Board Snoozed' });
    await expect(snoozedCard).toBeVisible();
    await expect(snoozed.getByRole('button', { name: 'Wake now' })).toBeVisible();
    await scroller.evaluate((node) => {
      node.scrollLeft = 80;
    });

    await page.getByRole('searchbox', { name: 'Search cards' }).fill('Board Todo 1');
    await expect(todo.getByRole('link', { name: 'Board Todo 1' })).toBeVisible();
    expect(await scroller.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);

    await todo.getByRole('link', { name: 'Board Todo 1' }).click();
    const drawer = page.getByRole('dialog', { name: 'Card details' });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole('heading', { level: 1, name: 'Board Todo 1' })).toBeVisible();
    await expect(page.getByRole('searchbox', { name: 'Search cards' })).toHaveValue('Board Todo 1');
    const scrollWithDrawer = await scroller.evaluate((node) => node.scrollLeft);
    expect(scrollWithDrawer).toBeGreaterThan(0);

    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(page.getByRole('searchbox', { name: 'Search cards' })).toHaveValue('Board Todo 1');
    await expect
      .poll(async () => scroller.evaluate((node) => node.scrollLeft))
      .toBe(scrollWithDrawer);

    const cardHref = await todo.getByRole('link', { name: 'Board Todo 1' }).getAttribute('href');
    expect(cardHref).toBeTruthy();
    await page.goto(cardHref ?? '/');
    await expect(page.getByRole('region', { name: 'To-Do' })).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: 'Board Todo 1' })).toBeVisible();

    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Sam Rivera (@sam)' })).toBeAttached();
    const doingColumn = page.getByRole('region', { name: 'Doing' });
    await doingColumn.getByRole('button', { name: '+ Add a card' }).click();
    await doingColumn.getByLabel('Add a card to Doing').fill('Board Inline Doing');
    await doingColumn.getByLabel('Add a card to Doing').press('Enter');
    await expect(doingColumn.getByRole('link', { name: 'Board Inline Doing' })).toBeVisible();

    const listed = await fetch(`${BASE_URL}/api/cards?includeDeferred=true`, {
      headers: { authorization: `Bearer ${await getDevToken('alex')}` },
    });
    expect(listed.ok).toBe(true);
    const body = (await listed.json()) as {
      cards: Array<{
        title: string;
        status: string;
        assignedUserIds: string[];
        awareUserIds: string[];
      }>;
    };
    const created = body.cards.find((card) => card.title === 'Board Inline Doing');
    expect(created?.status).toBe('doing');
    expect(created?.assignedUserIds).toContain('user-alex');
    expect(created?.awareUserIds).toContain('user-sam');

    await page.getByRole('button', { name: 'List', pressed: false }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
    await expect(page.locator('[data-kanban-scroll]')).toHaveCount(0);
    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    await page.keyboard.press('b');
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Board', pressed: true })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);

    expect(consoleErrors).toEqual([]);
  });

  test('keeps phones on the list without a board toggle', async ({ page }) => {
    test.setTimeout(60_000);
    const consoleErrors = trackConsoleErrors(page);
    await page.addInitScript(() => {
      localStorage.removeItem('agent-kanban:desktop-view');
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();

    await expect(page.getByRole('button', { name: 'Board' })).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
    await expect(page.locator('[data-kanban-scroll]')).toHaveCount(0);
    const overflow = await page.evaluate(() => {
      const win = globalThis as unknown as {
        innerWidth: number;
        document: { documentElement: { scrollWidth: number } };
      };
      return win.document.documentElement.scrollWidth > win.innerWidth;
    });
    expect(overflow).toBe(false);

    await page.getByRole('link', { name: 'Active' }).click();
    await expect(page.getByRole('heading', { level: 2, name: /Doing/ })).toBeVisible();
    expect(consoleErrors).toEqual([]);
  });
});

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

async function createCardViaApi(token: string, body: Record<string, unknown>): Promise<void> {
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
}

async function prepareDesktopBoard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.removeItem('agent-kanban:desktop-view');
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
}

test.describe('desktop url filters', () => {
  test.beforeAll(async () => {
    await clearFirestore();
    await seedUsersViaFirestoreRest();
    const token = await getDevToken('alex');
    for (const [index, score] of [90, 80, 70, 60, 50, 40].entries()) {
      await createCardViaApi(token, {
        title: `Plain Todo ${index + 1}`,
        status: 'todo',
        priorityScore: score,
        tags: ['errands'],
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      });
    }
    await createCardViaApi(token, {
      title: 'Errands Only',
      status: 'todo',
      priorityScore: 1,
      tags: ['errands'],
      assignedUserIds: ['user-alex'],
      awareUserIds: ['user-sam'],
    });
    await createCardViaApi(token, {
      title: 'Home Only',
      status: 'todo',
      priorityScore: 2,
      tags: ['home'],
      assignedUserIds: ['user-sam'],
      awareUserIds: ['user-alex'],
    });
    await createCardViaApi(token, {
      title: 'Both Tags',
      status: 'doing',
      tags: ['errands', 'home'],
      assignedUserIds: ['user-sam'],
      awareUserIds: ['user-alex'],
    });
  });

  test('filters from the url, expands to-do, and keeps unrelated state', async ({ page }) => {
    test.setTimeout(90_000);
    await prepareDesktopBoard(page);
    const todo = page.getByRole('region', { name: 'To-Do' });
    await expect(page.getByRole('combobox', { name: 'Filter by person' })).toHaveCount(0);
    await expect(todo.getByRole('link', { name: 'Errands Only' })).toHaveCount(0);

    await page.keyboard.press('f');
    const dialog = page.getByRole('dialog', { name: 'Filter board' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /#errands/ }).click();
    await expect(todo.getByRole('link', { name: 'Errands Only' })).toBeVisible();
    await expect(todo.getByRole('button', { name: /Show \d+ more/ })).toHaveCount(0);
    await dialog.getByRole('button', { name: /#home/ }).click();
    await expect(page).toHaveURL(/tag=errands%2Chome|tag=errands,home/);
    await expect(todo.getByRole('button', { name: /Show \d+ more/ })).toHaveCount(0);
    await expect(todo.getByRole('link', { name: 'Errands Only' })).toHaveCount(0);
    await expect(todo.getByRole('link', { name: 'Home Only' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Both Tags' })).toBeVisible();

    await page.keyboard.press('Escape');
    const doing = page.getByRole('region', { name: 'Doing' });
    await doing.getByRole('button', { name: '+ Add a card' }).click();
    await doing.getByLabel('Add a card to Doing').fill('Inherited Filter Card');
    await doing.getByLabel('Add a card to Doing').press('Enter');
    await expect(doing.getByRole('link', { name: 'Inherited Filter Card' })).toBeVisible();
    const listed = await fetch(`${BASE_URL}/api/cards?includeDeferred=true`, {
      headers: { authorization: `Bearer ${await getDevToken('alex')}` },
    });
    expect(listed.ok).toBe(true);
    const body = (await listed.json()) as {
      cards: Array<{
        title: string;
        tags: string[];
        assignedUserIds: string[];
        awareUserIds: string[];
      }>;
    };
    const created = body.cards.find((card) => card.title === 'Inherited Filter Card');
    expect(created?.tags).toEqual(['errands', 'home']);
    expect(created?.assignedUserIds).toEqual(['user-alex']);
    expect(created?.awareUserIds).toContain('user-sam');

    await page.getByRole('searchbox', { name: 'Search cards' }).fill('Both');
    await page.getByRole('button', { name: 'Show Snoozed', pressed: false }).click();
    const filteredUrl = page.url();

    await page.getByRole('link', { name: 'Both Tags' }).click();
    const drawer = page.getByRole('dialog', { name: 'Card details' });
    await expect(drawer).toBeVisible();
    await expect(page).toHaveURL(/tag=/);
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(page).toHaveURL(/tag=/);

    await page.getByRole('button', { name: 'Schedule' }).click();
    await expect(page.getByRole('dialog', { name: 'Schedule' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await page.keyboard.press('Escape');
    expect(page.url()).toBe(filteredUrl);

    await page.getByRole('heading', { level: 1, name: 'Board' }).click();
    await page.keyboard.press('x');
    await expect(page.getByText('Filters cleared')).toBeVisible();
    await expect(page).not.toHaveURL(/tag=/);
    await expect(page.getByRole('searchbox', { name: 'Search cards' })).toHaveValue('Both');
    await expect(page.getByRole('button', { name: 'Show Snoozed', pressed: true })).toBeVisible();
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page).toHaveURL(/tag=/);
    await expect(page.getByRole('link', { name: 'Both Tags' })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto('/?tag=errands');
    await expect(page.getByRole('combobox', { name: 'Filter by person' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Plain Todo 1' })).toBeVisible();

    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.getByRole('link', { name: 'Errands Only' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Home Only' })).toHaveCount(0);
  });
});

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
      deferUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      assignedUserIds: ['user-alex'],
      awareUserIds: ['user-sam'],
    });
  });

  test('shows columns, keeps the board under the drawer, and toggles list', async ({ page }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    await prepareDesktopBoard(page);

    const view = page.getByRole('combobox', { name: 'View' });
    await expect(view).toHaveValue('board');
    await expect(view.locator('option')).toHaveText([
      'Board',
      'Mobile',
      'List - coming soon',
      'Calendar - coming soon',
    ]);
    await expect(view.locator('option').nth(2)).toBeDisabled();
    await expect(view.locator('option').nth(3)).toBeDisabled();
    await expect(page.getByRole('navigation', { name: 'Primary' })).toHaveCount(0);
    const todo = page.getByRole('region', { name: 'To-Do' });
    const doing = page.getByRole('region', { name: 'Doing' });
    const blocked = page.getByRole('region', { name: 'Blocked' });
    const done = page.getByRole('region', { name: 'Done' });
    await expect(todo).toBeVisible();
    await expect(doing).toBeVisible();
    await expect(blocked).toBeVisible();
    await expect(done).toBeVisible();
    const firstTodoBox = await todo.locator('[data-card-row]').first().boundingBox();
    const firstDoingBox = await doing.locator('[data-card-row]').first().boundingBox();
    expect(firstTodoBox).not.toBeNull();
    expect(firstDoingBox).not.toBeNull();
    if (firstTodoBox && firstDoingBox) {
      expect(Math.abs(firstTodoBox.y - firstDoingBox.y)).toBeLessThan(2);
    }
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
    await expect(page.getByRole('combobox', { name: 'Filter by person' })).toHaveCount(0);
    await page.keyboard.press('f');
    const filterDialog = page.getByRole('dialog', { name: 'Filter board' });
    await expect(filterDialog.getByRole('button', { name: /Sam Rivera/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(filterDialog).toHaveCount(0);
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

    await page.getByRole('combobox', { name: 'View' }).selectOption('list');
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Primary' })).toBeVisible();
    await expect(page.locator('[data-kanban-scroll]')).toHaveCount(0);
    await page.getByRole('heading', { level: 1, name: 'To-Do' }).click();
    await page.keyboard.press('b');
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'View' })).toHaveValue('board');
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

    await expect(page.getByRole('combobox', { name: 'View' })).toHaveCount(0);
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
    const settings = page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Settings' });
    await expect(settings).toBeVisible();
    await expect(settings).not.toContainText('Settings');
    expect(consoleErrors).toEqual([]);
  });

  test('keeps the desktop top bar fixed and opens Schedule in a dialog', async ({ page }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    await prepareDesktopBoard(page);

    const header = page.getByRole('banner');
    const search = page.getByRole('searchbox', { name: 'Search cards' });
    await expect(search).toBeVisible();
    const searchBox = await search.boundingBox();
    const headerBox = await header.boundingBox();
    expect(searchBox).not.toBeNull();
    expect(headerBox).not.toBeNull();
    if (searchBox && headerBox) {
      expect(searchBox.y).toBeGreaterThanOrEqual(headerBox.y);
      expect(searchBox.y + searchBox.height).toBeLessThanOrEqual(
        headerBox.y + headerBox.height + 1,
      );
    }
    await expect(header.getByRole('button', { name: 'Sign out' })).toHaveCount(0);
    await expect(header.getByRole('button', { name: 'Keyboard shortcuts' })).toHaveCount(0);
    await expect(header.getByRole('button', { name: 'Settings' })).toBeVisible();

    const columnScroll = page.locator('[data-kanban-column="todo"] [data-kanban-column-scroll]');
    const scrollMetrics = await columnScroll.evaluate((node) => {
      const win = globalThis as unknown as {
        getComputedStyle: (target: unknown) => { overflowY: string };
      };
      const style = win.getComputedStyle(node);
      return {
        overflowY: style.overflowY,
        canScroll: node.scrollHeight > node.clientHeight + 4,
      };
    });
    expect(scrollMetrics.overflowY).toBe('auto');
    if (scrollMetrics.canScroll) {
      await columnScroll.evaluate((node) => {
        node.scrollTop = 80;
      });
      expect(await columnScroll.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    }
    expect(
      await page.evaluate(() => {
        const win = globalThis as unknown as {
          document: { documentElement: { scrollTop: number } };
        };
        return win.document.documentElement.scrollTop;
      }),
    ).toBe(0);

    const card = page.locator('[data-kanban-column="todo"] [data-card-row]').first();
    await card.hover();
    const layers = await card.evaluate((node) => {
      const win = globalThis as unknown as {
        getComputedStyle: (target: unknown) => { zIndex: string };
      };
      const headerEl = node.closest('[data-kanban-column-scroll]')?.firstElementChild ?? null;
      return {
        cardZ: Number(win.getComputedStyle(node).zIndex),
        headerZ: headerEl ? Number(win.getComputedStyle(headerEl).zIndex) : 0,
      };
    });
    expect(layers.cardZ).toBeGreaterThan(layers.headerZ);

    await page
      .getByRole('navigation', { name: 'Board' })
      .getByRole('button', { name: 'Schedule' })
      .click();
    const schedule = page.getByRole('dialog', { name: 'Schedule' });
    await expect(schedule).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    const selectButton = schedule.getByRole('button', { name: 'Select' });
    const closeButton = schedule.getByRole('button', { name: 'Close' });
    await expect(selectButton).toBeVisible();
    await expect(closeButton).toBeVisible();
    const selectBox = await selectButton.boundingBox();
    const closeBox = await closeButton.boundingBox();
    expect(selectBox).not.toBeNull();
    expect(closeBox).not.toBeNull();
    if (selectBox && closeBox) {
      expect(Math.abs(closeBox.y - selectBox.y)).toBeLessThan(4);
      expect(closeBox.x).toBeGreaterThanOrEqual(selectBox.x + selectBox.width + 6);
    }
    await closeButton.click();
    await expect(schedule).toHaveCount(0);
    await expect(page.locator('[data-kanban-scroll]')).toBeVisible();

    await page.getByRole('heading', { level: 1, name: 'Board' }).click();
    await page.keyboard.press('g');
    await page.keyboard.press('r');
    await expect(schedule).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(schedule).toHaveCount(0);
    expect(page.url()).not.toContain('about:blank');

    await page.getByRole('button', { name: 'Shortcuts help' }).click();
    const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    expect(page.url()).not.toContain('about:blank');
    await expect(page).toHaveURL(/\/$/);

    expect(consoleErrors).toEqual([]);
  });

  test('highlights one schedule occurrence and keeps later rows quiet', async ({ page }) => {
    test.setTimeout(90_000);
    const token = await getDevToken('alex');
    const title = 'Schedule Weekly Reading';
    await createCardViaApi(token, {
      title,
      status: 'todo',
      deferUntil: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
      recurrence: { type: 'cron', expression: '0 5 * * 6', timezone: 'UTC' },
      assignedUserIds: ['user-alex'],
      awareUserIds: ['user-sam'],
    });

    await prepareDesktopBoard(page);
    await page
      .getByRole('navigation', { name: 'Board' })
      .getByRole('button', { name: 'Schedule' })
      .click();
    const schedule = page.getByRole('dialog', { name: 'Schedule' });
    await expect(schedule).toBeVisible();

    const primary = schedule.locator('[data-schedule-primary]').filter({ hasText: title });
    await expect(primary).toHaveCount(1);
    await expect(primary.getByRole('button', { name: 'Wake now' })).toBeVisible();
    await expect(schedule.getByRole('link', { name: title })).toHaveCount(1);

    const occurrences = schedule
      .locator('[data-schedule-occurrence]')
      .filter({ hasText: 'Every Saturday at 5:00 AM' });
    expect(await occurrences.count()).toBeGreaterThan(1);
    await expect(occurrences.first()).not.toContainText(title);
    await expect(occurrences.getByRole('button', { name: 'Wake now' })).toHaveCount(0);
    await expect(occurrences.getByRole('checkbox')).toHaveCount(0);

    await occurrences.nth(1).hover();
    await expect(schedule.locator('[data-row-highlight="true"]')).toHaveCount(1);
    await expect(occurrences.nth(1)).toHaveAttribute('data-row-highlight', 'true');
    await expect(occurrences.nth(0)).toHaveAttribute('data-row-highlight', 'false');
    await expect(primary).toHaveAttribute('data-row-highlight', 'false');

    await primary.hover();
    await primary.getByRole('checkbox', { name: `Select ${title}` }).click();
    await expect(schedule.getByText('1 selected')).toBeVisible();
    await expect(schedule.getByRole('checkbox', { name: `Select ${title}` })).toHaveCount(1);
  });

  test('opens Settings in a dismissible modal dialog on desktop and returns home via header link', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const consoleErrors = trackConsoleErrors(page);
    await prepareDesktopBoard(page);

    const search = page.getByRole('searchbox', { name: 'Search cards' });
    await search.fill('Board Todo 1');

    // 1. Header gear opens Settings dialog over the board without leaving '/'
    await page
      .getByRole('navigation', { name: 'Board' })
      .getByRole('button', { name: 'Settings' })
      .click();
    const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
    await expect(settingsDialog).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await expect(search).toHaveValue('Board Todo 1');

    // 2. Sticky header keeps Close button visible while scrolling dialog body
    const closeButton = settingsDialog.getByRole('button', { name: 'Close' });
    await expect(closeButton).toBeVisible();
    await settingsDialog.locator('.overflow-y-auto').evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    const closeBox = await closeButton.boundingBox();
    const dialogBox = await settingsDialog.boundingBox();
    expect(closeBox).not.toBeNull();
    expect(dialogBox).not.toBeNull();
    if (closeBox && dialogBox) {
      expect(closeBox.y).toBeGreaterThanOrEqual(dialogBox.y);
      expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(dialogBox.y + 80);
    }
    await closeButton.click();
    await expect(settingsDialog).toHaveCount(0);
    await expect(search).toHaveValue('Board Todo 1');

    // 3. 'g then s' opens Settings dialog and Escape closes it without about:blank
    await page.getByRole('heading', { level: 1, name: 'Board' }).click();
    await page.keyboard.press('g');
    await page.keyboard.press('s');
    await expect(settingsDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settingsDialog).toHaveCount(0);
    expect(page.url()).not.toContain('about:blank');

    // 4. Direct /settings URL in desktop Board mode opens Settings dialog and replaces URL on close
    await page.goto('/settings');
    await expect(settingsDialog).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    await settingsDialog.getByRole('button', { name: 'Close' }).click();
    await expect(settingsDialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/$/);

    // 5a. Layered Escape: focused input blurs first, second Escape closes Settings
    await page
      .getByRole('navigation', { name: 'Board' })
      .getByRole('button', { name: 'Settings' })
      .click();
    await expect(settingsDialog).toBeVisible();
    const platformInput = settingsDialog.getByLabel('Platform name');
    await platformInput.fill('Draft Bot');
    await expect(platformInput).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(settingsDialog).toBeVisible();
    await expect(platformInput).not.toBeFocused();
    await page.keyboard.press('Escape');
    await expect(settingsDialog).toHaveCount(0);

    // 5b. Layered Escape: webhook form closes first, second Escape closes Settings
    await page
      .getByRole('navigation', { name: 'Board' })
      .getByRole('button', { name: 'Settings' })
      .click();
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByRole('button', { name: 'Add webhook' }).click();
    await expect(
      settingsDialog.getByRole('heading', { name: 'New webhook subscription' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settingsDialog).toBeVisible();
    await expect(
      settingsDialog.getByRole('heading', { name: 'New webhook subscription' }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(settingsDialog).toHaveCount(0);

    // 5c. Layered Escape & backdrop protection: copy-once API key modal blocks backdrop dismiss
    await page
      .getByRole('navigation', { name: 'Board' })
      .getByRole('button', { name: 'Settings' })
      .click();
    await expect(settingsDialog).toBeVisible();
    await settingsDialog.getByLabel('Platform name').fill('Modal Escape Bot');
    await settingsDialog.getByRole('button', { name: 'Create API key' }).click();
    const revealDialog = page.getByRole('dialog', { name: /API key for Modal Escape Bot/i });
    await expect(revealDialog).toBeVisible();
    await page.mouse.click(10, 10);
    await expect(revealDialog).toBeVisible();
    await expect(settingsDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(revealDialog).toHaveCount(0);
    await expect(settingsDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settingsDialog).toHaveCount(0);
    expect(page.url()).not.toContain('about:blank');

    // 6. Backdrop light-dismiss closes Settings dialog
    await page
      .getByRole('navigation', { name: 'Board' })
      .getByRole('button', { name: 'Settings' })
      .click();
    await expect(settingsDialog).toBeVisible();
    await page.mouse.click(10, 10);
    await expect(settingsDialog).toHaveCount(0);

    // 7. Header brand link navigates back to '/' from another route
    await page.getByRole('heading', { level: 1, name: 'Board' }).click();
    await page.keyboard.press('g');
    await page.keyboard.press('a');
    await expect(page).toHaveURL(/\/active$/);
    await page
      .getByRole('banner')
      .getByRole('link', { name: /agent-kanban/i })
      .click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();

    expect(consoleErrors).toEqual([]);
  });
});

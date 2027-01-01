import { expect, test, type Page } from '@playwright/test';

async function hasHorizontalOverflow(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const win = globalThis as unknown as {
      innerWidth: number;
      document: { documentElement: { scrollWidth: number } };
    };
    return win.document.documentElement.scrollWidth > win.innerWidth;
  });
}

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';

async function clearAndSeedUsers(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: HTTP ${res.status}`);
  }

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

test.describe('M1.6 PWA Quick-Add (FAB + household sharing) & Card Detail Lifecycle', () => {
  test.beforeAll(async () => {
    await clearAndSeedUsers();
  });

  test('supports shared/private Quick-Add, checklists, links, comments, status changes, recurrence reset, and activity log across reloads', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');

    // 1. Alex creates a card via FAB with default "Share with household" ON
    await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();

    await page.getByRole('button', { name: 'New card' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'New card' })).toBeVisible();

    const shareCheckbox = page.getByLabel('Share with household');
    await expect(shareCheckbox).toBeChecked();

    await page.getByLabel('Title').fill('Plan weekend hike');
    const tagInput = page.getByRole('combobox', { name: 'Tags' });
    await tagInput.fill('outdoors');
    await tagInput.press('Enter');
    await expect(page.getByRole('button', { name: 'Remove tag outdoors' })).toBeVisible();
    await page.getByRole('button', { name: 'Create card' }).click();

    await expect(page.getByText('Plan weekend hike')).toBeVisible();

    // 2. Alex creates a private card with "Share with household" OFF
    await page.getByRole('button', { name: 'New card' }).click();
    await page.getByLabel('Share with household').uncheck();
    await page.getByLabel('Title').fill('Alex secret surprise gift');
    await page.getByRole('button', { name: 'Create card' }).click();
    await expect(page.getByText('Alex secret surprise gift')).toBeVisible();

    // 3. Switch to Sam: sees shared card, does NOT see private card
    await page.getByRole('link', { name: 'Settings' }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm sign out' }).click();
    await page.getByRole('button', { name: /Sign in as Sam \(@sam\)/i }).click();
    await page.getByRole('link', { name: 'To-Do' }).click();
    await expect(page.getByText('Plan weekend hike')).toBeVisible();
    await expect(page.getByText('Alex secret surprise gift')).toHaveCount(0);

    // Search also does not leak private card
    await page.getByRole('searchbox', { name: 'Search cards' }).fill('surprise');
    await expect(page.getByText('No To-Do cards match your current filters.')).toBeVisible();
    await page.getByRole('button', { name: 'Clear search' }).click();

    // 4. Open shared card detail as Sam and edit description
    await page.getByRole('link', { name: /Plan weekend hike/i }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Plan weekend hike' })).toBeVisible();

    // Mobile overflow check on Card Detail
    expect(await hasHorizontalOverflow(page)).toBe(false);

    const main = page.locator('main');
    await main.getByLabel('Description').fill('Check trailhead parking and weather.');
    await main.getByRole('button', { name: 'Save changes' }).click();
    await expect(main.getByText('Changes saved.')).toBeVisible();

    // Add checklist + item + toggle checked
    await main.getByLabel('New checklist title').fill('Gear');
    await main.getByRole('button', { name: 'Add checklist' }).click();
    await expect(main.getByRole('heading', { name: /Gear/ })).toBeVisible();

    await main.getByLabel('Add item to Gear').fill('Pack water bottles');
    await main.getByRole('button', { name: 'Add', exact: true }).click();
    const yesButton = main.getByRole('button', { name: 'Yes for Pack water bottles' });
    await expect(yesButton).toBeVisible();
    await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === 'PATCH' &&
          res.url().includes('/checklists/') &&
          res.url().includes('/items/') &&
          res.status() === 200,
      ),
      yesButton.click(),
    ]);
    await expect(yesButton).toHaveAttribute('aria-pressed', 'true');

    // Add link
    await main.getByLabel('Link URL').fill('https://example.test/trail-map');
    await main.getByLabel('Link label').fill('Trail map');
    await main.getByRole('button', { name: 'Add link' }).click();
    await expect(main.getByRole('link', { name: 'Trail map' })).toBeVisible();

    // Post @mention comment using the @mention autocomplete picker
    const commentBox = main.getByLabel('Add a comment');
    await commentBox.fill('Hey @sa');
    const mentionList = main.getByRole('listbox', { name: 'Mention a household member' });
    await expect(mentionList).toBeVisible();
    await mentionList.getByRole('option', { name: /Sam Rivera/i }).click();
    await expect(commentBox).toHaveValue('Hey @sam ');
    await commentBox.fill('Hey @sam bring sunscreen');
    await main.getByRole('button', { name: 'Post comment' }).click();
    await expect(main.getByText('Hey @sam bring sunscreen', { exact: true })).toBeVisible();

    // Change status to Doing and wait for the API write to complete before reloading
    await Promise.all([
      page.waitForResponse((res) => res.url().includes('/status') && res.status() === 200),
      main.getByRole('button', { name: 'Doing' }).click(),
    ]);
    await expect(main.getByRole('button', { name: 'Doing' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Reload page and confirm persistence
    await page.reload();
    await expect(main.getByLabel('Description')).toHaveValue(
      'Check trailhead parking and weather.',
    );
    await expect(main.getByRole('button', { name: 'Yes for Pack water bottles' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(main.getByRole('link', { name: 'Trail map' })).toBeVisible();
    await expect(main.getByText('Hey @sam bring sunscreen', { exact: true })).toBeVisible();
    await expect(main.getByRole('button', { name: 'Doing' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    // Configure weekly recurrence first to confirm human-friendly weekday pills, then interval
    await main.getByLabel('Recurrence').selectOption('weekly');
    await expect(main.getByRole('group', { name: 'Repeat on weekdays' })).toBeVisible();
    await main.getByRole('button', { name: 'Saturday' }).click();

    await main.getByLabel('Recurrence').selectOption('interval_after_completion');
    await main.getByLabel('Every').fill('7');
    await main.getByLabel('Unit').selectOption('days');
    await main.getByRole('button', { name: 'Save changes' }).click();
    await expect(main.getByText('Changes saved.')).toBeVisible();

    // Complete & Reset recurring card
    const completeBtn = main.getByRole('button', { name: 'Complete & Reset' });
    await expect(completeBtn).toBeVisible();
    await completeBtn.click();
    await expect(main.getByText('Completed and reset for the next occurrence.')).toBeVisible();
    const firstResetDue = await main.getByLabel('Due date', { exact: true }).inputValue();
    expect(firstResetDue).not.toBe('');

    // Completing again early must strictly advance the due date forward
    await completeBtn.click();
    await expect(main.getByText('Completed and reset for the next occurrence.')).toBeVisible();
    await expect
      .poll(() => main.getByLabel('Due date', { exact: true }).inputValue())
      .not.toBe(firstResetDue);
    const secondResetDue = await main.getByLabel('Due date', { exact: true }).inputValue();
    expect(Date.parse(secondResetDue)).toBeGreaterThan(Date.parse(firstResetDue));

    // Reload and verify reset state + preserved comment/link + Activity Log
    await page.reload();
    await expect(main.getByRole('button', { name: 'To-Do' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(main.getByRole('button', { name: 'Yes for Pack water bottles' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    await expect(main.getByLabel('Due date', { exact: true })).not.toHaveValue('');
    await expect(main.getByRole('link', { name: 'Trail map' })).toBeVisible();
    await expect(main.getByText('Hey @sam bring sunscreen', { exact: true })).toBeVisible();

    await main.getByText(/Activity Log \(/).click();
    const activityLog = main.locator('details').filter({ hasText: 'Activity Log' });
    await expect(activityLog).toContainText('card.completed');
    await expect(activityLog).toContainText('card.commented');
    await expect(activityLog).toContainText('changed status from To-Do to Doing');
    await expect(activityLog).toContainText('added link "Trail map"');

    const refreshActivityBtn = main.getByRole('button', { name: 'Refresh activity log' });
    await expect(refreshActivityBtn).toBeVisible();
    await refreshActivityBtn.click();
    await expect(activityLog).toContainText('card.completed');

    // A 7-day recurrence auto-defers after completion, so the card leaves the default To-Do list.
    const cardId = new URL(page.url()).pathname.split('/').filter(Boolean).pop();
    expect(cardId).toBeTruthy();
    await page.getByRole('link', { name: 'To-Do' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Plan weekend hike/i })).toHaveCount(0);

    // Waking the card returns it to To-Do with the comment count badge.
    const tokenResponse = await page.request.post('/api/dev/token', {
      data: { handle: 'alex' },
    });
    expect(tokenResponse.ok()).toBe(true);
    const { token } = (await tokenResponse.json()) as { token: string };
    const wakeResponse = await page.request.patch(`/api/cards/${cardId}`, {
      headers: { authorization: `Bearer ${token}` },
      data: { deferUntil: null },
    });
    expect(wakeResponse.ok()).toBe(true);
    await page.reload();
    const hikeCard = page.getByRole('link', { name: /Plan weekend hike/i });
    await expect(hikeCard.getByLabel('1 comment')).toBeVisible();
  });
});

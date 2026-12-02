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

async function seedHousehold(): Promise<void> {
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

test.describe('M4.3 PWA Installability, Manifest, Icons, Offline Banner & Polish', () => {
  test.beforeAll(async () => {
    await seedHousehold();
  });

  test('serves web manifest and all icons with HTTP 200, toggles offline banner, has >=44px targets and zero console/page errors', async ({
    page,
    context,
    request,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    // Verify web manifest & every referenced icon returns HTTP 200
    const manifestRes = await request.get('/manifest.webmanifest');
    expect(manifestRes.status()).toBe(200);
    const manifest = (await manifestRes.json()) as {
      id: string;
      scope: string;
      name: string;
      display: string;
      icons: Array<{ src: string; sizes?: string; purpose?: string }>;
    };
    expect(manifest.id).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.name).toBe('Agent Kanban');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    for (const icon of manifest.icons) {
      const iconRes = await request.get(icon.src);
      expect(iconRes.status()).toBe(200);
    }
    const appleIconRes = await request.get('/apple-touch-icon.png');
    expect(appleIconRes.status()).toBe(200);

    const swRes = await request.get('/sw.js');
    expect(swRes.status()).toBe(200);
    const swBody = await swRes.text();
    expect(swBody).toContain('push');
    expect(swBody).toContain('notificationclick');

    // Load PWA at mobile viewport 390x844 and sign in
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();
    expect(await hasHorizontalOverflow(page)).toBe(false);

    // Verify >= 44px tap targets on bottom nav links and FAB
    const navLinks = page.getByRole('navigation', { name: 'Primary' }).getByRole('link');
    const linkCount = await navLinks.count();
    expect(linkCount).toBe(5);
    for (let i = 0; i < linkCount; i += 1) {
      const box = await navLinks.nth(i).boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }

    const fab = page.getByRole('button', { name: 'New card' });
    const fabBox = await fab.boundingBox();
    expect(fabBox?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(fabBox?.height ?? 0).toBeGreaterThanOrEqual(44);

    // FAB SVG icon is centered inside the circular button
    const fabIconBox = await fab.locator('svg').boundingBox();
    expect(fabBox).not.toBeNull();
    expect(fabIconBox).not.toBeNull();
    if (fabBox && fabIconBox) {
      const fabCenterX = fabBox.x + fabBox.width / 2;
      const fabCenterY = fabBox.y + fabBox.height / 2;
      const iconCenterX = fabIconBox.x + fabIconBox.width / 2;
      const iconCenterY = fabIconBox.y + fabIconBox.height / 2;
      expect(Math.abs(fabCenterX - iconCenterX)).toBeLessThanOrEqual(1.5);
      expect(Math.abs(fabCenterY - iconCenterY)).toBeLessThanOrEqual(1.5);
    }

    // Styled select suppresses native arrow and reserves right padding for the chevron
    const personSelectStyles = await page
      .getByRole('combobox', { name: 'Filter by person' })
      .evaluate((el) => {
        const win = globalThis as unknown as {
          getComputedStyle: (node: unknown) => { appearance: string; paddingRight: string };
        };
        const style = win.getComputedStyle(el);
        return {
          appearance: style.appearance,
          paddingRight: parseFloat(style.paddingRight),
        };
      });
    expect(personSelectStyles.appearance).toBe('none');
    expect(personSelectStyles.paddingRight).toBeGreaterThanOrEqual(32);

    // Navigating to /callback (e.g. post-OAuth redirect) normalizes to '/' and keeps FAB visible
    await page.goto('/callback?code=test');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('button', { name: 'New card' })).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name: 'To-Do' }),
    ).toHaveAttribute('aria-current', 'page');

    // Simulated iOS safe-area insets keep header content below status bar and FAB clear of bottom nav
    await page.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { style: { setProperty: (k: string, v: string) => void } } };
        }
      ).document;
      doc.documentElement.style.setProperty('--safe-area-top', '59px');
      doc.documentElement.style.setProperty('--safe-area-bottom', '34px');
    });

    const headerBrand = page.locator('header p').first();
    const headerBackdropFilter = await page.locator('header').evaluate((el) => {
      const win = globalThis as unknown as {
        getComputedStyle: (node: unknown) => { backdropFilter: string };
      };
      return win.getComputedStyle(el).backdropFilter;
    });
    expect(headerBackdropFilter).toBe('none');
    const headerBrandBox = await headerBrand.boundingBox();
    expect(headerBrandBox?.y ?? 0).toBeGreaterThanOrEqual(59);

    const safeFabBox = await fab.boundingBox();
    const safeNavBox = await page.getByRole('navigation', { name: 'Primary' }).boundingBox();
    expect(safeFabBox).not.toBeNull();
    expect(safeNavBox).not.toBeNull();
    if (safeFabBox && safeNavBox) {
      expect(safeNavBox.y - (safeFabBox.y + safeFabBox.height)).toBeGreaterThanOrEqual(16);
    }

    await page.evaluate(() => {
      const doc = (
        globalThis as unknown as {
          document: { documentElement: { style: { removeProperty: (k: string) => void } } };
        }
      ).document;
      doc.documentElement.style.removeProperty('--safe-area-top');
      doc.documentElement.style.removeProperty('--safe-area-bottom');
    });

    // FilterBar scrolls with page on mobile (static) and is sticky below header on desktop
    const getFilterBarStyles = async () =>
      page.getByRole('searchbox', { name: 'Search cards' }).evaluate((el) => {
        const win = globalThis as unknown as {
          getComputedStyle: (node: unknown) => { position: string; top: string };
        };
        let curr: { parentElement: unknown; className?: string } | null = el as unknown as {
          parentElement: unknown;
          className?: string;
        };
        while (curr && typeof curr.className === 'string' && !curr.className.includes('border-b')) {
          curr = curr.parentElement as typeof curr;
        }
        const style = win.getComputedStyle(curr);
        return { position: style.position, top: style.top };
      });

    const mobileFilterStyles = await getFilterBarStyles();
    expect(mobileFilterStyles.position).toBe('static');

    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(page.getByRole('heading', { level: 1, name: 'Board' })).toBeVisible();
    const desktopSearch = await page.getByRole('searchbox', { name: 'Search cards' }).boundingBox();
    const desktopHeader = await page.getByRole('banner').boundingBox();
    expect(desktopSearch).not.toBeNull();
    expect(desktopHeader).not.toBeNull();
    if (desktopSearch && desktopHeader) {
      expect(desktopSearch.y).toBeGreaterThanOrEqual(desktopHeader.y);
      expect(desktopSearch.y + desktopSearch.height).toBeLessThanOrEqual(
        desktopHeader.y + desktopHeader.height + 1,
      );
    }
    await page.setViewportSize({ width: 390, height: 844 });

    // Offline banner appears when offline and hides when back online
    await expect(page.getByTestId('offline-banner')).toHaveCount(0);
    await context.setOffline(true);
    await expect(page.getByTestId('offline-banner')).toBeVisible();

    await context.setOffline(false);
    await expect(page.getByTestId('offline-banner')).toHaveCount(0);

    // Chromium logs this when the offline step aborts an in-flight request.
    const unexpectedConsoleErrors = consoleErrors.filter(
      (message) => !message.includes('net::ERR_INTERNET_DISCONNECTED'),
    );
    expect(unexpectedConsoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test('renders Add to Home Screen instructions in Settings when Notification API is unavailable', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      const globalObj = globalThis as unknown as {
        Notification?: unknown;
      };
      try {
        delete globalObj.Notification;
      } catch {
        Object.defineProperty(globalObj, 'Notification', {
          value: undefined,
          configurable: true,
        });
      }
    });
    await page.route('**/api/push/config', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configured: true,
          publicKey: 'test-vapid-public-key',
          subscriptionCount: 0,
          unreadCount: 0,
        }),
      });
    });

    await page.goto('/');
    await page.getByRole('button', { name: /Sign in as Alex \(@alex\)/i }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'To-Do' })).toBeVisible();

    await page.getByRole('link', { name: 'Settings' }).click();
    const notificationsSection = page.getByRole('region', { name: 'Notifications' });
    await expect(notificationsSection).toBeVisible();
    await expect(
      notificationsSection.getByText('Add to Home Screen', { exact: true }),
    ).toBeVisible();
    await expect(notificationsSection.getByText(/Open as Web App/i)).toBeVisible();
    await expect(
      notificationsSection.getByRole('button', { name: /Enable notifications/i }),
    ).toHaveCount(0);
    expect(await hasHorizontalOverflow(page)).toBe(false);
  });
});

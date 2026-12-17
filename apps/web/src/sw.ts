import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
  type PrecacheEntry,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { parseDeclarativePushPayload } from './lib/pushMessage.js';
import { SPA_NAVIGATION_DENYLIST } from './lib/spaNavigation.js';

declare let self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<PrecacheEntry | string>;
};

void self.skipWaiting();
clientsClaim();

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

registerRoute(
  new NavigationRoute(createHandlerBoundToURL('/index.html'), {
    denylist: [...SPA_NAVIGATION_DENYLIST],
  }),
);

self.addEventListener('push', (event: PushEvent) => {
  let raw: string | null = null;
  try {
    raw = event.data?.text() ?? null;
  } catch {
    raw = null;
  }

  const parsed = parseDeclarativePushPayload(raw);

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(parsed.title, {
        ...(parsed.body ? { body: parsed.body } : {}),
        ...(parsed.tag ? { tag: parsed.tag } : {}),
        ...(parsed.lang ? { lang: parsed.lang } : {}),
        data: { url: parsed.navigate },
      });

      if (typeof parsed.appBadge === 'number' && typeof self.navigator.setAppBadge === 'function') {
        try {
          await self.navigator.setAppBadge(parsed.appBadge);
        } catch {
          // Badge errors must not fail the push event waitUntil promise.
        }
      }
    })(),
  );
});

function resolveNotificationTargetUrl(data: unknown): string {
  const fallback = new URL('/', self.location.origin).href;
  if (typeof data !== 'object' || data === null) {
    return fallback;
  }
  const rawUrl = (data as { url?: unknown }).url;
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return fallback;
  }
  try {
    const resolved = new URL(rawUrl, self.location.origin);
    if (resolved.origin === self.location.origin) {
      return resolved.href;
    }
  } catch {
    // Fall back to origin root for malformed URLs.
  }
  return fallback;
}

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  const targetUrl = resolveNotificationTargetUrl(event.notification.data);

  event.waitUntil(
    (async () => {
      const clientsList = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      const sameOriginClient = clientsList.find((client) =>
        client.url.startsWith(self.location.origin),
      );
      if (sameOriginClient) {
        if ('navigate' in sameOriginClient && typeof sameOriginClient.navigate === 'function') {
          try {
            await sameOriginClient.navigate(targetUrl);
          } catch {
            // Focus even if navigate fails in a specific browser.
          }
        }
        if ('focus' in sameOriginClient && typeof sameOriginClient.focus === 'function') {
          await sameOriginClient.focus();
        }
        return;
      }

      if (typeof self.clients.openWindow === 'function') {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});

/**
 * Workbox NavigationRoute matches `pathname + search`.
 * These prefixes must miss the app-shell fallback so the browser hits
 * Firebase Hosting and the hosting rewrite can reach the API.
 * The website sign-in callback stays `/callback` and continues to load the app.
 */
export const SPA_NAVIGATION_DENYLIST: readonly RegExp[] = [
  /^\/api\//,
  /^\/mcp\b/,
  /^\/\.well-known\//,
];

export function isSpaNavigationFallback(pathnameAndSearch: string): boolean {
  return !SPA_NAVIGATION_DENYLIST.some((pattern) => pattern.test(pathnameAndSearch));
}

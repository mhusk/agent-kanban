import { describe, expect, it } from 'vitest';
import { isSpaNavigationFallback } from '../lib/spaNavigation.js';

describe('SPA navigation fallback', () => {
  it('lets Gemini OAuth navigations through to the API', () => {
    expect(
      isSpaNavigationFallback(
        '/oauth/authorize?response_type=code&client_id=gemini_exampleexampleex&redirect_uri=https%3A%2F%2Foauth-redirect.googleusercontent.com%2Fr%2Fexample&state=abc',
      ),
    ).toBe(false);
    expect(isSpaNavigationFallback('/oauth/callback?code=workos-code&state=broker-state')).toBe(
      false,
    );
    expect(isSpaNavigationFallback('/oauth/authorize')).toBe(false);
  });

  it('keeps the website sign-in callback on the app shell', () => {
    expect(isSpaNavigationFallback('/callback?code=workos-code&state=app-state')).toBe(true);
    expect(isSpaNavigationFallback('/')).toBe(true);
    expect(isSpaNavigationFallback('/cards/card-123')).toBe(true);
  });

  it('still bypasses the app shell for API, MCP, and discovery', () => {
    expect(isSpaNavigationFallback('/api/health')).toBe(false);
    expect(isSpaNavigationFallback('/mcp')).toBe(false);
    expect(isSpaNavigationFallback('/.well-known/oauth-authorization-server')).toBe(false);
  });
});

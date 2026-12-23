import { describe, expect, it } from 'vitest';
import { isSpaNavigationFallback } from '../lib/spaNavigation.js';

describe('SPA navigation fallback', () => {
  it('keeps the website sign-in callback on the app shell', () => {
    expect(isSpaNavigationFallback('/callback?code=workos-code&state=app-state')).toBe(true);
    expect(isSpaNavigationFallback('/')).toBe(true);
    expect(isSpaNavigationFallback('/cards/card-123')).toBe(true);
  });

  it('still bypasses the app shell for API, MCP, and discovery', () => {
    expect(isSpaNavigationFallback('/api/health')).toBe(false);
    expect(isSpaNavigationFallback('/mcp')).toBe(false);
    expect(isSpaNavigationFallback('/.well-known/oauth-authorization-server')).toBe(false);
    expect(isSpaNavigationFallback('/.well-known/oauth-protected-resource')).toBe(false);
  });
});

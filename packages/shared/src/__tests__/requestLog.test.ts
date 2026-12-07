import { describe, expect, it } from 'vitest';
import { CLIENT_SURFACE_HEADER, isUiClientSurface } from '../requestLog.js';

describe('UI client surface', () => {
  it('accepts only the two UI surface values', () => {
    expect(CLIENT_SURFACE_HEADER).toBe('X-Client-Surface');
    expect(isUiClientSurface('web_ui')).toBe(true);
    expect(isUiClientSurface('mobile_ui')).toBe(true);
    expect(isUiClientSurface('mcp')).toBe(false);
    expect(isUiClientSurface('api')).toBe(false);
    expect(isUiClientSurface('WEB_UI')).toBe(false);
  });
});

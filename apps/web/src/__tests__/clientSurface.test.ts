import { CLIENT_SURFACE_HEADER } from '@agent-kanban/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiRequest } from '../lib/api.js';
import { readClientSurface } from '../lib/clientSurface.js';
import { DESKTOP_VIEW_STORAGE_KEY } from '../hooks/useDesktopBoardMode.js';

function stubBrowser(desktop: boolean, preference: string | null, storageThrows = false): void {
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: desktop }),
    localStorage: {
      getItem: (key: string) => {
        if (storageThrows) {
          throw new Error('storage blocked');
        }
        return key === DESKTOP_VIEW_STORAGE_KEY ? preference : null;
      },
    },
  });
}

describe('client surface header', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('follows the desktop breakpoint and the Board or Mobile preference', () => {
    stubBrowser(true, null);
    expect(readClientSurface()).toBe('web_ui');

    stubBrowser(true, 'board');
    expect(readClientSurface()).toBe('web_ui');

    stubBrowser(true, 'list');
    expect(readClientSurface()).toBe('mobile_ui');

    stubBrowser(false, 'board');
    expect(readClientSurface()).toBe('mobile_ui');

    stubBrowser(true, null, true);
    expect(readClientSurface()).toBe('web_ui');
  });

  it('sends the surface header on API requests and leaves a caller header alone', async () => {
    const fetchMock = vi.fn(async (_path: string, _init?: RequestInit) => {
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    stubBrowser(false, null);

    await apiRequest('/api/me');
    const firstHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(firstHeaders.get(CLIENT_SURFACE_HEADER)).toBe('mobile_ui');

    fetchMock.mockClear();
    stubBrowser(true, 'board');
    await apiRequest('/api/me', { headers: { [CLIENT_SURFACE_HEADER]: 'mobile_ui' } });
    const secondHeaders = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(secondHeaders.get(CLIENT_SURFACE_HEADER)).toBe('mobile_ui');
  });

  it('omits the header when the viewport cannot be read', async () => {
    vi.unstubAllGlobals();
    const fetchMock = vi.fn(async (_path: string, _init?: RequestInit) => {
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(readClientSurface()).toBeNull();
    await apiRequest('/api/me');
    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get(CLIENT_SURFACE_HEADER)).toBeNull();
  });
});

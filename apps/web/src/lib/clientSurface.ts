import { CLIENT_SURFACE_HEADER, type UiClientSurface } from '@agent-kanban/shared';

export { CLIENT_SURFACE_HEADER };

/** Same breakpoint the shell uses to choose the phone layout. */
export const DESKTOP_BOARD_MEDIA_QUERY = '(min-width: 1024px)';
export const DESKTOP_VIEW_STORAGE_KEY = 'agent-kanban:desktop-view';

export type DesktopViewPreference = 'board' | 'list';

export function parseDesktopViewPreference(value: string | null): DesktopViewPreference {
  return value === 'list' ? 'list' : 'board';
}

export function resolveDesktopView(
  isDesktop: boolean,
  preference: DesktopViewPreference,
): DesktopViewPreference {
  if (!isDesktop) {
    return 'list';
  }
  return preference;
}

/**
 * Surface the web client is actually rendering, using the same breakpoint and
 * Board/Mobile preference as the shell. Returns null outside a browser.
 * User-Agent is not consulted: iPads, installed PWAs, and desktop "request
 * mobile site" all lie, and this app already decides layout from viewport width.
 */
export function readClientSurface(): UiClientSurface | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null;
  }

  let isDesktop = false;
  try {
    isDesktop = window.matchMedia(DESKTOP_BOARD_MEDIA_QUERY).matches;
  } catch {
    return null;
  }

  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(DESKTOP_VIEW_STORAGE_KEY);
  } catch {
    stored = null;
  }

  const view = resolveDesktopView(isDesktop, parseDesktopViewPreference(stored));
  return view === 'board' ? 'web_ui' : 'mobile_ui';
}

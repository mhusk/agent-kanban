/**
 * Header the web client sends so the API can tell the desktop UI from the mobile UI.
 * HTTP header names are case-insensitive. Values are an exact match.
 */
export const CLIENT_SURFACE_HEADER = 'X-Client-Surface';

export const UI_CLIENT_SURFACES = ['web_ui', 'mobile_ui'] as const;
export type UiClientSurface = (typeof UI_CLIENT_SURFACES)[number];

export function isUiClientSurface(value: string): value is UiClientSurface {
  return (UI_CLIENT_SURFACES as readonly string[]).includes(value);
}

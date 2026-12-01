export type CardLinkKind = 'google-doc' | 'google-sheet' | 'web';

export function cardLinkUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function cardLinkKind(raw: string): CardLinkKind {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'web';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'web';
  }
  if (url.hostname.toLowerCase() !== 'docs.google.com') {
    return 'web';
  }
  const path = url.pathname.toLowerCase();
  if (path === '/document' || path.startsWith('/document/')) {
    return 'google-doc';
  }
  if (path === '/spreadsheets' || path.startsWith('/spreadsheets/')) {
    return 'google-sheet';
  }
  return 'web';
}

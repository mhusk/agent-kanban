import type { UpdateLinkAttachmentInput } from '@agent-kanban/shared';

export type CardLinkKind = 'google-doc' | 'google-sheet' | 'web';

type RenamableLink = {
  id: string;
  url: string;
  label?: string | null;
};

/** Full link list for a title change. Null when the title is unchanged or the link is gone. */
export function renamedCardLinks(
  links: readonly RenamableLink[],
  linkId: string,
  label: string | null,
): UpdateLinkAttachmentInput[] | null {
  const trimmed = label?.trim() ?? '';
  if (trimmed.length > 200) {
    return null;
  }
  const nextLabel = trimmed.length > 0 ? trimmed : null;
  const target = links.find((link) => link.id === linkId);
  if (!target || (target.label ?? null) === nextLabel) {
    return null;
  }
  return links.map((link) => ({
    id: link.id,
    url: link.url,
    label: link.id === linkId ? nextLabel : (link.label ?? null),
  }));
}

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

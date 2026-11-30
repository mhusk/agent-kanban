export const DECLARATIVE_WEB_PUSH_MARKER = 8030 as const;
export const MAX_WEB_PUSH_PAYLOAD_BYTES = 3993;
export const FALLBACK_PUSH_TITLE = 'Agent Kanban';
export const FALLBACK_PUSH_BODY = 'Open the app for details';

export interface DeclarativePushNotification {
  title: string;
  body?: string;
  navigate: string;
  tag?: string;
  lang?: string;
}

export interface DeclarativePushPayload {
  web_push: typeof DECLARATIVE_WEB_PUSH_MARKER;
  notification: DeclarativePushNotification;
  app_badge?: number;
}

export interface BuildDeclarativePushInput {
  title: string;
  body?: string;
  navigate: string;
  tag?: string;
  lang?: string;
  appBadge?: number;
}

export interface ParsedPushNotification {
  title: string;
  body: string;
  navigate: string;
  tag?: string;
  lang?: string;
  appBadge?: number;
  isFallback: boolean;
}

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function fitTextFieldToPayloadLimit(
  text: string,
  buildCandidate: (candidateText: string) => DeclarativePushPayload,
): { fitted: string; fits: boolean } {
  if (utf8ByteLength(JSON.stringify(buildCandidate(text))) <= MAX_WEB_PUSH_PAYLOAD_BYTES) {
    return { fitted: text, fits: true };
  }

  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  let best = '';
  let found = false;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidateText = mid === chars.length ? text : `${chars.slice(0, mid).join('')}…`;
    const size = utf8ByteLength(JSON.stringify(buildCandidate(candidateText)));
    if (size <= MAX_WEB_PUSH_PAYLOAD_BYTES) {
      best = candidateText;
      found = true;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  if (found) {
    return { fitted: best, fits: true };
  }

  // Try empty string if even '…' did not fit.
  if (utf8ByteLength(JSON.stringify(buildCandidate(''))) <= MAX_WEB_PUSH_PAYLOAD_BYTES) {
    return { fitted: '', fits: true };
  }

  return { fitted: '', fits: false };
}

export function buildDeclarativePushPayload(
  input: BuildDeclarativePushInput,
): DeclarativePushPayload {
  const title = input.title.trim();
  if (title.length === 0) {
    throw new Error('Push notification title must not be empty');
  }

  const navigate = input.navigate.trim();
  if (!isAbsoluteHttpUrl(navigate)) {
    throw new Error('Push notification navigate must be an absolute http(s) URL');
  }

  if (input.appBadge !== undefined && (!Number.isInteger(input.appBadge) || input.appBadge < 0)) {
    throw new Error('Push notification appBadge must be a non-negative integer');
  }

  const makePayload = (candidateTitle: string, candidateBody?: string): DeclarativePushPayload => {
    const notification: DeclarativePushNotification = {
      title: candidateTitle,
      ...(candidateBody !== undefined && candidateBody.length > 0 ? { body: candidateBody } : {}),
      navigate,
      ...(input.tag !== undefined && input.tag.trim().length > 0 ? { tag: input.tag.trim() } : {}),
      ...(input.lang !== undefined && input.lang.trim().length > 0
        ? { lang: input.lang.trim() }
        : {}),
    };

    return {
      web_push: DECLARATIVE_WEB_PUSH_MARKER,
      notification,
      ...(input.appBadge !== undefined ? { app_badge: input.appBadge } : {}),
    };
  };

  const initialBody = input.body?.trim();
  const initialPayload = makePayload(title, initialBody);
  if (utf8ByteLength(JSON.stringify(initialPayload)) <= MAX_WEB_PUSH_PAYLOAD_BYTES) {
    return initialPayload;
  }

  if (initialBody !== undefined && initialBody.length > 0) {
    const bodyFit = fitTextFieldToPayloadLimit(initialBody, (candidateBody) =>
      makePayload(title, candidateBody),
    );
    if (bodyFit.fits) {
      return makePayload(title, bodyFit.fitted);
    }
  }

  const titleFit = fitTextFieldToPayloadLimit(title, (candidateTitle) =>
    makePayload(candidateTitle, undefined),
  );
  if (titleFit.fits && titleFit.fitted.length > 0) {
    return makePayload(titleFit.fitted, undefined);
  }

  throw new Error(`Push payload exceeds ${MAX_WEB_PUSH_PAYLOAD_BYTES} bytes even after truncation`);
}

function fallbackNotification(): ParsedPushNotification {
  return {
    title: FALLBACK_PUSH_TITLE,
    body: FALLBACK_PUSH_BODY,
    navigate: '/',
    isFallback: true,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDeclarativePushPayload(raw: string | unknown): ParsedPushNotification {
  let decoded: unknown = raw;
  if (typeof raw === 'string') {
    try {
      decoded = JSON.parse(raw);
    } catch {
      return fallbackNotification();
    }
  }

  if (!isPlainRecord(decoded) || decoded.web_push !== DECLARATIVE_WEB_PUSH_MARKER) {
    return fallbackNotification();
  }

  if (!isPlainRecord(decoded.notification)) {
    return fallbackNotification();
  }

  const rawTitle = decoded.notification.title;
  if (typeof rawTitle !== 'string' || rawTitle.trim().length === 0) {
    return fallbackNotification();
  }

  const rawNavigate = decoded.notification.navigate;
  if (typeof rawNavigate !== 'string' || !isAbsoluteHttpUrl(rawNavigate.trim())) {
    return fallbackNotification();
  }

  const rawBody = decoded.notification.body;
  const body = typeof rawBody === 'string' ? rawBody : '';

  const rawTag = decoded.notification.tag;
  const tag = typeof rawTag === 'string' && rawTag.trim().length > 0 ? rawTag.trim() : undefined;

  const rawLang = decoded.notification.lang;
  const lang =
    typeof rawLang === 'string' && rawLang.trim().length > 0 ? rawLang.trim() : undefined;

  const rawBadge = decoded.app_badge;
  const appBadge =
    typeof rawBadge === 'number' && Number.isInteger(rawBadge) && rawBadge >= 0
      ? rawBadge
      : undefined;

  return {
    title: rawTitle.trim(),
    body,
    navigate: rawNavigate.trim(),
    ...(tag !== undefined ? { tag } : {}),
    ...(lang !== undefined ? { lang } : {}),
    ...(appBadge !== undefined ? { appBadge } : {}),
    isFallback: false,
  };
}

import type { Request } from 'express';

function firstHeaderValue(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  const first = raw.split(',')[0]?.trim();
  return first && first.length > 0 ? first : null;
}

export function resolvePublicOrigin(req: Request): string {
  const proto = firstHeaderValue(req.header('x-forwarded-proto')) ?? req.protocol ?? 'http';
  const host =
    firstHeaderValue(req.header('x-forwarded-host')) ??
    firstHeaderValue(req.header('host')) ??
    '127.0.0.1';
  return `${proto}://${host}`;
}

import type { Request } from 'express';
import { parsePublicAppOrigin, type AppConfig } from '../config.js';

const FALLBACK_PUBLIC_ORIGIN = 'http://127.0.0.1';
const SAFE_HOST_PATTERN = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;

export function resolvePublicOrigin(
  req: Request,
  config?: Pick<AppConfig, 'publicAppOrigin'>,
): string {
  if (config?.publicAppOrigin !== null && config?.publicAppOrigin !== undefined) {
    const normalized = parsePublicAppOrigin(config.publicAppOrigin);
    if (normalized !== null) {
      return normalized;
    }
  }

  const rawProto =
    req.protocol === undefined
      ? 'http'
      : typeof req.protocol === 'string'
        ? req.protocol.toLowerCase()
        : '';
  if (rawProto !== 'http' && rawProto !== 'https') {
    return FALLBACK_PUBLIC_ORIGIN;
  }

  const rawHost = req.header('host');
  if (typeof rawHost !== 'string' || !SAFE_HOST_PATTERN.test(rawHost)) {
    return FALLBACK_PUBLIC_ORIGIN;
  }

  try {
    return new URL(`${rawProto}://${rawHost}`).origin;
  } catch {
    return FALLBACK_PUBLIC_ORIGIN;
  }
}

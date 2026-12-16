import { defineSecret } from 'firebase-functions/params';

export const ship24ApiKey = defineSecret('SHIP24_API_KEY');
export const ship24WebhookSecret = defineSecret('SHIP24_WEBHOOK_SECRET');

/** Reads a secret bound to the current function. Returns null when it is not bound. */
export function readBoundSecret(secret: { value: () => string }): string | null {
  try {
    const value = secret.value().trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

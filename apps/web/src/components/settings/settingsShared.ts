import type { WebhookAuthType } from '@agent-kanban/shared';

export interface RevealedApiKeyInfo {
  platform: string;
  apiKey: string;
}

export interface SettingsEscapeSlot {
  isOpen: () => boolean;
  cancel: () => void;
}

export interface SettingsEscapeControls {
  editingConnection: SettingsEscapeSlot;
  tagActionOpen: SettingsEscapeSlot;
  webhookFormOpen: SettingsEscapeSlot;
  confirmConnectionAction: SettingsEscapeSlot;
  confirmDeleteWebhook: SettingsEscapeSlot;
}

export function createEmptyEscapeControls(): SettingsEscapeControls {
  const noop: SettingsEscapeSlot = { isOpen: () => false, cancel: () => {} };
  return {
    editingConnection: { ...noop },
    tagActionOpen: { ...noop },
    webhookFormOpen: { ...noop },
    confirmConnectionAction: { ...noop },
    confirmDeleteWebhook: { ...noop },
  };
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tag-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function formatShortDate(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(ms));
}

export function formatShortDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(ms));
}

export function formatAuthTypeLabel(authType: WebhookAuthType): string {
  switch (authType) {
    case 'standard_webhooks':
      return 'Standard Webhooks';
    case 'bearer':
      return 'Bearer';
    case 'hmac':
      return 'HMAC';
  }
}

export function getWebhookSecretHelpText(authType: WebhookAuthType): string {
  switch (authType) {
    case 'standard_webhooks':
      return 'Paste your whsec_... signing secret (at least 16 chars; encrypted with AES-256-GCM). Sends webhook-id, webhook-timestamp, and webhook-signature headers.';
    case 'bearer':
      return 'At least 16 characters; encrypted at rest with AES-256-GCM. Sent as Authorization: Bearer <token>.';
    case 'hmac':
      return 'At least 16 characters; encrypted at rest with AES-256-GCM. Sent as X-Agent-Kanban-Signature.';
  }
}

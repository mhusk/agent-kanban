import {
  SubscriptionEmulatorSchema,
  SubscriptionSchema,
  type Subscription,
  type WebhookAuthType,
} from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

const isEmulatorFrontend = import.meta.env.VITE_AUTH_MODE === 'emulator';

function parseSubscriptionRecord(raw: unknown): Subscription {
  return isEmulatorFrontend ? SubscriptionEmulatorSchema.parse(raw) : SubscriptionSchema.parse(raw);
}

export interface CreateSubscriptionRequest {
  connectionId?: string | null;
  webhookUrl: string;
  authType: WebhookAuthType;
  secret: string;
  filters: Subscription['filters'];
  active?: boolean;
}

export interface UpdateSubscriptionRequest {
  connectionId?: string | null;
  webhookUrl?: string;
  authType?: WebhookAuthType;
  secret?: string;
  filters?: Subscription['filters'];
  active?: boolean;
}

export async function fetchSubscriptions(
  getAccessToken: AccessTokenProvider,
  signal?: AbortSignal,
): Promise<Subscription[]> {
  const data = await apiRequest<{ subscriptions: unknown[] }>('/api/subscriptions', {
    getAccessToken,
    signal,
  });
  return data.subscriptions.map(parseSubscriptionRecord);
}

export async function createSubscription(
  getAccessToken: AccessTokenProvider,
  payload: CreateSubscriptionRequest,
): Promise<Subscription> {
  const data = await apiRequest<{ subscription: unknown }>('/api/subscriptions', {
    method: 'POST',
    body: payload,
    getAccessToken,
  });
  return parseSubscriptionRecord(data.subscription);
}

export async function updateSubscription(
  getAccessToken: AccessTokenProvider,
  subscriptionId: string,
  payload: UpdateSubscriptionRequest,
): Promise<Subscription> {
  const data = await apiRequest<{ subscription: unknown }>(
    `/api/subscriptions/${encodeURIComponent(subscriptionId)}`,
    {
      method: 'PATCH',
      body: payload,
      getAccessToken,
    },
  );
  return parseSubscriptionRecord(data.subscription);
}

export async function deleteSubscription(
  getAccessToken: AccessTokenProvider,
  subscriptionId: string,
): Promise<{ deleted: true; id: string }> {
  return apiRequest<{ deleted: true; id: string }>(
    `/api/subscriptions/${encodeURIComponent(subscriptionId)}`,
    {
      method: 'DELETE',
      getAccessToken,
    },
  );
}

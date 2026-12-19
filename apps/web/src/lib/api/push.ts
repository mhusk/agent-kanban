import {
  PushConfigResponseSchema,
  type CreatePushSubscriptionInput,
  type PushConfigResponse,
} from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export async function fetchPushConfig(
  getAccessToken: AccessTokenProvider,
  signal?: AbortSignal,
): Promise<PushConfigResponse> {
  const data = await apiRequest<unknown>('/api/push/config', {
    getAccessToken,
    signal,
  });
  return PushConfigResponseSchema.parse(data);
}

export async function savePushSubscription(
  getAccessToken: AccessTokenProvider,
  payload: CreatePushSubscriptionInput,
): Promise<{ ok: boolean; id: string }> {
  return apiRequest<{ ok: boolean; id: string }>('/api/push/subscriptions', {
    method: 'POST',
    body: payload,
    getAccessToken,
  });
}

export async function removePushSubscription(
  getAccessToken: AccessTokenProvider,
  endpoint: string,
): Promise<{ deleted: boolean }> {
  return apiRequest<{ deleted: boolean }>('/api/push/subscriptions', {
    method: 'DELETE',
    body: { endpoint },
    getAccessToken,
  });
}

export async function ackPushNotifications(
  getAccessToken: AccessTokenProvider,
): Promise<{ unreadCount: number }> {
  return apiRequest<{ unreadCount: number }>('/api/push/ack', {
    method: 'POST',
    getAccessToken,
  });
}

export interface SendTestPushResponse {
  sent: number;
  failed: number;
  removed: number;
  unreadCount: number;
}

export async function sendTestPushNotification(
  getAccessToken: AccessTokenProvider,
): Promise<SendTestPushResponse> {
  return apiRequest<SendTestPushResponse>('/api/push/test', {
    method: 'POST',
    getAccessToken,
  });
}

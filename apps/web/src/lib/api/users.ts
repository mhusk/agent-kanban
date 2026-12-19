import { UserSchema, type User } from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export async function fetchCurrentUser(
  getAccessToken: AccessTokenProvider,
  signal?: AbortSignal,
): Promise<User> {
  const data = await apiRequest<{ user: unknown }>('/api/me', {
    getAccessToken,
    signal,
  });
  return UserSchema.parse(data.user);
}

export async function fetchHouseholdUsers(
  getAccessToken: AccessTokenProvider,
  signal?: AbortSignal,
): Promise<User[]> {
  const data = await apiRequest<{ users: unknown }>('/api/users', {
    getAccessToken,
    signal,
  });
  return UserSchema.array().parse(data.users);
}

export async function createHouseholdUser(
  getAccessToken: AccessTokenProvider,
  payload: { email: string; displayName: string; handle: string; role?: 'admin' | 'member' },
): Promise<User> {
  const data = await apiRequest<{ user: unknown }>('/api/admin/users', {
    method: 'POST',
    body: payload,
    getAccessToken,
  });
  return UserSchema.parse(data.user);
}

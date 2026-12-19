import { type User } from '@agent-kanban/shared';
import { ApiError, apiRequest } from './client.js';

export interface DevTokenRequest {
  handle?: string;
  email?: string;
  userId?: string;
  allowUnregistered?: boolean;
}

export interface DevTokenResponse {
  token: string;
  expiresIn: number;
  user?: User;
  claims: {
    sub: string;
    email: string;
    email_verified: boolean;
  };
}

export async function requestDevToken(payload: DevTokenRequest): Promise<DevTokenResponse> {
  const data = await apiRequest<DevTokenResponse>('/api/dev/token', {
    method: 'POST',
    body: payload,
  });
  if (typeof data?.token !== 'string' || data.token.length === 0) {
    throw new ApiError(500, 'INVALID_TOKEN_RESPONSE', 'Dev token endpoint did not return a token');
  }
  return data;
}

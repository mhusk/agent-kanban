/**
 * @vitest-environment happy-dom
 */
import type { AgentConnection, User } from '@agent-kanban/shared';
import { QueryClient, QueryClientProvider, type UseQueryResult } from '@tanstack/react-query';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentConnectionsSection } from '../components/settings/AgentConnectionsSection.js';
import { createEmptyEscapeControls } from '../components/settings/settingsShared.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../lib/auth.js', () => ({
  useAppAuth: () => ({
    getAccessToken: vi.fn().mockResolvedValue('mock-token'),
  }),
}));

const reenableMock = vi.fn();

vi.mock('../lib/api.js', async () => {
  const actual = await vi.importActual<typeof import('../lib/api.js')>('../lib/api.js');
  return {
    ...actual,
    reenableAgentConnection: (...args: unknown[]) => reenableMock(...args),
  };
});

const USER: User = {
  id: 'user-alex',
  workosUserId: 'workos_alex',
  email: 'alex@example.test',
  displayName: 'Alex Rivera',
  handle: 'alex',
  role: 'admin',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const CONNECTIONS: AgentConnection[] = [
  {
    id: 'conn-oauth-active',
    ownerUserId: USER.id,
    platform: 'Antigravity',
    defaultAgentName: null,
    handle: 'antigravity',
    authType: 'oauth',
    keyPrefix: null,
    oauthClientId: 'https://antigravity.google/oauth/client.json',
    oauthApplicationId: null,
    lastUsedAt: '2026-12-23T12:00:00.000Z',
    revokedUpstream: false,
    revoked: false,
    rotatedAt: null,
    createdAt: '2026-12-20T12:00:00.000Z',
  },
  {
    id: 'conn-oauth-local-revoked',
    ownerUserId: USER.id,
    platform: 'ChatGPT',
    defaultAgentName: null,
    handle: null,
    authType: 'oauth',
    keyPrefix: null,
    oauthClientId: 'https://chatgpt.com/oauth/client.json',
    oauthApplicationId: null,
    lastUsedAt: '2026-12-21T12:00:00.000Z',
    revokedUpstream: false,
    revoked: true,
    rotatedAt: null,
    createdAt: '2026-12-19T12:00:00.000Z',
  },
  {
    id: 'conn-oauth-upstream-revoked',
    ownerUserId: USER.id,
    platform: 'Claude',
    defaultAgentName: null,
    handle: null,
    authType: 'oauth',
    keyPrefix: null,
    oauthClientId: 'https://claude.ai/oauth/client.json',
    oauthApplicationId: 'conn_app_claude',
    lastUsedAt: null,
    revokedUpstream: true,
    revoked: true,
    rotatedAt: null,
    createdAt: '2026-12-18T12:00:00.000Z',
  },
  {
    id: 'conn-api-active',
    ownerUserId: USER.id,
    platform: 'Cron Bot',
    defaultAgentName: 'Nightly Sync',
    handle: null,
    authType: 'api_key',
    keyPrefix: 'ak_abcd1234',
    oauthClientId: null,
    oauthApplicationId: null,
    lastUsedAt: null,
    revokedUpstream: false,
    revoked: false,
    rotatedAt: null,
    createdAt: '2026-12-17T12:00:00.000Z',
  },
];

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
  reenableMock.mockReset();
});

function Wrapper({ connections }: { connections: AgentConnection[] }) {
  const escapeControlsRef = useRef(createEmptyEscapeControls());
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const query = {
    data: connections,
    isPending: false,
  } as unknown as UseQueryResult<AgentConnection[]>;

  return (
    <AgentConnectionsSection
      user={USER}
      connectionsQuery={query}
      onRevealKey={() => {}}
      escapeControlsRef={escapeControlsRef}
      headingRef={headingRef}
    />
  );
}

describe('AgentConnectionsSection', () => {
  it('renders OAuth and API key rows with appropriate actions and triggers re-enable', async () => {
    reenableMock.mockResolvedValue({ ...CONNECTIONS[1], revoked: false });
    const queryClient = new QueryClient();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <QueryClientProvider client={queryClient}>
          <Wrapper connections={CONNECTIONS} />
        </QueryClientProvider>,
      );
    });

    const items = Array.from(container.querySelectorAll('li'));
    expect(items).toHaveLength(4);

    // Active OAuth row: has OAuth badge and Disconnect, omits Rotate
    const oauthActive = items[0]!;
    expect(oauthActive.textContent).toContain('Antigravity');
    expect(oauthActive.textContent).toContain('OAuth');
    expect(oauthActive.textContent).toContain('antigravity.google');
    expect(oauthActive.textContent).toContain('Disconnect');
    expect(oauthActive.textContent).not.toContain('Rotate');

    // Disconnect confirmation button says Confirm disconnect
    const disconnectBtn = Array.from(oauthActive.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Disconnect',
    )!;
    act(() => {
      disconnectBtn.click();
    });
    expect(oauthActive.textContent).toContain('Confirm disconnect');

    // Locally disconnected OAuth row: shows Re-enable button
    const localRevoked = items[1]!;
    expect(localRevoked.textContent).toContain('ChatGPT');
    expect(localRevoked.textContent).toContain('Disconnected locally');
    const reenableBtn = Array.from(localRevoked.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Re-enable',
    )!;
    expect(reenableBtn).toBeDefined();
    await act(async () => {
      reenableBtn.click();
    });
    expect(reenableMock).toHaveBeenCalledWith(expect.any(Function), 'conn-oauth-local-revoked');

    // Upstream revoked OAuth row: no Re-enable button
    const upstreamRevoked = items[2]!;
    expect(upstreamRevoked.textContent).toContain('Claude');
    expect(upstreamRevoked.textContent).toContain('Revoked in WorkOS');
    expect(upstreamRevoked.textContent).not.toContain('Re-enable');

    // Active API key row: keeps Rotate and Revoke
    const apiActive = items[3]!;
    expect(apiActive.textContent).toContain('Cron Bot');
    expect(apiActive.textContent).toContain('ak_abcd1234…');
    expect(apiActive.textContent).toContain('Rotate');
    expect(apiActive.textContent).toContain('Revoke');
  });
});

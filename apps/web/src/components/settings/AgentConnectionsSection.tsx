import { useEffect, useState, type FormEvent, type MutableRefObject, type RefObject } from 'react';
import { useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import type { AgentConnection, User } from '@agent-kanban/shared';
import {
  createAgentConnection,
  isApiError,
  reenableAgentConnection,
  revokeAgentConnection,
  rotateAgentConnection,
  updateAgentConnection,
} from '../../lib/api.js';
import { useAppAuth } from '../../lib/auth.js';
import { formatActorLabel } from '../../lib/format.js';
import {
  formatShortDate,
  formatShortDateTime,
  type RevealedApiKeyInfo,
  type SettingsEscapeControls,
} from './settingsShared.js';

const EMPTY_USERS_MAP = new Map<string, User>();

function formatClientIdHint(clientId: string): string {
  const trimmed = clientId.trim();
  if (trimmed.startsWith('https://')) {
    try {
      return new URL(trimmed).hostname.replace(/^www\./, '');
    } catch {
      return trimmed.slice(0, 24);
    }
  }
  return trimmed.length <= 24 ? trimmed : `${trimmed.slice(0, 20)}…`;
}

export function AgentConnectionsSection({
  user,
  connectionsQuery,
  onRevealKey,
  escapeControlsRef,
  headingRef,
}: {
  user: User;
  connectionsQuery: UseQueryResult<AgentConnection[]>;
  onRevealKey: (info: RevealedApiKeyInfo) => void;
  escapeControlsRef: MutableRefObject<SettingsEscapeControls>;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();

  // Create & edit agent connections
  const [platformName, setPlatformName] = useState('');
  const [defaultAgentName, setDefaultAgentName] = useState('');
  const [connectionHandle, setConnectionHandle] = useState('');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [editingConnection, setEditingConnection] = useState<{
    id: string;
    platform: string;
    defaultAgentName: string;
    handle: string;
  } | null>(null);
  const [confirmAction, setConfirmAction] = useState<{
    id: string;
    kind: 'rotate' | 'revoke';
  } | null>(null);

  useEffect(() => {
    const controls = escapeControlsRef.current;
    controls.editingConnection = {
      isOpen: () => editingConnection !== null,
      cancel: () => setEditingConnection(null),
    };
    controls.confirmConnectionAction = {
      isOpen: () => confirmAction !== null,
      cancel: () => setConfirmAction(null),
    };
    return () => {
      controls.editingConnection = { isOpen: () => false, cancel: () => {} };
      controls.confirmConnectionAction = { isOpen: () => false, cancel: () => {} };
    };
  }, [confirmAction, editingConnection, escapeControlsRef]);

  const createConnectionMutation = useMutation({
    mutationFn: (payload: {
      platform: string;
      defaultAgentName: string | null;
      handle: string | null;
    }) => createAgentConnection(getAccessToken, payload),
    onSuccess: (result) => {
      setPlatformName('');
      setDefaultAgentName('');
      setConnectionHandle('');
      setConnectionError(null);
      onRevealKey({
        platform: result.connection.platform,
        apiKey: result.apiKey,
      });
      void queryClient.invalidateQueries({ queryKey: ['agent-connections', user.id] });
    },
    onError: (err) => {
      setConnectionError(isApiError(err) ? err.message : 'Unable to create agent connection.');
    },
  });

  const updateConnectionMutation = useMutation({
    mutationFn: (payload: {
      id: string;
      platform: string;
      defaultAgentName: string | null;
      handle: string | null;
    }) =>
      updateAgentConnection(getAccessToken, payload.id, {
        platform: payload.platform,
        defaultAgentName: payload.defaultAgentName,
        handle: payload.handle,
      }),
    onSuccess: () => {
      setEditingConnection(null);
      setConnectionError(null);
      void queryClient.invalidateQueries({ queryKey: ['agent-connections', user.id] });
    },
    onError: (err) => {
      setConnectionError(isApiError(err) ? err.message : 'Unable to update agent connection.');
    },
  });

  const rotateConnectionMutation = useMutation({
    mutationFn: (connectionId: string) => rotateAgentConnection(getAccessToken, connectionId),
    onSuccess: (result) => {
      setConfirmAction(null);
      setConnectionError(null);
      onRevealKey({
        platform: result.connection.platform,
        apiKey: result.apiKey,
      });
      void queryClient.invalidateQueries({ queryKey: ['agent-connections', user.id] });
    },
    onError: (err) => {
      setConfirmAction(null);
      setConnectionError(isApiError(err) ? err.message : 'Unable to rotate API key.');
    },
  });

  const reenableConnectionMutation = useMutation({
    mutationFn: (connectionId: string) => reenableAgentConnection(getAccessToken, connectionId),
    onSuccess: () => {
      setConnectionError(null);
      void queryClient.invalidateQueries({ queryKey: ['agent-connections', user.id] });
    },
    onError: (err) => {
      setConnectionError(isApiError(err) ? err.message : 'Unable to re-enable connection.');
    },
  });

  const revokeConnectionMutation = useMutation({
    mutationFn: (connectionId: string) => revokeAgentConnection(getAccessToken, connectionId),
    onSuccess: () => {
      setConfirmAction(null);
      setConnectionError(null);
      void queryClient.invalidateQueries({ queryKey: ['agent-connections', user.id] });
    },
    onError: (err) => {
      setConfirmAction(null);
      setConnectionError(isApiError(err) ? err.message : 'Unable to revoke connection.');
    },
  });

  const handleCreateConnection = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedPlatform = platformName.trim();
    if (!trimmedPlatform) {
      setConnectionError('Platform name is required.');
      return;
    }
    const trimmedAgentName = defaultAgentName.trim();
    const trimmedHandle = connectionHandle.trim();
    setConnectionError(null);
    createConnectionMutation.mutate({
      platform: trimmedPlatform,
      defaultAgentName: trimmedAgentName.length > 0 ? trimmedAgentName : null,
      handle: trimmedHandle.length > 0 ? trimmedHandle : null,
    });
  };

  const connections = connectionsQuery.data ?? [];

  // Agent Connections (OAuth harnesses + fallback API keys)
  return (
    <section
      aria-labelledby="agent-connections-heading"
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div>
        <h2
          id="agent-connections-heading"
          className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
        >
          Agent Connections
        </h2>
        <p className="mt-1 text-xs text-slate-600">
          OAuth MCP harnesses (Antigravity, Meta Muse, GrokBot, ChatGPT, Claude, Gemini) appear here
          automatically after WorkOS sign-in. API keys below are an optional fallback for headless
          scripts, cron jobs, and webhook bots. Connections inherit your card visibility; set a
          default agent name or override per request via{' '}
          <code className="rounded bg-slate-100 px-1">X-Agent-Name</code> or the MCP{' '}
          <code className="rounded bg-slate-100 px-1">agentName</code> argument.
        </p>
      </div>

      {connectionError ? (
        <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {connectionError}
        </p>
      ) : null}

      <form onSubmit={handleCreateConnection} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <input
          type="text"
          aria-label="Platform name"
          maxLength={100}
          placeholder="Platform name (e.g., Automation Bot)"
          value={platformName}
          onChange={(event) => setPlatformName(event.target.value)}
          className="min-h-11 min-w-0 rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
        />
        <input
          type="text"
          aria-label="Default agent name"
          maxLength={120}
          placeholder="Default agent name (optional, e.g., Chief of Staff)"
          value={defaultAgentName}
          onChange={(event) => setDefaultAgentName(event.target.value)}
          className="min-h-11 min-w-0 rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
        />
        <input
          type="text"
          aria-label="Agent handle"
          maxLength={32}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Handle (optional, e.g. grok)"
          value={connectionHandle}
          onChange={(event) => setConnectionHandle(event.target.value)}
          className="min-h-11 min-w-0 rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
        />
        <button
          type="submit"
          disabled={createConnectionMutation.isPending}
          className="min-h-11 shrink-0 rounded-xl bg-sky-700 px-4 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-60"
        >
          {createConnectionMutation.isPending ? 'Creating…' : 'Create API key'}
        </button>
      </form>

      {connectionsQuery.isPending ? (
        <p className="text-xs text-slate-500">Loading agent connections…</p>
      ) : connections.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-200 p-4 text-xs text-slate-500">
          No agent connections yet.
        </p>
      ) : (
        <ul className="space-y-2.5">
          {connections.map((conn) => {
            const isEditing = editingConnection?.id === conn.id;
            const isConfirmingRotate =
              confirmAction?.id === conn.id && confirmAction.kind === 'rotate';
            const isConfirmingRevoke =
              confirmAction?.id === conn.id && confirmAction.kind === 'revoke';
            const attributionPreview = formatActorLabel(
              {
                actorType: 'agent',
                actorId: '',
                agentName: conn.defaultAgentName,
                platform: conn.platform,
              },
              EMPTY_USERS_MAP,
            );

            return (
              <li
                key={conn.id}
                className="space-y-2 rounded-xl border border-slate-200 p-3.5 text-sm"
              >
                {isEditing ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      const trimmedPlatform = editingConnection.platform.trim();
                      if (!trimmedPlatform) {
                        setConnectionError('Platform name is required.');
                        return;
                      }
                      const trimmedAgent = editingConnection.defaultAgentName.trim();
                      const trimmedHandle = editingConnection.handle.trim();
                      setConnectionError(null);
                      updateConnectionMutation.mutate({
                        id: conn.id,
                        platform: trimmedPlatform,
                        defaultAgentName: trimmedAgent.length > 0 ? trimmedAgent : null,
                        handle: trimmedHandle.length > 0 ? trimmedHandle : null,
                      });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setEditingConnection(null);
                        headingRef.current?.focus({ preventScroll: true });
                      }
                    }}
                    className="space-y-3"
                  >
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor={`edit-platform-${conn.id}`}
                          className="block text-xs font-medium text-slate-700"
                        >
                          Platform name
                        </label>
                        <input
                          id={`edit-platform-${conn.id}`}
                          type="text"
                          required
                          maxLength={100}
                          autoFocus
                          disabled={updateConnectionMutation.isPending}
                          value={editingConnection.platform}
                          onChange={(event) =>
                            setEditingConnection((prev) =>
                              prev ? { ...prev, platform: event.target.value } : prev,
                            )
                          }
                          className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor={`edit-agent-name-${conn.id}`}
                          className="block text-xs font-medium text-slate-700"
                        >
                          Default agent name (optional)
                        </label>
                        <input
                          id={`edit-agent-name-${conn.id}`}
                          type="text"
                          maxLength={120}
                          disabled={updateConnectionMutation.isPending}
                          placeholder="e.g., Chief of Staff"
                          value={editingConnection.defaultAgentName}
                          onChange={(event) =>
                            setEditingConnection((prev) =>
                              prev ? { ...prev, defaultAgentName: event.target.value } : prev,
                            )
                          }
                          className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
                        />
                      </div>
                      <div>
                        <label
                          htmlFor={`edit-agent-handle-${conn.id}`}
                          className="block text-xs font-medium text-slate-700"
                        >
                          Handle (optional)
                        </label>
                        <input
                          id={`edit-agent-handle-${conn.id}`}
                          type="text"
                          maxLength={32}
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          disabled={updateConnectionMutation.isPending}
                          placeholder="e.g. grok"
                          value={editingConnection.handle}
                          onChange={(event) =>
                            setEditingConnection((prev) =>
                              prev ? { ...prev, handle: event.target.value } : prev,
                            )
                          }
                          className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
                        />
                      </div>
                    </div>

                    <p className="text-xs break-words text-slate-600">
                      Displays as:{' '}
                      <span className="font-medium text-slate-900">
                        {formatActorLabel(
                          {
                            actorType: 'agent',
                            actorId: '',
                            agentName: editingConnection.defaultAgentName.trim() || null,
                            platform: editingConnection.platform.trim() || conn.platform,
                          },
                          EMPTY_USERS_MAP,
                        )}
                      </span>
                    </p>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="submit"
                        disabled={
                          updateConnectionMutation.isPending ||
                          editingConnection.platform.trim().length === 0
                        }
                        className="min-h-10 rounded-lg bg-slate-900 px-3.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
                      >
                        {updateConnectionMutation.isPending ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        type="button"
                        disabled={updateConnectionMutation.isPending}
                        onClick={() => setEditingConnection(null)}
                        className="min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-60"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : (
                  <>
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-semibold text-slate-900">{conn.platform}</p>
                          {conn.authType === 'oauth' ? (
                            <span className="rounded-full bg-sky-100 px-2 py-0.5 text-[11px] font-semibold text-sky-900">
                              OAuth
                            </span>
                          ) : null}
                        </div>
                        {conn.handle ? (
                          <p className="mt-0.5 text-xs text-slate-700">
                            <span className="font-medium">@{conn.handle}</span>
                          </p>
                        ) : null}
                        {conn.defaultAgentName ? (
                          <p className="mt-0.5 text-xs break-words text-slate-700">
                            Default agent:{' '}
                            <span className="font-medium">{conn.defaultAgentName}</span>
                          </p>
                        ) : null}
                        <p className="mt-0.5 text-xs break-words text-slate-500">
                          Displays as: {attributionPreview}
                        </p>
                        {conn.authType === 'oauth' ? (
                          <p className="mt-0.5 text-xs text-slate-600">
                            {conn.oauthClientId ? (
                              <>
                                <code className="rounded bg-slate-100 px-1.5 py-0.5">
                                  {formatClientIdHint(conn.oauthClientId)}
                                </code>{' '}
                                ·{' '}
                              </>
                            ) : null}
                            Connected {formatShortDate(conn.createdAt)}
                            {conn.lastUsedAt
                              ? ` · Last used ${formatShortDateTime(conn.lastUsedAt)}`
                              : ''}
                          </p>
                        ) : (
                          <p className="mt-0.5 text-xs text-slate-600">
                            <code className="rounded bg-slate-100 px-1.5 py-0.5">
                              {conn.keyPrefix ? `${conn.keyPrefix}…` : 'API key'}
                            </code>{' '}
                            · Created {formatShortDate(conn.createdAt)}
                            {conn.rotatedAt ? ` · Rotated ${formatShortDate(conn.rotatedAt)}` : ''}
                          </p>
                        )}
                      </div>

                      <span
                        className={[
                          'shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold',
                          conn.revoked
                            ? 'bg-rose-100 text-rose-800'
                            : 'bg-emerald-100 text-emerald-900',
                        ].join(' ')}
                      >
                        {conn.revoked ? 'Revoked' : 'Active'}
                      </span>
                    </div>

                    {!conn.revoked ? (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {conn.authType === 'api_key' && isConfirmingRotate ? (
                          <>
                            <button
                              type="button"
                              disabled={rotateConnectionMutation.isPending}
                              onClick={() => rotateConnectionMutation.mutate(conn.id)}
                              className="min-h-10 rounded-lg bg-amber-700 px-3 text-xs font-semibold text-white hover:bg-amber-800"
                            >
                              Confirm rotate
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmAction(null)}
                              className="min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
                            >
                              Cancel
                            </button>
                          </>
                        ) : isConfirmingRevoke ? (
                          <>
                            <button
                              type="button"
                              disabled={revokeConnectionMutation.isPending}
                              onClick={() => revokeConnectionMutation.mutate(conn.id)}
                              className="min-h-10 rounded-lg bg-rose-700 px-3 text-xs font-semibold text-white hover:bg-rose-800"
                            >
                              {conn.authType === 'oauth' ? 'Confirm disconnect' : 'Confirm revoke'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmAction(null)}
                              className="min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmAction(null);
                                setConnectionError(null);
                                setEditingConnection({
                                  id: conn.id,
                                  platform: conn.platform,
                                  defaultAgentName: conn.defaultAgentName ?? '',
                                  handle: conn.handle ?? '',
                                });
                              }}
                              className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-100"
                            >
                              <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              Edit
                            </button>
                            {conn.authType === 'api_key' ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingConnection(null);
                                  setConfirmAction({ id: conn.id, kind: 'rotate' });
                                }}
                                className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-100"
                              >
                                Rotate
                              </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => {
                                setEditingConnection(null);
                                setConfirmAction({ id: conn.id, kind: 'revoke' });
                              }}
                              className="min-h-10 rounded-lg border border-rose-200 bg-white px-3 text-xs font-medium text-rose-700 hover:bg-rose-50"
                            >
                              {conn.authType === 'oauth' ? 'Disconnect' : 'Revoke'}
                            </button>
                          </>
                        )}
                      </div>
                    ) : conn.authType === 'oauth' ? (
                      <div className="space-y-2 pt-1">
                        {conn.revokedUpstream ? (
                          <p className="text-xs text-slate-600">
                            Revoked in WorkOS — reconnect from the harness to authorize again.
                          </p>
                        ) : (
                          <>
                            <p className="text-xs text-slate-600">
                              Disconnected locally — re-enable below or reconnect with a fresh
                              sign-in.
                            </p>
                            <button
                              type="button"
                              disabled={reenableConnectionMutation.isPending}
                              onClick={() => reenableConnectionMutation.mutate(conn.id)}
                              className="min-h-10 rounded-lg border border-sky-300 bg-white px-3 text-xs font-medium text-sky-900 hover:bg-sky-50 disabled:opacity-60"
                            >
                              {reenableConnectionMutation.isPending ? 'Re-enabling…' : 'Re-enable'}
                            </button>
                          </>
                        )}
                      </div>
                    ) : null}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

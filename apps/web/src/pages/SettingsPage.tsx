import { useEffect, useRef, useState, type FormEvent, type MutableRefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, RefreshCw } from 'lucide-react';
import {
  EventTypeSchema,
  type AgentConnection,
  type EventType,
  type Subscription,
  type User,
  type UserRole,
  type WebhookAuthType,
} from '@agent-kanban/shared';
import {
  createAgentConnection,
  createHouseholdUser,
  createSubscription,
  deleteSubscription,
  fetchAgentConnections,
  fetchHouseholdUsers,
  fetchSubscriptions,
  fetchTags,
  isApiError,
  renameTag,
  revokeAgentConnection,
  rotateAgentConnection,
  updateAgentConnection,
  updateSubscription,
} from '../lib/api.js';
import { Select } from '../components/Select.js';
import { PushNotificationsSection } from '../components/PushNotificationsSection.js';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import { useAppAuth } from '../lib/auth.js';
import { formatActorLabel } from '../lib/format.js';
import { nextSettingsEscapeAction } from '../lib/settingsEscape.js';
import { isEditableTarget } from '../lib/shortcuts.js';
import {
  TAGS_QUERY_KEY,
  canonicalTagName,
  describeTagRenameResult,
  formatTagCountLabel,
} from '../lib/tagPicker.js';
import {
  connectionOwnerLabel,
  ownerConnectionChoices,
  subscriptionOwnerValue,
} from '../lib/webhookOwner.js';

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tag-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

const EMPTY_USERS_MAP = new Map<string, User>();

const ALL_EVENT_TYPES: readonly EventType[] = EventTypeSchema.options;

function formatShortDate(iso: string): string {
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

function formatShortDateTime(iso: string): string {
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

function formatAuthTypeLabel(authType: WebhookAuthType): string {
  switch (authType) {
    case 'standard_webhooks':
      return 'Standard Webhooks';
    case 'bearer':
      return 'Bearer';
    case 'hmac':
      return 'HMAC';
  }
}

function getWebhookSecretHelpText(authType: WebhookAuthType): string {
  switch (authType) {
    case 'standard_webhooks':
      return 'Paste your whsec_... signing secret (at least 16 chars; encrypted with AES-256-GCM). Sends webhook-id, webhook-timestamp, and webhook-signature headers.';
    case 'bearer':
      return 'At least 16 characters; encrypted at rest with AES-256-GCM. Sent as Authorization: Bearer <token>.';
    case 'hmac':
      return 'At least 16 characters; encrypted at rest with AES-256-GCM. Sent as X-Agent-Kanban-Signature.';
  }
}

function AgentConnectionOwnerChoices({
  name,
  connections,
  value,
  onChange,
  includeConnectionId,
}: {
  name: string;
  connections: readonly AgentConnection[];
  value: string;
  onChange: (connectionId: string) => void;
  includeConnectionId: string | null;
}) {
  const choices = ownerConnectionChoices(connections, includeConnectionId);
  const knownIds = new Set(choices.map((connection) => connection.id));
  const showStoredFallback = value.length > 0 && !knownIds.has(value);

  return (
    <fieldset className="space-y-1.5">
      <legend className="text-xs font-medium text-slate-700">Agent connection</legend>
      <p className="text-xs text-slate-600">
        Owns this webhook. An @mention of this agent delivers card.commented here, even when that
        event is not selected.
      </p>
      {choices.length === 0 && !showStoredFallback ? (
        <p className="text-xs text-slate-500">No active agent connections yet.</p>
      ) : (
        <div className="flex flex-col gap-1">
          <label className="inline-flex min-h-10 items-center gap-2 text-xs text-slate-800">
            <input
              type="radio"
              name={name}
              value=""
              checked={value === ''}
              onChange={() => onChange('')}
              className="h-4 w-4 accent-sky-700"
            />
            <span>None</span>
          </label>
          {choices.map((connection) => {
            const inputId = `${name}-${connection.id}`;
            return (
              <label
                key={connection.id}
                htmlFor={inputId}
                className="inline-flex min-h-10 items-center gap-2 text-xs text-slate-800"
              >
                <input
                  id={inputId}
                  type="radio"
                  name={name}
                  value={connection.id}
                  checked={value === connection.id}
                  onChange={() => onChange(connection.id)}
                  className="h-4 w-4 accent-sky-700"
                />
                <span>{connectionOwnerLabel(connection)}</span>
              </label>
            );
          })}
          {showStoredFallback ? (
            <label className="inline-flex min-h-10 items-center gap-2 text-xs text-slate-800">
              <input
                type="radio"
                name={name}
                value={value}
                checked
                onChange={() => onChange(value)}
                className="h-4 w-4 accent-sky-700"
              />
              <span>{value}</span>
            </label>
          ) : null}
        </div>
      )}
    </fieldset>
  );
}

export function SettingsPage({
  user,
  embedded = false,
  onClose,
  escapeHandlerRef,
}: {
  user: User;
  embedded?: boolean;
  onClose?: () => void;
  escapeHandlerRef?: MutableRefObject<((target: EventTarget | null) => boolean) | null>;
}) {
  const { getAccessToken, signOut } = useAppAuth();
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const queryClient = useQueryClient();
  const headingRef = useRef<HTMLHeadingElement>(null);

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  const connectionsQuery = useQuery({
    queryKey: ['agent-connections', user.id],
    queryFn: ({ signal }) => fetchAgentConnections(getAccessToken, signal),
  });

  const subscriptionsQuery = useQuery({
    queryKey: ['subscriptions', user.id],
    queryFn: ({ signal }) => fetchSubscriptions(getAccessToken, signal),
  });

  const tagsQuery = useQuery({
    queryKey: TAGS_QUERY_KEY,
    queryFn: ({ signal }) => fetchTags(getAccessToken, signal),
  });

  // Add household member form (admin only)
  const [memberName, setMemberName] = useState('');
  const [memberEmail, setMemberEmail] = useState('');
  const [memberHandle, setMemberHandle] = useState('');
  const [memberRole, setMemberRole] = useState<UserRole>('member');
  const [memberError, setMemberError] = useState<string | null>(null);
  const [memberSaved, setMemberSaved] = useState<string | null>(null);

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

  // Copy-once key reveal modal
  const revealDialogRef = useRef<HTMLDialogElement>(null);
  const revealInCancelRef = useRef(false);
  const [revealedKeyInfo, setRevealedKeyInfo] = useState<{
    platform: string;
    apiKey: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  // Webhook subscriptions state
  const [showWebhookForm, setShowWebhookForm] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookAuthType, setWebhookAuthType] = useState<WebhookAuthType>('hmac');
  const [webhookSecret, setWebhookSecret] = useState('');
  const [webhookTagsInput, setWebhookTagsInput] = useState('');
  const [selectedEventTypes, setSelectedEventTypes] = useState<EventType[]>(['card.created']);
  const [selectedMentionedConnectionIds, setSelectedMentionedConnectionIds] = useState<string[]>(
    [],
  );
  const [webhookConnectionId, setWebhookConnectionId] = useState('');
  const [ownerDrafts, setOwnerDrafts] = useState<Record<string, string>>({});
  const [ownerSavedSubId, setOwnerSavedSubId] = useState<string | null>(null);
  const [webhookError, setWebhookError] = useState<string | null>(null);
  const [confirmDeleteSubId, setConfirmDeleteSubId] = useState<string | null>(null);
  const [tagAction, setTagAction] = useState<
    { mode: 'rename'; tag: string } | { mode: 'remove'; tag: string } | null
  >(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [tagStatus, setTagStatus] = useState<string | null>(null);
  const [tagError, setTagError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = revealDialogRef.current;
    if (!dialog) {
      return;
    }
    if (revealedKeyInfo === null) {
      if (!dialog.open) {
        revealInCancelRef.current = false;
        return;
      }
      const closeRevealDialog = () => {
        revealInCancelRef.current = false;
        if (dialog.open) {
          dialog.close();
        }
        headingRef.current?.focus({ preventScroll: true });
      };
      if (revealInCancelRef.current) {
        // Defer close past Escape's cancel event so Chromium does not navigate to about:blank.
        const frame = window.requestAnimationFrame(closeRevealDialog);
        return () => window.cancelAnimationFrame(frame);
      }
      closeRevealDialog();
      return;
    }
    const stopEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      event.preventDefault();
    };
    dialog.addEventListener('keydown', stopEscape, true);
    if (!dialog.open) {
      dialog.showModal();
    }
    return () => {
      dialog.removeEventListener('keydown', stopEscape, true);
    };
  }, [revealedKeyInfo]);

  useEffect(() => {
    if (!escapeHandlerRef) {
      return;
    }
    escapeHandlerRef.current = (target: EventTarget | null) => {
      const activeTarget = target ?? document.activeElement;
      const action = nextSettingsEscapeAction({
        revealedKeyOpen: revealedKeyInfo !== null,
        editingConnection: editingConnection !== null,
        tagActionOpen: tagAction !== null,
        webhookFormOpen: showWebhookForm,
        confirmConnectionAction: confirmAction !== null,
        confirmDeleteWebhook: confirmDeleteSubId !== null,
        confirmSignOut,
        editableTargetFocused: isEditableTarget(activeTarget),
      });
      switch (action) {
        case 'close-reveal-dialog':
          setRevealedKeyInfo(null);
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-edit-connection':
          setEditingConnection(null);
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-tag-action':
          setTagAction(null);
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'close-webhook-form':
          setShowWebhookForm(false);
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-confirm-connection':
          setConfirmAction(null);
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-confirm-webhook':
          setConfirmDeleteSubId(null);
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-confirm-signout':
          setConfirmSignOut(false);
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'blur-input':
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'close-settings':
          return false;
      }
    };
    return () => {
      escapeHandlerRef.current = null;
    };
  }, [
    confirmAction,
    confirmDeleteSubId,
    confirmSignOut,
    editingConnection,
    escapeHandlerRef,
    revealedKeyInfo,
    showWebhookForm,
    tagAction,
  ]);

  const addMemberMutation = useMutation({
    mutationFn: () =>
      createHouseholdUser(getAccessToken, {
        displayName: memberName.trim(),
        email: memberEmail.trim(),
        handle: memberHandle.trim(),
        role: memberRole,
      }),
    onSuccess: (created) => {
      setMemberName('');
      setMemberEmail('');
      setMemberHandle('');
      setMemberRole('member');
      setMemberError(null);
      setMemberSaved(`Added ${created.displayName} (@${created.handle}).`);
      void queryClient.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (err) => {
      setMemberSaved(null);
      setMemberError(isApiError(err) ? err.message : 'Unable to add household member.');
    },
  });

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
      setCopied(false);
      setRevealedKeyInfo({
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
      setCopied(false);
      setRevealedKeyInfo({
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

  const revokeConnectionMutation = useMutation({
    mutationFn: (connectionId: string) => revokeAgentConnection(getAccessToken, connectionId),
    onSuccess: () => {
      setConfirmAction(null);
      setConnectionError(null);
      void queryClient.invalidateQueries({ queryKey: ['agent-connections', user.id] });
    },
    onError: (err) => {
      setConfirmAction(null);
      setConnectionError(isApiError(err) ? err.message : 'Unable to revoke API key.');
    },
  });

  const createSubscriptionMutation = useMutation({
    mutationFn: (payload: {
      webhookUrl: string;
      authType: WebhookAuthType;
      secret: string;
      tags: string[];
      eventTypes: EventType[];
      mentionedConnectionIds: string[];
      connectionId: string | null;
    }) =>
      createSubscription(getAccessToken, {
        ...(payload.connectionId !== null ? { connectionId: payload.connectionId } : {}),
        webhookUrl: payload.webhookUrl,
        authType: payload.authType,
        secret: payload.secret,
        filters: {
          eventTypes: payload.eventTypes,
          ...(payload.tags.length > 0 ? { tags: payload.tags } : {}),
          ...(payload.mentionedConnectionIds.length > 0
            ? { mentionedConnectionIds: payload.mentionedConnectionIds }
            : {}),
        },
        active: true,
      }),
    onSuccess: () => {
      setWebhookUrl('');
      setWebhookSecret('');
      setWebhookTagsInput('');
      setWebhookAuthType('hmac');
      setSelectedEventTypes(['card.created']);
      setSelectedMentionedConnectionIds([]);
      setWebhookConnectionId('');
      setWebhookError(null);
      setShowWebhookForm(false);
      void queryClient.invalidateQueries({ queryKey: ['subscriptions', user.id] });
    },
    onError: (err) => {
      setWebhookError(isApiError(err) ? err.message : 'Unable to save webhook subscription.');
    },
  });

  const toggleSubscriptionMutation = useMutation({
    mutationFn: (sub: Subscription) =>
      updateSubscription(getAccessToken, sub.id, { active: !sub.active }),
    onSuccess: () => {
      setWebhookError(null);
      void queryClient.invalidateQueries({ queryKey: ['subscriptions', user.id] });
    },
    onError: (err) => {
      setWebhookError(isApiError(err) ? err.message : 'Unable to update webhook status.');
    },
  });

  const setSubscriptionOwnerMutation = useMutation({
    mutationFn: (payload: { subscriptionId: string; connectionId: string | null }) =>
      updateSubscription(getAccessToken, payload.subscriptionId, {
        connectionId: payload.connectionId,
      }),
    onSuccess: (_subscription, variables) => {
      setWebhookError(null);
      setOwnerSavedSubId(variables.subscriptionId);
      setOwnerDrafts((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, variables.subscriptionId)) {
          return prev;
        }
        const next = { ...prev };
        delete next[variables.subscriptionId];
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: ['subscriptions', user.id] });
    },
    onError: (err) => {
      setOwnerSavedSubId(null);
      setWebhookError(isApiError(err) ? err.message : 'Unable to save the agent connection.');
    },
  });

  const deleteSubscriptionMutation = useMutation({
    mutationFn: (subscriptionId: string) => deleteSubscription(getAccessToken, subscriptionId),
    onSuccess: () => {
      setConfirmDeleteSubId(null);
      setWebhookError(null);
      void queryClient.invalidateQueries({ queryKey: ['subscriptions', user.id] });
    },
    onError: (err) => {
      setConfirmDeleteSubId(null);
      setWebhookError(isApiError(err) ? err.message : 'Unable to delete webhook subscription.');
    },
  });

  const renameTagMutation = useMutation({
    mutationFn: (payload: { fromTag: string; toTag: string | null; destinationExisted: boolean }) =>
      renameTag(
        getAccessToken,
        { fromTag: payload.fromTag, toTag: payload.toTag },
        newIdempotencyKey(),
      ),
    onSuccess: async (result, variables) => {
      setTagError(null);
      setTagStatus(describeTagRenameResult(result, variables.destinationExisted));
      setTagAction(null);
      setRenameDraft('');
      await Promise.all([
        invalidateCardsAndTags(queryClient),
        queryClient.invalidateQueries({ queryKey: ['card'] }),
      ]);
    },
    onError: (err) => {
      setTagStatus(null);
      setTagError(isApiError(err) ? err.message : 'Unable to update that tag.');
    },
  });

  const handleRenameTag = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (tagAction?.mode !== 'rename') {
      return;
    }
    const next = canonicalTagName(renameDraft);
    if (!next) {
      setTagStatus(null);
      setTagError('Enter a tag name up to 50 characters.');
      return;
    }
    if (next === tagAction.tag) {
      setTagStatus(null);
      setTagError('Choose a different tag name.');
      return;
    }
    setTagError(null);
    renameTagMutation.mutate({
      fromTag: tagAction.tag,
      toTag: next,
      destinationExisted: (tagsQuery.data ?? []).some((item) => item.tag === next),
    });
  };

  const handleAddMember = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMemberError(null);
    setMemberSaved(null);
    addMemberMutation.mutate();
  };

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

  const handleToggleEventType = (eventType: EventType) => {
    setSelectedEventTypes((prev) =>
      prev.includes(eventType) ? prev.filter((item) => item !== eventType) : [...prev, eventType],
    );
  };

  const handleToggleMentionedConnection = (connectionId: string) => {
    setSelectedMentionedConnectionIds((prev) =>
      prev.includes(connectionId)
        ? prev.filter((item) => item !== connectionId)
        : [...prev, connectionId],
    );
  };

  const handleCreateSubscription = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selectedEventTypes.length === 0) {
      setWebhookError('Select at least one event type.');
      return;
    }
    const tags = webhookTagsInput
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
    setWebhookError(null);
    const mentionFilter = selectedEventTypes.includes('card.commented')
      ? selectedMentionedConnectionIds
      : [];
    createSubscriptionMutation.mutate({
      webhookUrl: webhookUrl.trim(),
      authType: webhookAuthType,
      secret: webhookSecret,
      tags,
      eventTypes: selectedEventTypes,
      mentionedConnectionIds: mentionFilter,
      connectionId: webhookConnectionId.length > 0 ? webhookConnectionId : null,
    });
  };

  const handleCopyKey = async () => {
    if (!revealedKeyInfo) {
      return;
    }
    try {
      await navigator.clipboard.writeText(revealedKeyInfo.apiKey);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const users = usersQuery.data ?? [];
  const connections = connectionsQuery.data ?? [];
  const subscriptions = subscriptionsQuery.data ?? [];
  const householdTags = tagsQuery.data ?? [];

  const content = (
    <section className="space-y-5">
      {embedded ? null : (
        <h1
          ref={headingRef}
          id="main-content"
          tabIndex={-1}
          className="text-2xl font-semibold tracking-tight"
        >
          Settings
        </h1>
      )}

      {/* Profile & Sign Out */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <h2 className="text-sm font-semibold tracking-wide text-slate-500 uppercase">
          Profile &amp; Session
        </h2>

        <dl className="mt-3 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs text-slate-500">Name</dt>
            <dd className="font-medium text-slate-900">{user.displayName}</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500">Handle</dt>
            <dd className="font-medium text-slate-900">@{user.handle}</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500">Email</dt>
            <dd className="font-medium break-all text-slate-900">{user.email}</dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500">Role</dt>
            <dd className="font-medium text-slate-900 capitalize">{user.role}</dd>
          </div>
        </dl>
      </div>

      {/* Household Roster */}
      <section
        aria-labelledby="roster-heading"
        className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <h2
          id="roster-heading"
          className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
        >
          Household Roster ({users.length})
        </h2>

        {usersQuery.isPending ? (
          <p className="text-xs text-slate-500">Loading household members…</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {users.map((member) => (
              <li
                key={member.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
              >
                <div className="min-w-0">
                  <p className="font-medium text-slate-900">
                    {member.displayName}{' '}
                    <span className="text-xs font-normal text-slate-500">@{member.handle}</span>
                  </p>
                  <p className="truncate text-xs text-slate-500">{member.email}</p>
                </div>
                <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700 capitalize">
                  {member.role}
                </span>
              </li>
            ))}
          </ul>
        )}

        {user.role === 'admin' ? (
          <form onSubmit={handleAddMember} className="space-y-3 border-t border-slate-100 pt-4">
            <h3 className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
              Add household member
            </h3>

            {memberError ? (
              <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
                {memberError}
              </p>
            ) : null}
            {memberSaved ? (
              <p
                role="status"
                className="rounded-xl bg-emerald-50 px-3 py-2 text-xs text-emerald-900"
              >
                {memberSaved}
              </p>
            ) : null}

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <label htmlFor="member-name" className="block text-xs font-medium text-slate-700">
                  Display name
                </label>
                <input
                  id="member-name"
                  type="text"
                  required
                  value={memberName}
                  onChange={(event) => setMemberName(event.target.value)}
                  placeholder="Taylor Rivera"
                  className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
                />
              </div>
              <div>
                <label htmlFor="member-email" className="block text-xs font-medium text-slate-700">
                  Email
                </label>
                <input
                  id="member-email"
                  type="email"
                  required
                  value={memberEmail}
                  onChange={(event) => setMemberEmail(event.target.value)}
                  placeholder="taylor@example.test"
                  className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
                />
              </div>
              <div>
                <label htmlFor="member-handle" className="block text-xs font-medium text-slate-700">
                  Handle
                </label>
                <input
                  id="member-handle"
                  type="text"
                  required
                  value={memberHandle}
                  onChange={(event) => setMemberHandle(event.target.value)}
                  placeholder="taylor"
                  className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
                />
              </div>
              <div>
                <label htmlFor="member-role" className="block text-xs font-medium text-slate-700">
                  Role
                </label>
                <Select
                  id="member-role"
                  value={memberRole}
                  onChange={(event) => setMemberRole(event.target.value as UserRole)}
                  wrapperClassName="mt-1 w-full"
                >
                  <option value="member">Member</option>
                  <option value="admin">Admin</option>
                </Select>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={addMemberMutation.isPending}
                className="min-h-11 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
              >
                {addMemberMutation.isPending ? 'Adding…' : 'Add member'}
              </button>
            </div>
          </form>
        ) : null}
      </section>

      <section
        aria-labelledby="tags-heading"
        className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <div>
          <h2
            id="tags-heading"
            className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
          >
            Tags
          </h2>
          <p className="mt-1 text-xs text-slate-600">
            Rename, merge, or remove a tag on every card or note you can see.
          </p>
        </div>

        {tagError ? (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {tagError}
          </p>
        ) : null}
        {tagStatus ? (
          <p
            role="status"
            className="rounded-xl bg-emerald-50 px-3 py-2 text-xs break-words text-emerald-900"
          >
            {tagStatus}
          </p>
        ) : null}

        {tagsQuery.isPending ? (
          <p className="text-xs text-slate-500">Loading tags…</p>
        ) : tagsQuery.isError ? (
          <p role="alert" className="text-xs text-rose-800">
            Unable to load tags.
          </p>
        ) : householdTags.length === 0 ? (
          <p className="text-xs text-slate-500">
            No tags yet. Tags show up here after they are added to a card or a note.
          </p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {householdTags.map((summary) => {
              const isRenaming = tagAction?.mode === 'rename' && tagAction.tag === summary.tag;
              const isRemoving = tagAction?.mode === 'remove' && tagAction.tag === summary.tag;
              return (
                <li key={summary.tag} className="space-y-2 py-3">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium break-all text-slate-900">#{summary.tag}</p>
                      <p className="text-xs text-slate-500 tabular-nums">
                        {formatTagCountLabel(summary)}
                      </p>
                    </div>
                    {!isRenaming && !isRemoving ? (
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setTagAction({ mode: 'rename', tag: summary.tag });
                            setRenameDraft('');
                            setTagError(null);
                          }}
                          className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-100"
                        >
                          Rename / Merge
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setTagAction({ mode: 'remove', tag: summary.tag });
                            setTagError(null);
                          }}
                          className="min-h-10 rounded-lg border border-rose-200 bg-white px-3 text-xs font-medium text-rose-700 hover:bg-rose-50"
                        >
                          Remove
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {isRenaming ? (
                    <form onSubmit={handleRenameTag} className="space-y-2">
                      <div>
                        <label
                          htmlFor="rename-tag-input"
                          className="block text-xs font-medium text-slate-700"
                        >
                          New tag name
                        </label>
                        <input
                          id="rename-tag-input"
                          type="text"
                          required
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={renameDraft}
                          onChange={(event) => setRenameDraft(event.target.value)}
                          placeholder="shopping"
                          className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
                        />
                      </div>
                      <p className="text-xs text-slate-500">
                        Renames #{summary.tag} on every visible card. If the new name already
                        exists, those cards are merged into it.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="submit"
                          disabled={renameTagMutation.isPending}
                          className="min-h-10 rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
                        >
                          {renameTagMutation.isPending ? 'Saving…' : 'Confirm rename'}
                        </button>
                        <button
                          type="button"
                          disabled={renameTagMutation.isPending}
                          onClick={() => setTagAction(null)}
                          className="min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : null}

                  {isRemoving ? (
                    <div className="space-y-2">
                      <p className="text-xs break-words text-slate-700">
                        Remove #{summary.tag} from {summary.totalCount} visible{' '}
                        {summary.totalCount === 1 ? 'card' : 'cards'}?
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={renameTagMutation.isPending}
                          onClick={() =>
                            renameTagMutation.mutate({
                              fromTag: summary.tag,
                              toTag: null,
                              destinationExisted: false,
                            })
                          }
                          className="min-h-10 rounded-lg bg-rose-700 px-3 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-60"
                        >
                          {renameTagMutation.isPending ? 'Removing…' : 'Confirm remove'}
                        </button>
                        <button
                          type="button"
                          disabled={renameTagMutation.isPending}
                          onClick={() => setTagAction(null)}
                          className="min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Agent Connections (API Keys) */}
      <section
        aria-labelledby="agent-connections-heading"
        className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <div>
          <h2
            id="agent-connections-heading"
            className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
          >
            Agent Connections (API Keys)
          </h2>
          <p className="mt-1 text-xs text-slate-600">
            Keys inherit your card visibility. Set an optional default agent name on each
            connection, or override it per request via{' '}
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
                          <p className="font-semibold text-slate-900">{conn.platform}</p>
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
                          <p className="mt-0.5 text-xs text-slate-600">
                            <code className="rounded bg-slate-100 px-1.5 py-0.5">
                              {conn.keyPrefix ? `${conn.keyPrefix}…` : 'OAuth'}
                            </code>{' '}
                            · Created {formatShortDate(conn.createdAt)}
                            {conn.rotatedAt ? ` · Rotated ${formatShortDate(conn.rotatedAt)}` : ''}
                          </p>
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
                          {isConfirmingRotate ? (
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
                                Confirm revoke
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
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingConnection(null);
                                  setConfirmAction({ id: conn.id, kind: 'revoke' });
                                }}
                                className="min-h-10 rounded-lg border border-rose-200 bg-white px-3 text-xs font-medium text-rose-700 hover:bg-rose-50"
                              >
                                Revoke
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

      {/* Notifications */}
      <PushNotificationsSection getAccessToken={getAccessToken} />

      {/* Webhook Subscriptions */}
      <section
        aria-labelledby="webhooks-heading"
        className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2
              id="webhooks-heading"
              className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
            >
              Webhook Subscriptions
            </h2>
            <p className="mt-1 text-xs text-slate-600">
              Filtered push notifications signed with Standard Webhooks (Grok), Bearer, or
              HMAC-SHA256. Agent actions never trigger webhooks.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-label="Refresh webhook subscriptions"
              disabled={subscriptionsQuery.isFetching}
              onClick={() => {
                void subscriptionsQuery.refetch();
              }}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
            >
              <RefreshCw
                aria-hidden="true"
                className={`h-3.5 w-3.5 ${subscriptionsQuery.isFetching ? 'animate-spin' : ''}`}
              />
              <span>Refresh</span>
            </button>
            <button
              type="button"
              aria-expanded={showWebhookForm}
              aria-controls="add-webhook-form"
              onClick={() => {
                setWebhookError(null);
                setShowWebhookForm((prev) => !prev);
              }}
              className="min-h-11 shrink-0 rounded-xl border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              {showWebhookForm ? 'Cancel' : 'Add webhook'}
            </button>
          </div>
        </div>

        {webhookError ? (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {webhookError}
          </p>
        ) : null}

        {showWebhookForm ? (
          <form
            id="add-webhook-form"
            aria-labelledby="add-webhook-heading"
            onSubmit={handleCreateSubscription}
            className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4"
          >
            <h3
              id="add-webhook-heading"
              className="text-xs font-semibold tracking-wide text-slate-700 uppercase"
            >
              New webhook subscription
            </h3>

            <div>
              <label htmlFor="webhook-url" className="block text-xs font-medium text-slate-700">
                Webhook URL
              </label>
              <input
                id="webhook-url"
                name="webhookUrl"
                type="url"
                required
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="https://hooks.example.test/kanban"
                value={webhookUrl}
                onChange={(event) => setWebhookUrl(event.target.value)}
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
              />
            </div>

            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-slate-700">Auth type</legend>
              <div className="flex flex-wrap gap-4 pt-0.5">
                <label className="inline-flex min-h-10 items-center gap-2 text-xs font-medium text-slate-800">
                  <input
                    type="radio"
                    name="webhookAuthType"
                    value="standard_webhooks"
                    checked={webhookAuthType === 'standard_webhooks'}
                    onChange={() => setWebhookAuthType('standard_webhooks')}
                    className="h-4 w-4 accent-sky-700"
                  />
                  <span>Standard Webhooks (Grok)</span>
                </label>
                <label className="inline-flex min-h-10 items-center gap-2 text-xs font-medium text-slate-800">
                  <input
                    type="radio"
                    name="webhookAuthType"
                    value="hmac"
                    checked={webhookAuthType === 'hmac'}
                    onChange={() => setWebhookAuthType('hmac')}
                    className="h-4 w-4 accent-sky-700"
                  />
                  <span>HMAC-SHA256</span>
                </label>
                <label className="inline-flex min-h-10 items-center gap-2 text-xs font-medium text-slate-800">
                  <input
                    type="radio"
                    name="webhookAuthType"
                    value="bearer"
                    checked={webhookAuthType === 'bearer'}
                    onChange={() => setWebhookAuthType('bearer')}
                    className="h-4 w-4 accent-sky-700"
                  />
                  <span>Bearer token</span>
                </label>
              </div>
            </fieldset>

            <div>
              <label htmlFor="webhook-secret" className="block text-xs font-medium text-slate-700">
                Signing secret
              </label>
              <input
                id="webhook-secret"
                name="secret"
                type="password"
                required
                minLength={16}
                autoComplete="new-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-describedby="webhook-secret-help"
                value={webhookSecret}
                onChange={(event) => setWebhookSecret(event.target.value)}
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
              />
              <p id="webhook-secret-help" className="mt-1 text-xs text-slate-500">
                {getWebhookSecretHelpText(webhookAuthType)}
              </p>
            </div>

            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-slate-700">Event types</legend>
              <div className="grid grid-cols-1 gap-1.5 pt-0.5 sm:grid-cols-2">
                {ALL_EVENT_TYPES.map((eventType) => {
                  const checkboxId = `evt-${eventType}`;
                  return (
                    <div key={eventType} className="flex min-h-10 items-center gap-2">
                      <input
                        id={checkboxId}
                        type="checkbox"
                        name="eventTypes"
                        value={eventType}
                        checked={selectedEventTypes.includes(eventType)}
                        onChange={() => handleToggleEventType(eventType)}
                        className="h-4 w-4 accent-sky-700"
                      />
                      <label htmlFor={checkboxId} className="font-mono text-xs text-slate-800">
                        {eventType}
                      </label>
                    </div>
                  );
                })}
              </div>
            </fieldset>

            <AgentConnectionOwnerChoices
              name="webhook-owner-new"
              connections={connections}
              value={webhookConnectionId}
              includeConnectionId={webhookConnectionId.length > 0 ? webhookConnectionId : null}
              onChange={setWebhookConnectionId}
            />

            <div>
              <label htmlFor="webhook-tags" className="block text-xs font-medium text-slate-700">
                Tags (optional, comma-separated)
              </label>
              <input
                id="webhook-tags"
                name="tags"
                type="text"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder="groceries, home"
                value={webhookTagsInput}
                onChange={(event) => setWebhookTagsInput(event.target.value)}
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-base sm:text-sm"
              />
            </div>

            {selectedEventTypes.includes('card.commented') ? (
              <fieldset className="space-y-1.5">
                <legend className="text-xs font-medium text-slate-700">
                  Only when these agents are mentioned
                </legend>
                <p className="text-xs text-slate-600">
                  Other selected event types will not be delivered while this filter is set.
                </p>
                {connections.filter((connection) => !connection.revoked).length === 0 ? (
                  <p className="text-xs text-slate-500">No active agent connections to filter.</p>
                ) : (
                  <div className="flex flex-col gap-1">
                    {connections
                      .filter((connection) => !connection.revoked)
                      .map((connection) => {
                        const checkboxId = `mention-connection-${connection.id}`;
                        const label = connection.handle
                          ? `@${connection.handle}`
                          : connection.platform;
                        return (
                          <label
                            key={connection.id}
                            htmlFor={checkboxId}
                            className="inline-flex min-h-10 items-center gap-2 text-xs text-slate-800"
                          >
                            <input
                              id={checkboxId}
                              type="checkbox"
                              checked={selectedMentionedConnectionIds.includes(connection.id)}
                              onChange={() => handleToggleMentionedConnection(connection.id)}
                              className="h-4 w-4 accent-sky-700"
                            />
                            <span>
                              {label}
                              {connection.handle ? ` · ${connection.platform}` : ''}
                            </span>
                          </label>
                        );
                      })}
                  </div>
                )}
              </fieldset>
            ) : null}

            <div className="flex justify-end pt-1">
              <button
                type="submit"
                disabled={createSubscriptionMutation.isPending}
                className="min-h-11 rounded-xl bg-sky-700 px-4 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-60"
              >
                {createSubscriptionMutation.isPending ? 'Saving…' : 'Save webhook'}
              </button>
            </div>
          </form>
        ) : null}

        {subscriptionsQuery.isPending ? (
          <p className="text-xs text-slate-500">Loading webhook subscriptions…</p>
        ) : subscriptions.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-200 p-4 text-xs text-slate-500">
            No webhook subscriptions configured yet.
          </p>
        ) : (
          <ul className="space-y-2.5">
            {subscriptions.map((sub) => {
              const isConfirmingDelete = confirmDeleteSubId === sub.id;
              const ownerConnection = sub.connectionId
                ? connections.find((connection) => connection.id === sub.connectionId)
                : undefined;
              const ownerLabel = ownerConnection
                ? connectionOwnerLabel(ownerConnection)
                : sub.connectionId;

              return (
                <li
                  key={sub.id}
                  className="space-y-2.5 rounded-xl border border-slate-200 p-3.5 text-sm"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="font-mono text-xs font-semibold break-all text-slate-900">
                        {sub.webhookUrl}
                      </p>
                      <p className="mt-1 text-xs text-slate-600">
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-700">
                          {formatAuthTypeLabel(sub.authType)}
                        </span>{' '}
                        · Created {formatShortDate(sub.createdAt)}
                      </p>
                      {sub.lastDelivery ? (
                        <p
                          className={[
                            'mt-1.5 rounded-lg px-2 py-1 text-xs break-words',
                            sub.lastDelivery.status === 'succeeded'
                              ? 'bg-emerald-50 text-emerald-900'
                              : sub.lastDelivery.status === 'pending'
                                ? 'bg-amber-50 text-amber-900'
                                : 'bg-rose-50 text-rose-900',
                          ].join(' ')}
                        >
                          {sub.lastDelivery.status === 'succeeded' ? (
                            <>
                              Last delivery: Succeeded
                              {sub.lastDelivery.lastAttemptAt
                                ? ` · ${formatShortDateTime(sub.lastDelivery.lastAttemptAt)}`
                                : ''}
                            </>
                          ) : sub.lastDelivery.status === 'pending' ? (
                            <>
                              Last delivery: Retrying (attempt {sub.lastDelivery.attemptCount})
                              {sub.lastDelivery.lastError ? ` · ${sub.lastDelivery.lastError}` : ''}
                              {sub.lastDelivery.nextAttemptAt
                                ? ` · Next retry ${formatShortDateTime(sub.lastDelivery.nextAttemptAt)}`
                                : ''}
                            </>
                          ) : (
                            <>
                              Last delivery: Failed ({sub.lastDelivery.attemptCount} attempts)
                              {sub.lastDelivery.lastError ? ` · ${sub.lastDelivery.lastError}` : ''}
                            </>
                          )}
                        </p>
                      ) : null}
                    </div>

                    <span
                      className={[
                        'shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold',
                        sub.active
                          ? 'bg-emerald-100 text-emerald-900'
                          : 'bg-slate-200 text-slate-700',
                      ].join(' ')}
                    >
                      {sub.active ? 'Active' : 'Paused'}
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-1.5">
                    {sub.filters.eventTypes.map((evt) => (
                      <span
                        key={evt}
                        className="rounded-full bg-sky-50 px-2 py-0.5 font-mono text-[11px] font-medium text-sky-900"
                      >
                        {evt}
                      </span>
                    ))}
                    {sub.filters.tags?.map((tag) => (
                      <span
                        key={`tag-${tag}`}
                        className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900"
                      >
                        tag: {tag}
                      </span>
                    ))}
                    {sub.filters.statuses?.map((status) => (
                      <span
                        key={`status-${status}`}
                        className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                      >
                        status: {status}
                      </span>
                    ))}
                    {sub.filters.mentionedConnectionIds?.map((connectionId) => {
                      const mentioned = connections.find(
                        (connection) => connection.id === connectionId,
                      );
                      const label = mentioned?.handle
                        ? `@${mentioned.handle}`
                        : (mentioned?.platform ?? connectionId);
                      return (
                        <span
                          key={`agent-${connectionId}`}
                          className="rounded-full bg-violet-50 px-2 py-0.5 text-[11px] font-medium text-violet-900"
                        >
                          {label}
                        </span>
                      );
                    })}
                    {ownerLabel ? (
                      <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-900">
                        {ownerLabel}
                      </span>
                    ) : null}
                  </div>

                  <AgentConnectionOwnerChoices
                    name={`webhook-owner-${sub.id}`}
                    connections={connections}
                    value={subscriptionOwnerValue(sub.connectionId, ownerDrafts, sub.id)}
                    includeConnectionId={sub.connectionId}
                    onChange={(connectionId) => {
                      setOwnerSavedSubId((current) => (current === sub.id ? null : current));
                      setOwnerDrafts((prev) => ({ ...prev, [sub.id]: connectionId }));
                    }}
                  />

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={
                        setSubscriptionOwnerMutation.isPending &&
                        setSubscriptionOwnerMutation.variables?.subscriptionId === sub.id
                      }
                      onClick={() => {
                        const selected = subscriptionOwnerValue(
                          sub.connectionId,
                          ownerDrafts,
                          sub.id,
                        );
                        setSubscriptionOwnerMutation.mutate({
                          subscriptionId: sub.id,
                          connectionId: selected.length > 0 ? selected : null,
                        });
                      }}
                      className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-60"
                    >
                      {setSubscriptionOwnerMutation.isPending &&
                      setSubscriptionOwnerMutation.variables?.subscriptionId === sub.id
                        ? 'Saving…'
                        : 'Save connection'}
                    </button>
                    {ownerSavedSubId === sub.id ? (
                      <p role="status" className="text-xs text-emerald-800">
                        Saved.
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={toggleSubscriptionMutation.isPending}
                      onClick={() => toggleSubscriptionMutation.mutate(sub)}
                      className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-100"
                    >
                      {sub.active ? 'Pause' : 'Enable'}
                    </button>

                    {isConfirmingDelete ? (
                      <>
                        <button
                          type="button"
                          disabled={deleteSubscriptionMutation.isPending}
                          onClick={() => deleteSubscriptionMutation.mutate(sub.id)}
                          className="min-h-10 rounded-lg bg-rose-700 px-3 text-xs font-semibold text-white hover:bg-rose-800"
                        >
                          Confirm delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteSubId(null)}
                          className="min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteSubId(sub.id)}
                        className="min-h-10 rounded-lg border border-rose-200 bg-white px-3 text-xs font-medium text-rose-700 hover:bg-rose-50"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section
        aria-labelledby="sign-out-heading"
        className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <h2
          id="sign-out-heading"
          className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
        >
          Sign out
        </h2>
        {confirmSignOut ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <p className="mr-auto text-sm text-slate-700">Sign out of this device?</p>
            <button
              type="button"
              onClick={() => {
                void signOut();
              }}
              className="min-h-11 rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
            >
              Confirm sign out
            </button>
            <button
              type="button"
              onClick={() => setConfirmSignOut(false)}
              className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100"
            >
              Cancel
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmSignOut(true)}
            className="mt-3 min-h-11 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-100"
          >
            Sign out
          </button>
        )}
      </section>

      {/* Copy-once API key reveal dialog */}
      <dialog
        ref={revealDialogRef}
        aria-labelledby="api-key-reveal-title"
        onCancel={(event) => {
          event.preventDefault();
          event.stopPropagation();
          revealInCancelRef.current = true;
          setRevealedKeyInfo(null);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          setRevealedKeyInfo(null);
        }}
        onClose={(event) => {
          event.stopPropagation();
          if (revealDialogRef.current) {
            revealDialogRef.current.returnValue = '';
          }
          setRevealedKeyInfo(null);
        }}
        className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-slate-200 bg-white p-5 text-slate-900 shadow-xl"
      >
        {revealedKeyInfo ? (
          <div className="space-y-4">
            <h1 id="api-key-reveal-title" className="text-lg font-semibold text-slate-900">
              API key for {revealedKeyInfo.platform}
            </h1>
            <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
              Copy this API key now. For security, it will never be shown again after you close this
              dialog.
            </p>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
              <code
                data-testid="revealed-api-key"
                className="block font-mono text-xs break-all text-slate-900"
              >
                {revealedKeyInfo.apiKey}
              </code>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  void handleCopyKey();
                }}
                className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 hover:bg-slate-100"
              >
                {copied ? 'Copied' : 'Copy key'}
              </button>
              <button
                type="button"
                autoFocus
                onClick={() => setRevealedKeyInfo(null)}
                className="min-h-11 rounded-xl bg-slate-900 px-5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Done
              </button>
            </div>
          </div>
        ) : null}
      </dialog>
    </section>
  );

  if (!embedded) {
    return content;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-4">
        <h1
          ref={headingRef}
          id="settings-dialog-title"
          tabIndex={-1}
          className="text-xl font-semibold tracking-tight text-slate-900"
        >
          Settings
        </h1>
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 shrink-0 rounded-xl border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-100"
          >
            Close
          </button>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-5">{content}</div>
    </div>
  );
}

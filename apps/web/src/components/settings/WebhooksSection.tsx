import { useEffect, useState, type FormEvent, type MutableRefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import {
  EventTypeSchema,
  type AgentConnection,
  type EventType,
  type Subscription,
  type User,
  type WebhookAuthType,
} from '@agent-kanban/shared';
import {
  createSubscription,
  deleteSubscription,
  fetchSubscriptions,
  isApiError,
  updateSubscription,
} from '../../lib/api.js';
import { useAppAuth } from '../../lib/auth.js';
import { connectionOwnerLabel, subscriptionOwnerValue } from '../../lib/webhookOwner.js';
import { AgentConnectionOwnerChoices } from './AgentConnectionOwnerChoices.js';
import {
  formatAuthTypeLabel,
  formatShortDate,
  formatShortDateTime,
  getWebhookSecretHelpText,
  type SettingsEscapeControls,
} from './settingsShared.js';

const ALL_EVENT_TYPES: readonly EventType[] = EventTypeSchema.options;

export function WebhooksSection({
  user,
  connections,
  escapeControlsRef,
}: {
  user: User;
  connections: readonly AgentConnection[];
  escapeControlsRef: MutableRefObject<SettingsEscapeControls>;
}) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();

  const subscriptionsQuery = useQuery({
    queryKey: ['subscriptions', user.id],
    queryFn: ({ signal }) => fetchSubscriptions(getAccessToken, signal),
  });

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

  useEffect(() => {
    const controls = escapeControlsRef.current;
    controls.webhookFormOpen = {
      isOpen: () => showWebhookForm,
      cancel: () => setShowWebhookForm(false),
    };
    controls.confirmDeleteWebhook = {
      isOpen: () => confirmDeleteSubId !== null,
      cancel: () => setConfirmDeleteSubId(null),
    };
    return () => {
      controls.webhookFormOpen = { isOpen: () => false, cancel: () => {} };
      controls.confirmDeleteWebhook = { isOpen: () => false, cancel: () => {} };
    };
  }, [confirmDeleteSubId, escapeControlsRef, showWebhookForm]);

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

  const subscriptions = subscriptionsQuery.data ?? [];

  // Webhook Subscriptions
  return (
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
  );
}

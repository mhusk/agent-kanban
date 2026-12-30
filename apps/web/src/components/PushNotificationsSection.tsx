import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, BellOff, Send } from 'lucide-react';
import { PUSH_CONFIG_QUERY_KEY } from '../hooks/usePushLifecycle.js';
import {
  fetchPushConfig,
  isApiError,
  sendTestPushNotification,
  type AccessTokenProvider,
} from '../lib/api.js';
import {
  describePushUiState,
  detectPushCapabilities,
  hasLocalPushSubscription,
  subscribeCurrentDevice,
  unsubscribeCurrentDevice,
  type PushCapabilities,
} from '../lib/pushClient.js';

export interface PushNotificationsSectionProps {
  getAccessToken: AccessTokenProvider;
  userId?: string;
}

export function PushNotificationsSection({
  getAccessToken,
  userId,
}: PushNotificationsSectionProps) {
  const queryClient = useQueryClient();
  const [capabilities, setCapabilities] = useState<PushCapabilities>(() =>
    detectPushCapabilities(),
  );
  const [hasLocalSubscription, setHasLocalSubscription] = useState(false);
  const [busyAction, setBusyAction] = useState<'enable' | 'test' | 'turn_off' | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const pushConfigQuery = useQuery({
    queryKey: PUSH_CONFIG_QUERY_KEY,
    queryFn: ({ signal }) => fetchPushConfig(getAccessToken, signal),
    staleTime: 30_000,
  });

  useEffect(() => {
    let active = true;
    const refreshState = () => {
      setCapabilities(detectPushCapabilities());
      void hasLocalPushSubscription().then((present) => {
        if (active) {
          setHasLocalSubscription(present);
        }
      });
    };
    refreshState();
    document.addEventListener('visibilitychange', refreshState);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', refreshState);
    };
  }, [pushConfigQuery.dataUpdatedAt]);

  const configured = pushConfigQuery.data?.configured ?? false;
  const publicKey = pushConfigQuery.data?.publicKey ?? null;
  const subscriptionCount = pushConfigQuery.data?.subscriptionCount ?? 0;
  const unreadCount = pushConfigQuery.data?.unreadCount ?? 0;

  const copy = describePushUiState({
    configured,
    capabilities,
    hasLocalSubscription,
    subscriptionCount,
    unreadCount,
  });

  const handleEnable = () => {
    if (!publicKey || busyAction !== null) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyAction('enable');

    void subscribeCurrentDevice(publicKey, getAccessToken, userId)
      .then((result) => {
        setHasLocalSubscription(true);
        setCapabilities(detectPushCapabilities());
        void queryClient.invalidateQueries({ queryKey: PUSH_CONFIG_QUERY_KEY });
        if (result.testSent) {
          setStatusMessage('Notifications enabled and test alert sent.');
        } else {
          setStatusMessage(
            result.testError
              ? `Notifications enabled, but test alert failed: ${result.testError}`
              : 'Notifications enabled for this device.',
          );
        }
      })
      .catch((error: unknown) => {
        void hasLocalPushSubscription().then(setHasLocalSubscription);
        setCapabilities(detectPushCapabilities());
        void queryClient.invalidateQueries({ queryKey: PUSH_CONFIG_QUERY_KEY });
        const message = isApiError(error)
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Unable to enable notifications on this device.';
        setErrorMessage(message);
      })
      .finally(() => {
        setBusyAction(null);
      });
  };

  const handleSendTest = () => {
    if (busyAction !== null) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyAction('test');

    void sendTestPushNotification(getAccessToken)
      .then((result) => {
        void queryClient.invalidateQueries({ queryKey: PUSH_CONFIG_QUERY_KEY });
        if (result.sent > 0 && result.failed === 0) {
          setStatusMessage('Test notification sent.');
        } else if (result.sent > 0 && result.failed > 0) {
          setErrorMessage(
            `Delivered to ${result.sent} device(s), but ${result.failed} device(s) failed.`,
          );
        } else {
          setErrorMessage(
            'Could not deliver the test notification. Try turning notifications off and on again.',
          );
        }
      })
      .catch(async (error: unknown) => {
        if (isApiError(error) && error.code === 'NO_PUSH_SUBSCRIPTION' && publicKey) {
          try {
            const recovered = await subscribeCurrentDevice(publicKey, getAccessToken, userId);
            setHasLocalSubscription(true);
            setCapabilities(detectPushCapabilities());
            void queryClient.invalidateQueries({ queryKey: PUSH_CONFIG_QUERY_KEY });
            if (recovered.testSent) {
              setStatusMessage('Test notification sent.');
              return;
            }
          } catch (recoveryError: unknown) {
            setErrorMessage(
              isApiError(recoveryError)
                ? recoveryError.message
                : recoveryError instanceof Error
                  ? recoveryError.message
                  : 'Failed to re-register push subscription.',
            );
            return;
          }
        }
        const message = isApiError(error)
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Failed to send test notification.';
        setErrorMessage(message);
      })
      .finally(() => {
        setBusyAction(null);
      });
  };

  const handleTurnOff = () => {
    if (busyAction !== null) {
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setBusyAction('turn_off');

    void unsubscribeCurrentDevice(getAccessToken)
      .then(() => {
        setHasLocalSubscription(false);
        setCapabilities(detectPushCapabilities());
        void queryClient.invalidateQueries({ queryKey: PUSH_CONFIG_QUERY_KEY });
        setStatusMessage('Notifications turned off for this device.');
      })
      .catch((error: unknown) => {
        void hasLocalPushSubscription().then(setHasLocalSubscription);
        const message = isApiError(error)
          ? error.message
          : error instanceof Error
            ? error.message
            : 'Failed to turn off notifications.';
        setErrorMessage(message);
      })
      .finally(() => {
        setBusyAction(null);
      });
  };

  return (
    <section
      aria-labelledby="notifications-heading"
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              id="notifications-heading"
              className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
            >
              Notifications
            </h2>
            {!pushConfigQuery.isPending ? (
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  copy.state === 'granted'
                    ? 'bg-emerald-50 text-emerald-800'
                    : copy.state === 'denied'
                      ? 'bg-rose-50 text-rose-800'
                      : 'bg-slate-100 text-slate-700'
                }`}
              >
                {copy.statusLabel}
              </span>
            ) : null}
          </div>
          {pushConfigQuery.isPending ? (
            <p className="mt-1 text-xs text-slate-600">Checking notification status…</p>
          ) : pushConfigQuery.isError ? (
            <p role="alert" className="mt-1 text-xs text-rose-700">
              {pushConfigQuery.error instanceof Error
                ? pushConfigQuery.error.message
                : 'Unable to load notification settings.'}
            </p>
          ) : (
            <p className="mt-1 text-xs text-slate-600">{copy.description}</p>
          )}
        </div>
      </div>

      {!pushConfigQuery.isPending && !pushConfigQuery.isError ? (
        <>
          {copy.steps ? (
            <ol className="list-inside list-decimal space-y-1.5 rounded-xl bg-slate-50 px-3.5 py-3 text-xs text-slate-700">
              {copy.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          ) : null}

          {errorMessage ? (
            <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
              {errorMessage}
            </p>
          ) : null}

          {statusMessage ? (
            <p
              role="status"
              className="rounded-xl bg-emerald-50 px-3 py-2 text-xs text-emerald-800"
            >
              {statusMessage}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            {copy.primaryActionLabel ? (
              <button
                type="button"
                disabled={!publicKey || busyAction !== null}
                onClick={handleEnable}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-sky-700 px-4 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-60"
              >
                <Bell aria-hidden="true" className="h-4 w-4" />
                <span>{busyAction === 'enable' ? 'Enabling…' : copy.primaryActionLabel}</span>
              </button>
            ) : null}

            {copy.showTestButton ? (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={handleSendTest}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
              >
                <Send aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{busyAction === 'test' ? 'Sending…' : 'Send test notification'}</span>
              </button>
            ) : null}

            {copy.showTurnOffButton ? (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={handleTurnOff}
                className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
              >
                <BellOff aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{busyAction === 'turn_off' ? 'Turning off…' : 'Turn off'}</span>
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}

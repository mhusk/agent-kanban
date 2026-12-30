import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { User } from '@agent-kanban/shared';
import { fetchAgentConnections } from '../lib/api.js';
import { PushNotificationsSection } from '../components/PushNotificationsSection.js';
import { AgentConnectionsSection } from '../components/settings/AgentConnectionsSection.js';
import { ApiKeyRevealDialog } from '../components/settings/ApiKeyRevealDialog.js';
import { HouseholdMembersSection } from '../components/settings/HouseholdMembersSection.js';
import { TagManagerSection } from '../components/settings/TagManagerSection.js';
import { WebhooksSection } from '../components/settings/WebhooksSection.js';
import {
  createEmptyEscapeControls,
  type RevealedApiKeyInfo,
  type SettingsEscapeControls,
} from '../components/settings/settingsShared.js';
import { useAppAuth } from '../lib/auth.js';
import { nextSettingsEscapeAction } from '../lib/settingsEscape.js';
import { isEditableTarget } from '../lib/shortcuts.js';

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
  const [revealedKeyInfo, setRevealedKeyInfo] = useState<RevealedApiKeyInfo | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const escapeControlsRef = useRef<SettingsEscapeControls>(createEmptyEscapeControls());

  const connectionsQuery = useQuery({
    queryKey: ['agent-connections', user.id],
    queryFn: ({ signal }) => fetchAgentConnections(getAccessToken, signal),
  });

  useEffect(() => {
    if (!escapeHandlerRef) {
      return;
    }
    escapeHandlerRef.current = (target: EventTarget | null) => {
      const activeTarget = target ?? document.activeElement;
      const controls = escapeControlsRef.current;
      const action = nextSettingsEscapeAction({
        revealedKeyOpen: revealedKeyInfo !== null,
        editingConnection: controls.editingConnection.isOpen(),
        tagActionOpen: controls.tagActionOpen.isOpen(),
        webhookFormOpen: controls.webhookFormOpen.isOpen(),
        confirmConnectionAction: controls.confirmConnectionAction.isOpen(),
        confirmDeleteWebhook: controls.confirmDeleteWebhook.isOpen(),
        confirmSignOut,
        editableTargetFocused: isEditableTarget(activeTarget),
      });
      switch (action) {
        case 'close-reveal-dialog':
          setRevealedKeyInfo(null);
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-edit-connection':
          controls.editingConnection.cancel();
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-tag-action':
          controls.tagActionOpen.cancel();
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'close-webhook-form':
          controls.webhookFormOpen.cancel();
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-confirm-connection':
          controls.confirmConnectionAction.cancel();
          headingRef.current?.focus({ preventScroll: true });
          return true;
        case 'cancel-confirm-webhook':
          controls.confirmDeleteWebhook.cancel();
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
  }, [confirmSignOut, escapeHandlerRef, revealedKeyInfo]);

  const connections = connectionsQuery.data ?? [];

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

      <HouseholdMembersSection user={user} />

      <TagManagerSection escapeControlsRef={escapeControlsRef} />

      <AgentConnectionsSection
        user={user}
        connectionsQuery={connectionsQuery}
        onRevealKey={setRevealedKeyInfo}
        escapeControlsRef={escapeControlsRef}
        headingRef={headingRef}
      />

      {/* Notifications */}
      <PushNotificationsSection getAccessToken={getAccessToken} userId={user.id} />

      <WebhooksSection
        user={user}
        connections={connections}
        escapeControlsRef={escapeControlsRef}
      />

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

      <ApiKeyRevealDialog
        revealedKeyInfo={revealedKeyInfo}
        onClose={() => setRevealedKeyInfo(null)}
        headingRef={headingRef}
      />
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

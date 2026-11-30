export type SettingsEscapeAction =
  | 'close-reveal-dialog'
  | 'cancel-edit-connection'
  | 'cancel-tag-action'
  | 'close-webhook-form'
  | 'cancel-confirm-connection'
  | 'cancel-confirm-webhook'
  | 'cancel-confirm-signout'
  | 'blur-input'
  | 'close-settings';

export interface SettingsEscapeState {
  revealedKeyOpen: boolean;
  editingConnection: boolean;
  tagActionOpen: boolean;
  webhookFormOpen: boolean;
  confirmConnectionAction: boolean;
  confirmDeleteWebhook: boolean;
  confirmSignOut: boolean;
  editableTargetFocused: boolean;
}

export function nextSettingsEscapeAction(state: SettingsEscapeState): SettingsEscapeAction {
  if (state.revealedKeyOpen) {
    return 'close-reveal-dialog';
  }
  if (state.editingConnection) {
    return 'cancel-edit-connection';
  }
  if (state.tagActionOpen) {
    return 'cancel-tag-action';
  }
  if (state.webhookFormOpen) {
    return 'close-webhook-form';
  }
  if (state.confirmConnectionAction) {
    return 'cancel-confirm-connection';
  }
  if (state.confirmDeleteWebhook) {
    return 'cancel-confirm-webhook';
  }
  if (state.confirmSignOut) {
    return 'cancel-confirm-signout';
  }
  if (state.editableTargetFocused) {
    return 'blur-input';
  }
  return 'close-settings';
}

export function isPointOutsideRect(
  point: { x: number; y: number },
  rect: { left: number; right: number; top: number; bottom: number },
): boolean {
  return point.x < rect.left || point.x > rect.right || point.y < rect.top || point.y > rect.bottom;
}

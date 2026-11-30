import { describe, expect, it } from 'vitest';
import {
  isPointOutsideRect,
  nextSettingsEscapeAction,
  type SettingsEscapeState,
} from '../lib/settingsEscape.js';

const BASE_STATE: SettingsEscapeState = {
  revealedKeyOpen: false,
  editingConnection: false,
  tagActionOpen: false,
  webhookFormOpen: false,
  confirmConnectionAction: false,
  confirmDeleteWebhook: false,
  confirmSignOut: false,
  editableTargetFocused: false,
};

describe('nextSettingsEscapeAction', () => {
  it('closes settings when no nested state or focused input is active', () => {
    expect(nextSettingsEscapeAction(BASE_STATE)).toBe('close-settings');
  });

  it('prioritizes closing the revealed API key dialog above everything else', () => {
    expect(
      nextSettingsEscapeAction({
        ...BASE_STATE,
        revealedKeyOpen: true,
        editingConnection: true,
        tagActionOpen: true,
        webhookFormOpen: true,
        confirmConnectionAction: true,
        confirmDeleteWebhook: true,
        confirmSignOut: true,
        editableTargetFocused: true,
      }),
    ).toBe('close-reveal-dialog');
  });

  it('cancels editing an agent connection before tag, webhook, confirm, or input blur', () => {
    expect(
      nextSettingsEscapeAction({
        ...BASE_STATE,
        editingConnection: true,
        tagActionOpen: true,
        webhookFormOpen: true,
        confirmConnectionAction: true,
        confirmDeleteWebhook: true,
        confirmSignOut: true,
        editableTargetFocused: true,
      }),
    ).toBe('cancel-edit-connection');
  });

  it('cancels an open tag action before webhook, confirm, or input blur', () => {
    expect(
      nextSettingsEscapeAction({
        ...BASE_STATE,
        tagActionOpen: true,
        webhookFormOpen: true,
        confirmConnectionAction: true,
        confirmDeleteWebhook: true,
        confirmSignOut: true,
        editableTargetFocused: true,
      }),
    ).toBe('cancel-tag-action');
  });

  it('closes the webhook form before confirmations or input blur', () => {
    expect(
      nextSettingsEscapeAction({
        ...BASE_STATE,
        webhookFormOpen: true,
        confirmConnectionAction: true,
        confirmDeleteWebhook: true,
        confirmSignOut: true,
        editableTargetFocused: true,
      }),
    ).toBe('close-webhook-form');
  });

  it('cancels connection rotate/revoke confirmation before webhook delete, sign-out, or input blur', () => {
    expect(
      nextSettingsEscapeAction({
        ...BASE_STATE,
        confirmConnectionAction: true,
        confirmDeleteWebhook: true,
        confirmSignOut: true,
        editableTargetFocused: true,
      }),
    ).toBe('cancel-confirm-connection');
  });

  it('cancels webhook delete confirmation before sign-out or input blur', () => {
    expect(
      nextSettingsEscapeAction({
        ...BASE_STATE,
        confirmDeleteWebhook: true,
        confirmSignOut: true,
        editableTargetFocused: true,
      }),
    ).toBe('cancel-confirm-webhook');
  });

  it('cancels sign-out confirmation before input blur', () => {
    expect(
      nextSettingsEscapeAction({
        ...BASE_STATE,
        confirmSignOut: true,
        editableTargetFocused: true,
      }),
    ).toBe('cancel-confirm-signout');
  });

  it('blurs a focused editable target before closing settings', () => {
    expect(
      nextSettingsEscapeAction({
        ...BASE_STATE,
        editableTargetFocused: true,
      }),
    ).toBe('blur-input');
  });
});

describe('isPointOutsideRect', () => {
  const rect = { left: 100, right: 500, top: 50, bottom: 450 };

  it('returns false when point is strictly inside the rect', () => {
    expect(isPointOutsideRect({ x: 300, y: 250 }, rect)).toBe(false);
  });

  it('returns false when point is on any border edge', () => {
    expect(isPointOutsideRect({ x: 100, y: 250 }, rect)).toBe(false);
    expect(isPointOutsideRect({ x: 500, y: 250 }, rect)).toBe(false);
    expect(isPointOutsideRect({ x: 300, y: 50 }, rect)).toBe(false);
    expect(isPointOutsideRect({ x: 300, y: 450 }, rect)).toBe(false);
  });

  it('returns true when point is outside each of the four edges', () => {
    expect(isPointOutsideRect({ x: 99, y: 250 }, rect)).toBe(true);
    expect(isPointOutsideRect({ x: 501, y: 250 }, rect)).toBe(true);
    expect(isPointOutsideRect({ x: 300, y: 49 }, rect)).toBe(true);
    expect(isPointOutsideRect({ x: 300, y: 451 }, rect)).toBe(true);
  });
});

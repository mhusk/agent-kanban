export interface FieldSaveKeyState {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  isComposing: boolean;
}

export type FieldSaveAction = 'save' | 'post';
export type FieldSavePlatform = 'mac' | 'other';

export function isFieldSaveShortcut(state: FieldSaveKeyState): boolean {
  if (state.key !== 'Enter') {
    return false;
  }
  if (state.shiftKey || state.altKey || state.repeat || state.isComposing) {
    return false;
  }
  return state.metaKey || state.ctrlKey;
}

function modifierLabel(platform: FieldSavePlatform): string {
  switch (platform) {
    case 'mac':
      return '⌘↩';
    case 'other':
      return 'Ctrl+Enter';
    default: {
      const unreachable: never = platform;
      return unreachable;
    }
  }
}

function actionVerb(action: FieldSaveAction): string {
  switch (action) {
    case 'save':
      return 'save';
    case 'post':
      return 'post';
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

export function formatFieldSaveHint(action: FieldSaveAction, platform: FieldSavePlatform): string {
  return `${modifierLabel(platform)} to ${actionVerb(action)}`;
}

export function formatTitleSaveHint(platform: FieldSavePlatform): string {
  switch (platform) {
    case 'mac':
      return '↩ or ⌘↩ to save';
    case 'other':
      return 'Enter or Ctrl+Enter to save';
    default: {
      const unreachable: never = platform;
      return unreachable;
    }
  }
}

export function fieldSavePlatform(): FieldSavePlatform {
  if (typeof navigator === 'undefined') {
    return 'other';
  }
  const withAgent = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = withAgent.userAgentData?.platform ?? navigator.platform;
  return /mac/i.test(platform) ? 'mac' : 'other';
}

export function fieldSaveKeyStateFromEvent(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  nativeEvent: { isComposing?: boolean };
}): FieldSaveKeyState {
  return {
    key: event.key,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    repeat: event.repeat,
    isComposing: event.nativeEvent.isComposing === true,
  };
}

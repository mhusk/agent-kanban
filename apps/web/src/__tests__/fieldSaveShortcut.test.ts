import { describe, expect, it } from 'vitest';
import {
  formatFieldSaveHint,
  formatTitleSaveHint,
  isFieldSaveShortcut,
  type FieldSaveKeyState,
} from '../lib/fieldSaveShortcut.js';

function state(partial: Partial<FieldSaveKeyState> = {}): FieldSaveKeyState {
  return {
    key: 'Enter',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    ...partial,
  };
}

describe('isFieldSaveShortcut', () => {
  it('is true for Enter with Command or Control', () => {
    expect(isFieldSaveShortcut(state({ metaKey: true }))).toBe(true);
    expect(isFieldSaveShortcut(state({ ctrlKey: true }))).toBe(true);
  });

  it('is false for a plain Enter', () => {
    expect(isFieldSaveShortcut(state())).toBe(false);
  });

  it('is false when Shift, Alt, repeat, or IME composition is set', () => {
    expect(isFieldSaveShortcut(state({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isFieldSaveShortcut(state({ ctrlKey: true, altKey: true }))).toBe(false);
    expect(isFieldSaveShortcut(state({ metaKey: true, repeat: true }))).toBe(false);
    expect(isFieldSaveShortcut(state({ ctrlKey: true, isComposing: true }))).toBe(false);
  });

  it('is false for a different key', () => {
    expect(isFieldSaveShortcut(state({ key: 'k', metaKey: true }))).toBe(false);
  });
});

describe('save hints', () => {
  it('formats the field hint for save and post', () => {
    expect(formatFieldSaveHint('save', 'mac')).toBe('⌘↩ to save');
    expect(formatFieldSaveHint('post', 'mac')).toBe('⌘↩ to post');
    expect(formatFieldSaveHint('save', 'other')).toBe('Ctrl+Enter to save');
    expect(formatFieldSaveHint('post', 'other')).toBe('Ctrl+Enter to post');
  });

  it('formats the title hint with plain Return', () => {
    expect(formatTitleSaveHint('mac')).toBe('↩ or ⌘↩ to save');
    expect(formatTitleSaveHint('other')).toBe('Enter or Ctrl+Enter to save');
  });
});

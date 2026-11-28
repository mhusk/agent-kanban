import { describe, expect, it } from 'vitest';
import { parseDesktopViewPreference, resolveDesktopView } from '../hooks/useDesktopBoardMode.js';

describe('useDesktopBoardMode', () => {
  it('defaults to board and keeps an explicit list preference', () => {
    expect(parseDesktopViewPreference(null)).toBe('board');
    expect(parseDesktopViewPreference('board')).toBe('board');
    expect(parseDesktopViewPreference('list')).toBe('list');
    expect(parseDesktopViewPreference('kanban')).toBe('board');
  });

  it('forces list below the desktop breakpoint', () => {
    expect(resolveDesktopView(true, 'board')).toBe('board');
    expect(resolveDesktopView(true, 'list')).toBe('list');
    expect(resolveDesktopView(false, 'board')).toBe('list');
    expect(resolveDesktopView(false, 'list')).toBe('list');
  });
});

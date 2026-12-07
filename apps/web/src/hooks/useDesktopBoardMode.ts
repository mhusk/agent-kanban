import { useEffect, useState } from 'react';
import {
  DESKTOP_BOARD_MEDIA_QUERY,
  DESKTOP_VIEW_STORAGE_KEY,
  parseDesktopViewPreference,
  resolveDesktopView,
  type DesktopViewPreference,
} from '../lib/clientSurface.js';
import { isActivationTarget, isEditableTarget, isInsideOpenDialog } from '../lib/shortcuts.js';

export {
  DESKTOP_BOARD_MEDIA_QUERY,
  DESKTOP_VIEW_STORAGE_KEY,
  parseDesktopViewPreference,
  resolveDesktopView,
};
export type { DesktopViewPreference };

function readPreference(): DesktopViewPreference {
  if (typeof window === 'undefined') {
    return 'board';
  }
  return parseDesktopViewPreference(window.localStorage.getItem(DESKTOP_VIEW_STORAGE_KEY));
}

function writePreference(preference: DesktopViewPreference): void {
  window.localStorage.setItem(DESKTOP_VIEW_STORAGE_KEY, preference);
}

export function useDesktopBoardMode(): {
  view: DesktopViewPreference;
  isDesktop: boolean;
  setView: (next: DesktopViewPreference) => void;
  toggleView: () => void;
} {
  const [preference, setPreference] = useState<DesktopViewPreference>(readPreference);
  const [isDesktop, setIsDesktop] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(DESKTOP_BOARD_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    const media = window.matchMedia(DESKTOP_BOARD_MEDIA_QUERY);
    const onChange = () => setIsDesktop(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  const setView = (next: DesktopViewPreference) => {
    setPreference(next);
    writePreference(next);
  };

  const toggleView = () => {
    setPreference((current) => {
      const next = current === 'board' ? 'list' : 'board';
      writePreference(next);
      return next;
    });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'b' || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      if (event.repeat || event.isComposing || event.defaultPrevented) {
        return;
      }
      if (!window.matchMedia(DESKTOP_BOARD_MEDIA_QUERY).matches) {
        return;
      }
      if (
        isEditableTarget(event.target) ||
        isInsideOpenDialog(event.target) ||
        isActivationTarget(event.target)
      ) {
        return;
      }
      event.preventDefault();
      setPreference((current) => {
        const next = current === 'board' ? 'list' : 'board';
        writePreference(next);
        return next;
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return {
    view: resolveDesktopView(isDesktop, preference),
    isDesktop,
    setView,
    toggleView,
  };
}

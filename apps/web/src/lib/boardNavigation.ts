import type { Location } from 'react-router-dom';

export function readBackgroundLocation(state: unknown): Location | null {
  if (state === null || typeof state !== 'object' || !('backgroundLocation' in state)) {
    return null;
  }
  const value = (state as { backgroundLocation?: unknown }).backgroundLocation;
  if (value === null || typeof value !== 'object' || !('pathname' in value)) {
    return null;
  }
  return value as Location;
}

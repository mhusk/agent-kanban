import { Link2 } from 'lucide-react';
import { cardLinkKind, type CardLinkKind } from '../lib/cardLink.js';

export function CardLinkMark({ url }: { url: string }) {
  const kind = cardLinkKind(url);
  switch (kind) {
    case 'google-doc':
      return <GoogleDocIcon />;
    case 'google-sheet':
      return <GoogleSheetIcon />;
    case 'web':
      return <Link2 className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

function GoogleDocIcon() {
  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4 shrink-0" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M3.5 1.5h5.4L13 5.6V13.5a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1z"
      />
      <path fill="#A8C7FA" d="M8.9 1.5V5.6H13z" />
      <path fill="#fff" d="M5 7.4h6v.9H5zm0 1.8h6v.9H5zm0 1.8h4.2v.9H5z" />
    </svg>
  );
}

function GoogleSheetIcon() {
  return (
    <svg viewBox="0 0 16 16" className="h-4 w-4 shrink-0" aria-hidden="true">
      <rect x="1.5" y="1.5" width="13" height="13" rx="2" fill="#188038" />
      <path
        stroke="#fff"
        strokeWidth="1"
        d="M1.5 5.4h13M1.5 8.4h13M1.5 11.4h13M6.2 1.5v13M10.2 1.5v13"
      />
    </svg>
  );
}

export function cardLinkKindLabel(kind: CardLinkKind): string | null {
  switch (kind) {
    case 'google-doc':
      return 'Google Doc';
    case 'google-sheet':
      return 'Google Sheet';
    case 'web':
      return null;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

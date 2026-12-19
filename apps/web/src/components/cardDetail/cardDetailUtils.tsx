export function renderCommentText(text: string, knownHandles: ReadonlySet<string>) {
  const parts = text.split(/(?<![A-Za-z0-9._%+@-])(@[A-Za-z0-9][A-Za-z0-9_-]*)/g);
  return parts.map((part, index) => {
    if (part.startsWith('@') && knownHandles.has(part.slice(1).toLowerCase())) {
      return (
        <span key={index} className="font-medium text-sky-700">
          {part}
        </span>
      );
    }
    return part;
  });
}

export function toDueInputValue(due: string | null, dueHasTime: boolean): string {
  if (!due) {
    return '';
  }
  if (!dueHasTime) {
    return due.slice(0, 10);
  }
  const date = new Date(due);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromDueInputValue(raw: string, dueHasTime: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (!dueHasTime) {
    return trimmed.slice(0, 10);
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Invalid due date/time');
  }
  return parsed.toISOString();
}

export function formatDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(ms));
}

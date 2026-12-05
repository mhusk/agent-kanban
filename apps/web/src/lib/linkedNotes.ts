export interface LoadedLinkedNote<T extends { id: string }> {
  id: string;
  note: T | null;
}

export function notesVisibleToViewer<T extends { id: string }>(
  linkedNoteIds: readonly string[],
  loaded: readonly LoadedLinkedNote<T>[],
): T[] {
  const byId = new Map<string, T | null>();
  for (const row of loaded) {
    if (!byId.has(row.id)) {
      byId.set(row.id, row.note);
    }
  }

  const notes: T[] = [];
  const seen = new Set<string>();
  for (const id of linkedNoteIds) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const note = byId.get(id);
    if (note && note.id === id) {
      notes.push(note);
    }
  }
  return notes;
}

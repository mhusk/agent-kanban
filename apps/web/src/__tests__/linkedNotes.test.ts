import { describe, expect, it } from 'vitest';
import { notesVisibleToViewer } from '../lib/linkedNotes.js';

const park = { id: 'note-park', title: 'Park hours' };
const zoo = { id: 'note-zoo', title: 'Zoo membership' };

describe('notesVisibleToViewer', () => {
  it('returns readable notes in card link order and drops hidden or unrelated notes', () => {
    const notes = notesVisibleToViewer(
      ['note-zoo', 'note-hidden', 'note-park', 'note-zoo'],
      [
        { id: 'note-park', note: park },
        { id: 'note-hidden', note: null },
        { id: 'note-zoo', note: zoo },
        { id: 'note-other', note: { id: 'note-other', title: 'Unlinked pantry list' } },
        { id: 'note-mismatch', note: { id: 'note-park', title: 'Wrong note' } },
      ],
    );

    expect(notes).toEqual([zoo, park]);
  });

  it('returns an empty list when the card has no linked notes', () => {
    expect(notesVisibleToViewer([], [{ id: 'note-park', note: park }])).toEqual([]);
  });
});

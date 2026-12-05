import { describe, expect, it } from 'vitest';
import {
  ArchiveHouseholdNoteInputSchema,
  CompactHouseholdNoteSchema,
  CreateHouseholdNoteInputSchema,
  HouseholdNoteSchema,
  PublicHouseholdNoteSchema,
  SearchHouseholdNotesQuerySchema,
  UpdateHouseholdNoteInputSchema,
} from '../index.js';

const NOW = '2026-05-01T15:04:05.000Z';

const validNote = {
  id: 'note-1',
  title: 'Household index',
  body: 'Start here.',
  tags: ['index'],
  linkedNoteIds: [],
  linkedCardIds: ['card-1'],
  assignedUserIds: ['user_alex'],
  awareUserIds: ['user_sam'],
  visibleToUserIds: ['user_alex', 'user_sam'],
  archived: false,
  createdAt: NOW,
  updatedAt: NOW,
  createdBy: {
    actorType: 'agent' as const,
    actorId: 'user_alex',
    agentName: 'Household Bot',
    platform: 'MCP',
  },
  updatedBy: {
    actorType: 'agent' as const,
    actorId: 'user_alex',
    agentName: 'Household Bot',
    platform: 'MCP',
  },
  searchTokens: ['household', 'index'],
};

describe('HouseholdNote schemas', () => {
  it('parses a stored note and strips search tokens from the public shape', () => {
    const note = HouseholdNoteSchema.parse(validNote);
    expect(note.searchTokens).toEqual(['household', 'index']);

    const parsedPublic = PublicHouseholdNoteSchema.parse(note);
    expect(parsedPublic).not.toHaveProperty('searchTokens');
    expect(parsedPublic.title).toBe('Household index');
  });

  it('defaults missing optional stored fields', () => {
    const note = HouseholdNoteSchema.parse({
      id: 'note-legacy',
      title: 'Legacy',
      visibleToUserIds: ['user_alex'],
      createdAt: NOW,
      updatedAt: NOW,
      createdBy: { actorType: 'human', actorId: 'user_alex' },
      updatedBy: { actorType: 'human', actorId: 'user_alex' },
    });

    expect(note.body).toBe('');
    expect(note.tags).toEqual([]);
    expect(note.linkedNoteIds).toEqual([]);
    expect(note.linkedCardIds).toEqual([]);
    expect(note.archived).toBe(false);
    expect(note.createdBy.agentName).toBeNull();
    expect(note.searchTokens).toEqual([]);
  });

  it('rejects an empty visibility list and too many links', () => {
    expect(HouseholdNoteSchema.safeParse({ ...validNote, visibleToUserIds: [] }).success).toBe(
      false,
    );
    expect(
      HouseholdNoteSchema.safeParse({
        ...validNote,
        linkedNoteIds: Array.from({ length: 51 }, (_, index) => `note-${index}`),
      }).success,
    ).toBe(false);
  });

  it('normalizes create tags and defaults link lists', () => {
    const created = CreateHouseholdNoteInputSchema.parse({
      title: '  Zoo hours  ',
      tags: ['Events', ' events '],
    });
    expect(created.title).toBe('Zoo hours');
    expect(created.tags).toEqual(['events']);
    expect(created.body).toBe('');
    expect(created.linkedNoteIds).toEqual([]);
    expect(created.linkedCardIds).toEqual([]);
  });

  it('rejects unknown update keys and accepts a partial patch', () => {
    expect(UpdateHouseholdNoteInputSchema.safeParse({ folder: 'vault' }).success).toBe(false);
    expect(UpdateHouseholdNoteInputSchema.parse({ body: 'Corrected fact.' }).body).toBe(
      'Corrected fact.',
    );
    expect(ArchiveHouseholdNoteInputSchema.parse({}).archived).toBe(true);
  });

  it('accepts q or query and rejects disagreeing search inputs', () => {
    expect(SearchHouseholdNotesQuerySchema.parse({ query: 'zoo' }).q).toBe('zoo');
    expect(SearchHouseholdNotesQuerySchema.parse({ q: 'zoo', query: 'zoo' }).q).toBe('zoo');
    expect(SearchHouseholdNotesQuerySchema.safeParse({ q: 'zoo', query: 'park' }).success).toBe(
      false,
    );
    expect(SearchHouseholdNotesQuerySchema.safeParse({}).success).toBe(false);
  });

  it('keeps compact rows free of the markdown body', () => {
    const compact = CompactHouseholdNoteSchema.parse({
      id: 'note-1',
      title: 'Household index',
      tags: ['index'],
      updatedAt: NOW,
      archived: false,
      linkedNoteCount: 1,
      linkedCardCount: 0,
      excerpt: 'Start here.',
    });
    expect(compact).not.toHaveProperty('body');
    expect(compact.excerpt).toBe('Start here.');
  });
});

import { describe, expect, it } from 'vitest';
import { cardLinkKind, cardLinkUrl, renamedCardLinks } from '../lib/cardLink.js';

describe('card link paste and icons', () => {
  it('accepts a single http or https url', () => {
    expect(cardLinkUrl(' https://example.test/pantry ')).toBe('https://example.test/pantry');
    expect(cardLinkUrl('http://example.test/notes')).toBe('http://example.test/notes');
  });

  it('rejects anything that is not one web url', () => {
    expect(cardLinkUrl('javascript:alert(1)')).toBeNull();
    expect(cardLinkUrl('see https://example.test/pantry')).toBeNull();
    expect(cardLinkUrl('')).toBeNull();
  });

  it('recognizes a Google Doc and a Google Sheet', () => {
    expect(cardLinkKind('https://docs.google.com/document/d/abc/edit')).toBe('google-doc');
    expect(cardLinkKind('https://docs.google.com/document/u/0/d/abc/edit')).toBe('google-doc');
    expect(cardLinkKind('https://docs.google.com/spreadsheets/d/abc/edit#gid=0')).toBe(
      'google-sheet',
    );
    expect(cardLinkKind('https://docs.google.com/presentation/d/abc/edit')).toBe('web');
    expect(cardLinkKind('https://example.test/document/d/abc')).toBe('web');
  });

  it('renames one link title and keeps the other links', () => {
    const links = [
      {
        id: 'lnk-doc',
        url: 'https://docs.google.com/document/d/abc/edit',
        label: null,
      },
      {
        id: 'lnk-sheet',
        url: 'https://docs.google.com/spreadsheets/d/sheet/edit',
        label: 'Budget',
      },
    ];

    expect(renamedCardLinks(links, 'lnk-doc', 'Pantry notes')).toEqual([
      {
        id: 'lnk-doc',
        url: 'https://docs.google.com/document/d/abc/edit',
        label: 'Pantry notes',
      },
      {
        id: 'lnk-sheet',
        url: 'https://docs.google.com/spreadsheets/d/sheet/edit',
        label: 'Budget',
      },
    ]);
    expect(renamedCardLinks(links, 'lnk-doc', '  ')).toBeNull();
    expect(renamedCardLinks(links, 'lnk-sheet', '   ')).toEqual([
      {
        id: 'lnk-doc',
        url: 'https://docs.google.com/document/d/abc/edit',
        label: null,
      },
      {
        id: 'lnk-sheet',
        url: 'https://docs.google.com/spreadsheets/d/sheet/edit',
        label: null,
      },
    ]);
    expect(renamedCardLinks(links, 'lnk-sheet', 'Budget')).toBeNull();
    expect(renamedCardLinks(links, 'missing', 'Notes')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  parseDescriptionMarkdown,
  serializeDescriptionMarkdown,
} from '../lib/descriptionMarkdown.js';

function canonical(source: string): string {
  return serializeDescriptionMarkdown(parseDescriptionMarkdown(source));
}

describe('description markdown', () => {
  it('keeps plain text unchanged', () => {
    expect(canonical('Replace the filter')).toBe('Replace the filter');
  });

  it('canonicalizes bold, italic, and strike', () => {
    expect(canonical('**bold**')).toBe('**bold**');
    expect(canonical('*italic*')).toBe('*italic*');
    expect(canonical('_italic_')).toBe('*italic*');
    expect(canonical('~~gone~~')).toBe('~~gone~~');
  });

  it('canonicalizes a heading, both bullet markers, and a numbered item', () => {
    expect(canonical('# Supplies')).toBe('# Supplies');
    expect(canonical('* oats')).toBe('- oats');
    expect(canonical('- milk')).toBe('- milk');
    expect(canonical('1. Call the desk')).toBe('1. Call the desk');
  });

  it('keeps a safe link, inline code, and a fence', () => {
    expect(canonical('[Docs](https://example.test/docs)')).toBe(
      '[Docs](https://example.test/docs)',
    );
    expect(canonical('Use `filter` here')).toBe('Use `filter` here');
    expect(canonical('```\nconst size = 1;\n```')).toBe('```\nconst size = 1;\n```');
  });

  it('leaves pasted HTML as text', () => {
    expect(canonical('See <b>hi</b> now')).toBe('See <b>hi</b> now');
    const document = parseDescriptionMarkdown('See <b>hi</b> now');
    expect(document.blocks).toEqual([
      { type: 'paragraph', children: [{ type: 'text', text: 'See <b>hi</b> now' }] },
    ]);
  });

  it('drops an unsafe URL and keeps the label', () => {
    expect(canonical('[click](javascript:alert(1))')).toBe('click');
    const document = parseDescriptionMarkdown('Go [click](javascript:alert(1)) now');
    expect(JSON.stringify(document)).not.toContain('javascript:');
    expect(document.blocks[0]).toEqual({
      type: 'paragraph',
      children: [{ type: 'text', text: 'Go click now' }],
    });
  });

  it('reduces an image to its alt text', () => {
    expect(canonical('![Filter](https://example.test/a.png)')).toBe('Filter');
    expect(canonical('See ![Filter](https://example.test/a.png) now')).toBe('See Filter now');
  });
});

/**
 * @vitest-environment happy-dom
 */
import { Editor } from '@tiptap/react';
import { describe, expect, it } from 'vitest';
import { descriptionEditorExtensions } from '../components/DescriptionEditor.js';

function typeText(editor: Editor, text: string) {
  for (const char of text) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp('handleTextInput', (handler) =>
      handler(editor.view, from, to, char, () => editor.state.tr.insertText(char, from, to)),
    );
    if (handled) {
      continue;
    }
    editor.view.dispatch(editor.state.tr.insertText(char, from, to));
  }
}

function createEditor(content: string): Editor {
  return new Editor({
    extensions: descriptionEditorExtensions(),
    content,
    contentType: 'markdown',
  });
}

describe('description editor', () => {
  it('loads bold text and a bullet', () => {
    const editor = createEditor('**Replace filter**\n\n* Order the size');
    const html = editor.getHTML();
    expect(html).toContain('<strong>Replace filter</strong>');
    expect(html).toContain('<li>');
    expect(html).toContain('Order the size');
    editor.destroy();
  });

  it('applies bold to a selection with Mod-b', () => {
    const editor = createEditor('Order the size');
    editor.commands.setTextSelection({ from: 11, to: 15 });
    expect(editor.commands.keyboardShortcut('Mod-b')).toBe(true);
    expect(editor.getHTML()).toContain('<strong>size</strong>');
    editor.destroy();
  });

  it('turns a star and space into a bullet', () => {
    const editor = createEditor('');
    editor.commands.focus('end');
    typeText(editor, '* ');
    expect(editor.getHTML()).toContain('<ul>');
    editor.destroy();
  });
});

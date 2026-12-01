import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { Markdown } from '@tiptap/markdown';
import {
  Bold,
  Code,
  Heading2,
  Italic,
  Link2,
  List,
  ListOrdered,
  Pencil,
  Strikethrough,
} from 'lucide-react';
import { useInlineEdit } from './ClickToEditText.js';
import {
  DESCRIPTION_MARKDOWN_MAX_LENGTH,
  isSafeDescriptionHref,
  parseDescriptionMarkdown,
  serializeDescriptionMarkdown,
  type DescriptionBlock,
  type DescriptionDocument,
  type DescriptionInline,
} from '../lib/descriptionMarkdown.js';
import {
  fieldSavePlatform,
  formatFieldSaveHint,
  isFieldSaveShortcut,
} from '../lib/fieldSaveShortcut.js';

const descriptionProseClass = [
  'text-sm text-slate-800',
  '[&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0',
  '[&_h1]:my-1 [&_h1]:text-base [&_h1]:font-semibold',
  '[&_h2]:my-1 [&_h2]:text-base [&_h2]:font-semibold',
  '[&_h3]:my-1 [&_h3]:text-sm [&_h3]:font-semibold',
  '[&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-5',
  '[&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-5',
  '[&_code]:rounded [&_code]:bg-slate-100 [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.85em]',
  '[&_pre]:my-1 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-slate-100 [&_pre]:p-2',
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_a]:text-sky-700 [&_a]:underline',
].join(' ');

export function descriptionEditorExtensions() {
  return [
    StarterKit.configure({
      blockquote: false,
      horizontalRule: false,
      underline: false,
      heading: { levels: [1, 2, 3] },
      link: {
        openOnClick: false,
        autolink: false,
        linkOnPaste: false,
        protocols: ['http', 'https'],
        defaultProtocol: 'https',
        HTMLAttributes: {
          rel: 'noopener noreferrer',
          target: '_blank',
        },
        isAllowedUri: (url) => isSafeDescriptionHref(url),
      },
    }),
    Markdown.configure({
      markedOptions: {
        gfm: true,
      },
    }),
  ];
}

export function DescriptionEditor({
  value,
  onSave,
}: {
  value: string;
  onSave: (next: string) => Promise<void>;
}) {
  const edit = useInlineEdit(value);
  const platform = fieldSavePlatform();
  const empty = value.trim().length === 0;

  const save = async () => {
    if (edit.savingRef.current) {
      return;
    }
    if (edit.draft === value) {
      edit.setEditing(false);
      return;
    }
    edit.savingRef.current = true;
    try {
      await onSave(edit.draft);
      edit.setEditing(false);
    } catch {
      // The panel surfaces the request error. Keep the draft open.
    } finally {
      edit.savingRef.current = false;
    }
  };

  return (
    <div ref={edit.groupRef} data-inline-editor={edit.editing ? 'open' : undefined}>
      <div className="mb-1 flex items-center gap-1.5">
        <h2 className="text-sm font-semibold text-slate-800">Description</h2>
        {edit.editing ? null : (
          <button
            type="button"
            aria-label="Edit description"
            onClick={() => edit.setEditing(true)}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      {edit.editing ? (
        <DescriptionField
          value={value}
          hint={formatFieldSaveHint('save', platform)}
          onDraft={edit.setDraft}
          onDiscard={edit.discard}
          onSave={() => void save()}
        />
      ) : empty ? (
        <button
          type="button"
          aria-label="Add a description"
          onClick={() => edit.setEditing(true)}
          className="w-full rounded-lg px-1 py-1 text-left text-sm text-slate-400 hover:bg-slate-100"
        >
          Add a description…
        </button>
      ) : (
        <div
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest('a')) {
              return;
            }
            edit.setEditing(true);
          }}
          className={`cursor-text rounded-lg px-1 py-1 hover:bg-slate-100 ${descriptionProseClass}`}
        >
          <DescriptionDocumentView document={parseDescriptionMarkdown(value)} />
        </div>
      )}
    </div>
  );
}

function DescriptionField({
  value,
  hint,
  onDraft,
  onDiscard,
  onSave,
}: {
  value: string;
  hint: string;
  onDraft: (next: string) => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const onDraftRef = useRef(onDraft);
  const onDiscardRef = useRef(onDiscard);
  const onSaveRef = useRef(onSave);
  const ignoreUpdateRef = useRef(true);
  const editorRef = useRef<Editor | null>(null);
  const openLinkRef = useRef<() => void>(() => {});
  const linkSelectionRef = useRef<{ from: number; to: number } | null>(null);
  const [focused, setFocused] = useState(false);
  const [linkDraft, setLinkDraft] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  onDraftRef.current = onDraft;
  onDiscardRef.current = onDiscard;
  onSaveRef.current = onSave;

  const editor = useEditor({
    immediatelyRender: true,
    extensions: descriptionEditorExtensions(),
    content: value,
    contentType: 'markdown',
    editorProps: {
      attributes: {
        'aria-label': 'Edit description',
        class: `min-h-24 w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 outline-none ${descriptionProseClass}`,
      },
      handleKeyDown: (_view, event) => {
        if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault();
          event.stopPropagation();
          onDiscardRef.current();
          return true;
        }
        if (
          isFieldSaveShortcut({
            key: event.key,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            shiftKey: event.shiftKey,
            repeat: event.repeat,
            isComposing: event.isComposing,
          })
        ) {
          event.preventDefault();
          event.stopPropagation();
          onSaveRef.current();
          return true;
        }
        if (isLinkShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
          openLinkRef.current();
          return true;
        }
        return false;
      },
    },
    onCreate: () => {
      ignoreUpdateRef.current = false;
    },
    onUpdate: ({ editor: current, transaction }) => {
      if (ignoreUpdateRef.current || !transaction.docChanged) {
        return;
      }
      const next = serializeDescriptionMarkdown(parseDescriptionMarkdown(current.getMarkdown()));
      if (next.length > DESCRIPTION_MARKDOWN_MAX_LENGTH) {
        ignoreUpdateRef.current = true;
        current.commands.undo();
        ignoreUpdateRef.current = false;
        return;
      }
      onDraftRef.current(next);
    },
  });
  editorRef.current = editor;

  const openLinkEditor = () => {
    const current = editorRef.current;
    if (!current) {
      return;
    }
    const { from, to } = current.state.selection;
    linkSelectionRef.current = { from, to };
    const href = current.getAttributes('link').href;
    setLinkError(null);
    setLinkDraft(typeof href === 'string' && href.length > 0 ? href : 'https://');
  };
  openLinkRef.current = openLinkEditor;

  const applyLink = (href: string) => {
    const current = editorRef.current;
    if (!current) {
      return;
    }
    const trimmed = href.trim();
    const selection = linkSelectionRef.current;
    if (selection) {
      current.commands.setTextSelection(selection);
    }
    if (trimmed.length === 0 || trimmed === 'https://' || trimmed === 'http://') {
      current.chain().focus().unsetLink().run();
      setLinkDraft(null);
      setLinkError(null);
      return;
    }
    if (!isSafeDescriptionHref(trimmed)) {
      setLinkError('Use an http or https link.');
      return;
    }
    current.chain().focus().extendMarkRange('link').setLink({ href: trimmed }).run();
    setLinkDraft(null);
    setLinkError(null);
  };

  useEffect(() => {
    if (!editor) {
      return;
    }
    const show = () => setFocused(true);
    const hide = ({ event }: { event: FocusEvent }) => {
      const next = event.relatedTarget;
      const group = editor.view.dom.closest('[data-inline-editor="open"]');
      if (next instanceof Node && group?.contains(next)) {
        return;
      }
      setFocused(false);
    };
    editor.on('focus', show);
    editor.on('blur', hide);
    editor.commands.focus('end');
    return () => {
      editor.off('focus', show);
      editor.off('blur', hide);
    };
  }, [editor]);

  if (!editor) {
    return null;
  }

  return (
    <div>
      {focused || linkDraft !== null ? (
        <DescriptionToolbar editor={editor} onLink={openLinkEditor} />
      ) : null}
      {linkDraft !== null ? (
        <LinkUrlField
          value={linkDraft}
          error={linkError}
          onChange={(next) => {
            setLinkDraft(next);
            setLinkError(null);
          }}
          onApply={() => applyLink(linkDraft)}
          onCancel={() => {
            setLinkDraft(null);
            setLinkError(null);
            editor.commands.focus();
          }}
        />
      ) : null}
      <EditorContent editor={editor} />
      <div className="mt-1 flex items-center justify-between gap-2">
        <p className="text-xs text-slate-500">{hint}</p>
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onSave}
          className="h-7 rounded-lg bg-slate-900 px-2.5 text-xs font-semibold text-white hover:bg-slate-800"
        >
          Save
        </button>
      </div>
    </div>
  );
}

function DescriptionToolbar({ editor, onLink }: { editor: Editor; onLink: () => void }) {
  const buttons: Array<{ label: string; active: boolean; icon: ReactNode; run: () => void }> = [
    {
      label: 'Bold',
      active: editor.isActive('bold'),
      icon: <Bold className="h-3.5 w-3.5" aria-hidden="true" />,
      run: () => editor.chain().focus().toggleBold().run(),
    },
    {
      label: 'Italic',
      active: editor.isActive('italic'),
      icon: <Italic className="h-3.5 w-3.5" aria-hidden="true" />,
      run: () => editor.chain().focus().toggleItalic().run(),
    },
    {
      label: 'Strikethrough',
      active: editor.isActive('strike'),
      icon: <Strikethrough className="h-3.5 w-3.5" aria-hidden="true" />,
      run: () => editor.chain().focus().toggleStrike().run(),
    },
    {
      label: 'Heading',
      active: editor.isActive('heading'),
      icon: <Heading2 className="h-3.5 w-3.5" aria-hidden="true" />,
      run: () => editor.chain().focus().toggleHeading({ level: 2 }).run(),
    },
    {
      label: 'Bulleted list',
      active: editor.isActive('bulletList'),
      icon: <List className="h-3.5 w-3.5" aria-hidden="true" />,
      run: () => editor.chain().focus().toggleBulletList().run(),
    },
    {
      label: 'Numbered list',
      active: editor.isActive('orderedList'),
      icon: <ListOrdered className="h-3.5 w-3.5" aria-hidden="true" />,
      run: () => editor.chain().focus().toggleOrderedList().run(),
    },
    {
      label: 'Link',
      active: editor.isActive('link'),
      icon: <Link2 className="h-3.5 w-3.5" aria-hidden="true" />,
      run: onLink,
    },
    {
      label: 'Code',
      active: editor.isActive('code'),
      icon: <Code className="h-3.5 w-3.5" aria-hidden="true" />,
      run: () => editor.chain().focus().toggleCode().run(),
    },
  ];

  return (
    <div className="mb-1 flex flex-wrap gap-1" role="toolbar" aria-label="Description formatting">
      {buttons.map((button) => (
        <button
          key={button.label}
          type="button"
          aria-label={button.label}
          aria-pressed={button.active}
          onMouseDown={(event) => event.preventDefault()}
          onClick={button.run}
          className={[
            'inline-flex h-7 w-7 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100',
            button.active ? 'bg-slate-200' : '',
          ].join(' ')}
        >
          {button.icon}
        </button>
      ))}
    </div>
  );
}

function LinkUrlField({
  value,
  error,
  onChange,
  onApply,
  onCancel,
}: {
  value: string;
  error: string | null;
  onChange: (next: string) => void;
  onApply: () => void;
  onCancel: () => void;
}) {
  return (
    <form
      className="mb-1 flex flex-wrap items-center gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        onApply();
      }}
    >
      <input
        aria-label="Link URL"
        value={value}
        autoFocus
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }
        }}
        className="h-7 min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2 text-sm text-slate-900"
      />
      <button
        type="submit"
        onMouseDown={(event) => event.preventDefault()}
        className="h-7 rounded-md bg-slate-900 px-2.5 text-xs font-semibold text-white hover:bg-slate-800"
      >
        Apply
      </button>
      {error ? (
        <p role="alert" className="basis-full text-xs text-rose-700">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function isLinkShortcut(event: KeyboardEvent): boolean {
  return (
    event.key.toLowerCase() === 'k' &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    !event.repeat &&
    !event.isComposing
  );
}

function DescriptionDocumentView({ document }: { document: DescriptionDocument }) {
  return (
    <>
      {document.blocks.map((block, index) => (
        <DescriptionBlockView key={index} block={block} />
      ))}
    </>
  );
}

function DescriptionBlockView({ block }: { block: DescriptionBlock }) {
  switch (block.type) {
    case 'paragraph':
      return (
        <p>
          <DescriptionInlineView nodes={block.children} />
        </p>
      );
    case 'heading':
      return (
        <h3 className={headingClass(block.level)}>
          <DescriptionInlineView nodes={block.children} />
        </h3>
      );
    case 'bulletList':
      return (
        <ul>
          {block.items.map((item, index) => (
            <li key={index}>
              <DescriptionInlineView nodes={item} />
            </li>
          ))}
        </ul>
      );
    case 'orderedList':
      return (
        <ol>
          {block.items.map((item, index) => (
            <li key={index}>
              <DescriptionInlineView nodes={item} />
            </li>
          ))}
        </ol>
      );
    case 'codeBlock':
      return (
        <pre>
          <code>{block.text}</code>
        </pre>
      );
    default: {
      const unreachable: never = block;
      return unreachable;
    }
  }
}

function headingClass(level: 1 | 2 | 3): string {
  switch (level) {
    case 1:
      return 'text-base font-semibold';
    case 2:
      return 'text-sm font-semibold';
    case 3:
      return 'text-sm font-medium';
    default: {
      const unreachable: never = level;
      return unreachable;
    }
  }
}

function DescriptionInlineView({ nodes }: { nodes: readonly DescriptionInline[] }) {
  return (
    <>
      {nodes.map((node, index) => (
        <DescriptionInlineNode key={index} node={node} />
      ))}
    </>
  );
}

function DescriptionInlineNode({ node }: { node: DescriptionInline }) {
  switch (node.type) {
    case 'text':
      return <TextWithBreaks text={node.text} />;
    case 'bold':
      return (
        <strong>
          <DescriptionInlineView nodes={node.children} />
        </strong>
      );
    case 'italic':
      return (
        <em>
          <DescriptionInlineView nodes={node.children} />
        </em>
      );
    case 'strike':
      return (
        <s>
          <DescriptionInlineView nodes={node.children} />
        </s>
      );
    case 'code':
      return <code>{node.text}</code>;
    case 'link':
      return (
        <a
          href={node.href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event: MouseEvent<HTMLAnchorElement>) => event.stopPropagation()}
        >
          <DescriptionInlineView nodes={node.children} />
        </a>
      );
    default: {
      const unreachable: never = node;
      return unreachable;
    }
  }
}

function TextWithBreaks({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <>
      {lines.map((line, index) => (
        <span key={index}>
          {index > 0 ? <br /> : null}
          {line}
        </span>
      ))}
    </>
  );
}

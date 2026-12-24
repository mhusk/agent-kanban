import { useEffect, useRef, useState, type ReactNode } from 'react';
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
  Strikethrough,
} from 'lucide-react';
import {
  DESCRIPTION_MARKDOWN_MAX_LENGTH,
  isSafeDescriptionHref,
  parseDescriptionMarkdown,
  serializeDescriptionMarkdown,
} from '../lib/descriptionMarkdown.js';
import { isFieldSaveShortcut } from '../lib/fieldSaveShortcut.js';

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

export function DescriptionField({
  value,
  hint,
  proseClassName,
  onDraft,
  onDiscard,
  onSave,
}: {
  value: string;
  hint: string;
  proseClassName: string;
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
        class: `min-h-24 w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 outline-none ${proseClassName}`,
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
    if (!current || current.isDestroyed) {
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
    if (!current || current.isDestroyed) {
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
    if (!editor || editor.isDestroyed) {
      return;
    }
    const show = () => setFocused(true);
    const hide = ({ event }: { event: FocusEvent }) => {
      if (editor.isDestroyed) {
        setFocused(false);
        return;
      }
      const next = event.relatedTarget;
      const group = editor.view.dom.closest('[data-inline-editor="open"]');
      if (next instanceof Node && group?.contains(next)) {
        return;
      }
      setFocused(false);
    };
    editor.on('focus', show);
    editor.on('blur', hide);
    if (!editor.isDestroyed) {
      editor.commands.focus('end');
    }
    return () => {
      if (!editor.isDestroyed) {
        editor.off('focus', show);
        editor.off('blur', hide);
      }
    };
  }, [editor]);

  if (!editor || editor.isDestroyed) {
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
            if (!editor.isDestroyed) {
              editor.commands.focus();
            }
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

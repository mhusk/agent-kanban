import { lazy, Suspense, type MouseEvent } from 'react';
import { Pencil } from 'lucide-react';
import { useInlineEdit } from './ClickToEditText.js';
import {
  parseDescriptionMarkdown,
  type DescriptionBlock,
  type DescriptionDocument,
  type DescriptionInline,
} from '../lib/descriptionMarkdown.js';
import { fieldSavePlatform, formatFieldSaveHint } from '../lib/fieldSaveShortcut.js';

const LazyDescriptionField = lazy(() =>
  import('./DescriptionField.js').then((module) => ({ default: module.DescriptionField })),
);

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
        <Suspense
          fallback={
            <div
              role="status"
              aria-label="Loading editor"
              className="min-h-24 w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-400"
            >
              Loading editor…
            </div>
          }
        >
          <LazyDescriptionField
            value={value}
            hint={formatFieldSaveHint('save', platform)}
            proseClassName={descriptionProseClass}
            onDraft={edit.setDraft}
            onDiscard={edit.discard}
            onSave={() => void save()}
          />
        </Suspense>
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

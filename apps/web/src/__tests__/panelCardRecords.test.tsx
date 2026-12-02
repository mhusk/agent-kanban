/**
 * @vitest-environment happy-dom
 */
import type { Attachment, Checklist, LinkAttachment } from '@agent-kanban/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { PanelCardRecords } from '../components/PanelCardRecords.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const link: LinkAttachment = {
  id: 'link_01',
  url: 'https://example.test/filters',
  label: 'Filter specs',
};

const attachment: Attachment = {
  id: 'file_01',
  cardId: 'card_01',
  storagePath: 'cards/card_01/file_01',
  fileName: 'invoice.pdf',
  contentType: 'application/pdf',
  size: 1200,
  uploadedBy: 'user_alex',
  createdAt: '2026-06-01T13:00:00.000Z',
};

const checklist: Checklist = {
  id: 'chk_01',
  title: 'Steps',
  items: [{ id: 'item_01', text: 'Install new filter', checked: false }],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
});

function renderRecords(input: {
  links?: readonly LinkAttachment[];
  attachments?: readonly Attachment[];
  checklists?: readonly Checklist[];
}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <PanelCardRecords
        links={input.links ?? []}
        attachments={input.attachments ?? []}
        checklists={input.checklists ?? []}
        itemDrafts={{}}
        pendingItemChecks={{}}
        onToggleItem={() => undefined}
        onDeleteItem={() => undefined}
        onDraftChange={() => undefined}
        onAddItem={() => undefined}
      />,
    );
  });
  return container;
}

describe('desktop panel card records', () => {
  it('omits checklist, link, and attachment sections when the card has none', () => {
    const view = renderRecords({});
    expect(view.querySelector('#panel-checklists-heading')).toBeNull();
    expect(view.querySelector('a')).toBeNull();
    expect(view.textContent).toBe('');
  });

  it('shows a checklist and still omits empty link and attachment sections', () => {
    const view = renderRecords({ checklists: [checklist] });
    expect(view.querySelector('#panel-checklists-heading')?.textContent).toBe('Checklists');
    expect(view.textContent).toContain('Steps');
    expect(view.textContent).toContain('Install new filter');
    expect(view.querySelector('a')).toBeNull();
    expect(view.textContent).not.toContain('invoice.pdf');
  });

  it('shows a link and a file without a checklist heading', () => {
    const view = renderRecords({ links: [link], attachments: [attachment] });
    expect(view.querySelector('#panel-checklists-heading')).toBeNull();
    expect(view.querySelector('a')?.textContent).toContain('Filter specs');
    expect(view.textContent).toContain('invoice.pdf');
  });
});

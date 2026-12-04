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
  items: [{ id: 'item_01', text: 'Install new filter', checked: false, due: null }],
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
        onItemDueChange={() => undefined}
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
    const setDue = view.querySelector('[data-due-affordance="icon"]');
    const setDueInput = setDue?.querySelector<HTMLInputElement>('input');
    expect(setDue?.className).toContain('group-hover/item:opacity-100');
    expect(setDueInput?.getAttribute('aria-label')).toBe('Set due date for Install new filter');
    expect(setDueInput?.value).toBe('');
    expect(view.textContent).not.toMatch(/Dec\s+\d/);
    expect(view.querySelector('a')).toBeNull();
    expect(view.textContent).not.toContain('invoice.pdf');
  });

  it('shows an item due date and reports changes and clears', () => {
    const dated: Checklist = {
      ...checklist,
      items: [{ id: 'item_01', text: 'Install new filter', checked: false, due: '2026-12-05' }],
    };
    const updates: Array<string | null> = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <PanelCardRecords
          links={[]}
          attachments={[]}
          checklists={[dated]}
          itemDrafts={{}}
          pendingItemChecks={{}}
          onToggleItem={() => undefined}
          onItemDueChange={(input) => updates.push(input.due)}
          onDeleteItem={() => undefined}
          onDraftChange={() => undefined}
          onAddItem={() => undefined}
        />,
      );
    });
    const input = container.querySelector<HTMLInputElement>('input[type="date"]');
    expect(container.querySelector('[data-due-affordance="date"]')?.textContent).toBe('Dec 5');
    expect(input?.getAttribute('aria-label')).toBe('Due date for Install new filter');
    expect(input?.value).toBe('2026-12-05');

    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      valueSetter?.call(input, '2026-12-10');
      input?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => {
      valueSetter?.call(input, '');
      input?.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(updates).toEqual(['2026-12-10', null]);
  });

  it('shows Dec 6 for a December 6 due date and leaves an undated sibling blank', () => {
    const mixed: Checklist = {
      ...checklist,
      items: [
        { id: 'item_01', text: 'Install new filter', checked: false, due: '2026-12-06' },
        { id: 'item_02', text: 'Rinse the housing', checked: false, due: null },
      ],
    };
    const view = renderRecords({ checklists: [mixed] });
    const dated = view.querySelector('[data-due-affordance="date"]');
    const undated = view.querySelector('[data-due-affordance="icon"]');
    expect(dated?.textContent).toBe('Dec 6');
    expect(dated?.className).not.toContain('opacity-0');
    expect(undated?.textContent).not.toMatch(/Dec\s+\d/);
    expect(undated?.className).toContain('group-hover/item:opacity-100');
  });

  it('shows a link and a file without a checklist heading', () => {
    const view = renderRecords({ links: [link], attachments: [attachment] });
    expect(view.querySelector('#panel-checklists-heading')).toBeNull();
    expect(view.querySelector('a')?.textContent).toContain('Filter specs');
    expect(view.textContent).toContain('invoice.pdf');
  });
});

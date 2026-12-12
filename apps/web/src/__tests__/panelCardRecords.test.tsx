/**
 * @vitest-environment happy-dom
 */
import type { Attachment, Checklist, LinkAttachment } from '@agent-kanban/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../lib/api.js';
import {
  type EditableLinkedNote,
  type SaveLinkedNoteInput,
} from '../components/LinkedNotesList.js';
import { ChecklistItemMarks } from '../components/ChecklistItemMarks.js';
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
  items: [
    { id: 'item_01', text: 'Install new filter', checked: false, declined: false, due: null },
  ],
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

const parkNote: EditableLinkedNote = {
  id: 'note-park',
  title: 'Park hours',
  body: 'The city park opens at 9.',
  updatedAt: '2026-06-01T15:04:05.000Z',
};

function renderRecords(input: {
  links?: readonly LinkAttachment[];
  attachments?: readonly Attachment[];
  checklists?: readonly Checklist[];
  notes?: readonly EditableLinkedNote[];
  onSaveNote?: (input: SaveLinkedNoteInput) => Promise<void>;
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
        notes={input.notes}
        onSaveNote={input.onSaveNote}
        itemDrafts={{}}
        pendingItemMarks={{}}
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

function collapsedText(element: Element | null | undefined): string {
  return (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function marksButton(view: ParentNode, label: string): HTMLButtonElement {
  const button = view.querySelector(`button[aria-label="${label}"]`);
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Missing checklist button ${label}`);
  }
  return button;
}

function notesList(view: ParentNode): HTMLElement | null {
  const list = view.querySelector('[aria-label="Notes"]');
  return list instanceof HTMLElement ? list : null;
}

function setControlValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  act(() => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('desktop panel card records', () => {
  it('omits checklist, link, and attachment sections when the card has none', () => {
    const view = renderRecords({});
    expect(view.querySelector('#panel-checklists-heading')).toBeNull();
    expect(view.querySelector('a')).toBeNull();
    expect(view.textContent).toBe('');
    expect(notesList(view)?.childElementCount).toBe(0);
  });

  it('shows a checklist and still omits empty link and attachment sections', () => {
    const view = renderRecords({ checklists: [checklist] });
    expect(view.querySelector('#panel-checklists-heading')?.textContent).toBe('Checklists (0/1)');
    expect(collapsedText(view.querySelector('h3'))).toBe('Steps (0/1)');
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
    expect(notesList(view)?.childElementCount).toBe(0);
  });

  it('shows yes, no, and open items and clears the active mark', () => {
    const mixed: Checklist = {
      ...checklist,
      items: [
        { id: 'item_yes', text: 'Buy a filter', checked: true, declined: false, due: null },
        { id: 'item_no', text: 'Skip the gasket', checked: false, declined: true, due: null },
        { id: 'item_open', text: 'Rinse the housing', checked: false, declined: false, due: null },
      ],
    };
    const toggles: Array<{ itemId: string; checked: boolean; declined: boolean }> = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <PanelCardRecords
          links={[]}
          attachments={[]}
          checklists={[mixed]}
          itemDrafts={{}}
          pendingItemMarks={{
            item_open: { checked: false, declined: false },
          }}
          onToggleItem={(input) => {
            toggles.push({
              itemId: input.itemId,
              checked: input.checked,
              declined: input.declined,
            });
          }}
          onItemDueChange={() => undefined}
          onDeleteItem={() => undefined}
          onDraftChange={() => undefined}
          onAddItem={() => undefined}
        />,
      );
    });

    expect(container.querySelector('#panel-checklists-heading')?.textContent).toBe(
      'Checklists (1 yes · 1 no · 1 open)',
    );
    expect(collapsedText(container.querySelector('h3'))).toBe('Steps (1 yes · 1 no · 1 open)');
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();

    const yes = marksButton(container, 'Yes for Buy a filter');
    const yesNo = marksButton(container, 'No for Buy a filter');
    const no = marksButton(container, 'No for Skip the gasket');
    const noYes = marksButton(container, 'Yes for Skip the gasket');
    const openYes = marksButton(container, 'Yes for Rinse the housing');
    const openNo = marksButton(container, 'No for Rinse the housing');

    expect(yes.getAttribute('aria-pressed')).toBe('true');
    expect(yes.className).toContain('bg-emerald-600');
    expect(yes.className).toContain('h-8');
    expect(yes.className).toContain('w-8');
    expect(yesNo.getAttribute('aria-pressed')).toBe('false');
    expect(no.getAttribute('aria-pressed')).toBe('true');
    expect(no.className).toContain('bg-rose-600');
    expect(noYes.getAttribute('aria-pressed')).toBe('false');
    expect(openYes.getAttribute('aria-pressed')).toBe('false');
    expect(openNo.getAttribute('aria-pressed')).toBe('false');

    const itemText = (label: string) => {
      const button = marksButton(container!, label);
      const span = button.parentElement?.parentElement?.querySelector('span');
      return span;
    };
    expect(itemText('Yes for Buy a filter')?.className).toContain('line-through');
    expect(itemText('No for Skip the gasket')?.className).not.toContain('line-through');
    expect(itemText('Yes for Rinse the housing')?.className).not.toContain('line-through');

    act(() => {
      yes.click();
      no.click();
      openNo.click();
      noYes.click();
    });
    expect(toggles).toEqual([
      { itemId: 'item_yes', checked: false, declined: false },
      { itemId: 'item_no', checked: false, declined: false },
      { itemId: 'item_open', checked: false, declined: true },
      { itemId: 'item_no', checked: true, declined: false },
    ]);
  });

  it('lets a pending no replace a stored yes in the tally and the pressed control', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <PanelCardRecords
          links={[]}
          attachments={[]}
          checklists={[
            {
              ...checklist,
              items: [
                {
                  id: 'item_01',
                  text: 'Install new filter',
                  checked: true,
                  declined: false,
                  due: null,
                },
              ],
            },
          ]}
          itemDrafts={{}}
          pendingItemMarks={{ item_01: { checked: false, declined: true } }}
          onToggleItem={() => undefined}
          onItemDueChange={() => undefined}
          onDeleteItem={() => undefined}
          onDraftChange={() => undefined}
          onAddItem={() => undefined}
        />,
      );
    });
    if (!container) {
      throw new Error('Checklist records did not render');
    }
    const view = container;
    expect(view.querySelector('#panel-checklists-heading')?.textContent).toBe(
      'Checklists (0 yes · 1 no · 0 open)',
    );
    expect(marksButton(view, 'Yes for Install new filter').getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(marksButton(view, 'No for Install new filter').getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(marksButton(view, 'No for Install new filter').className).toContain('bg-rose-600');
  });

  it('uses the same yes and no controls at the card page size', () => {
    const changes: Array<{ checked: boolean; declined: boolean }> = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <ChecklistItemMarks
          itemText="Buy a filter"
          checked={false}
          declined
          size="comfortable"
          onChange={(marks) => changes.push(marks)}
        />,
      );
    });
    const yes = marksButton(container, 'Yes for Buy a filter');
    const no = marksButton(container, 'No for Buy a filter');
    expect(yes.className).toContain('h-11');
    expect(yes.className).toContain('w-11');
    expect(yes.getAttribute('aria-pressed')).toBe('false');
    expect(no.getAttribute('aria-pressed')).toBe('true');
    expect(no.className).toContain('bg-rose-600');
    act(() => {
      no.click();
      yes.click();
    });
    expect(changes).toEqual([
      { checked: false, declined: false },
      { checked: true, declined: false },
    ]);
  });

  it('shows an item due date and reports changes and clears', () => {
    const dated: Checklist = {
      ...checklist,
      items: [
        {
          id: 'item_01',
          text: 'Install new filter',
          checked: false,
          declined: false,
          due: '2026-12-05',
        },
      ],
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
          pendingItemMarks={{}}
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
        {
          id: 'item_01',
          text: 'Install new filter',
          checked: false,
          declined: false,
          due: '2026-12-06',
        },
        { id: 'item_02', text: 'Rinse the housing', checked: false, declined: false, due: null },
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
    expect(notesList(view)?.childElementCount).toBe(0);
  });

  it('lists linked note titles and saves title and body through the note update callback', async () => {
    const saves: SaveLinkedNoteInput[] = [];
    const view = renderRecords({
      links: [link],
      attachments: [attachment],
      notes: [parkNote],
      onSaveNote: (input) => {
        saves.push(input);
        return Promise.resolve();
      },
    });

    expect(view.querySelector('a')?.textContent).toContain('Filter specs');
    expect(view.textContent).toContain('invoice.pdf');
    const open = Array.from(view.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Park hours'),
    );
    expect(open?.textContent).toContain('Park hours');
    act(() => {
      open?.click();
    });

    const title = view.querySelector<HTMLInputElement>('input[aria-label="Note title"]');
    const body = view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note body"]');
    expect(title?.value).toBe('Park hours');
    expect(body?.value).toBe('The city park opens at 9.');
    if (!title || !body) {
      throw new Error('Note editor did not open');
    }
    setControlValue(title, '  Park hours revised  ');
    setControlValue(body, 'Opens at 8 on weekends.');

    const save = Array.from(view.querySelectorAll('button')).find(
      (button) => button.textContent === 'Save',
    );
    await act(async () => {
      save?.click();
    });

    expect(saves).toEqual([
      {
        id: 'note-park',
        title: 'Park hours revised',
        body: 'Opens at 8 on weekends.',
        ifUpdatedAt: '2026-06-01T15:04:05.000Z',
      },
    ]);
    expect(view.querySelector('textarea')).toBeNull();
    expect(view.textContent).toContain('Park hours');
  });

  it('cancels a note edit without saving', () => {
    const saves: SaveLinkedNoteInput[] = [];
    const view = renderRecords({
      notes: [parkNote],
      onSaveNote: (input) => {
        saves.push(input);
        return Promise.resolve();
      },
    });
    const open = Array.from(view.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Park hours'),
    );
    act(() => {
      open?.click();
    });
    const title = view.querySelector<HTMLInputElement>('input[aria-label="Note title"]');
    if (!title) {
      throw new Error('Note editor did not open');
    }
    setControlValue(title, 'Discarded title');
    const cancel = Array.from(view.querySelectorAll('button')).find(
      (button) => button.textContent === 'Cancel',
    );
    act(() => {
      cancel?.click();
    });

    expect(saves).toEqual([]);
    expect(view.querySelector('textarea')).toBeNull();
    expect(view.textContent).toContain('Park hours');
    expect(view.textContent).not.toContain('Discarded title');
  });

  it('keeps the note editor open when the update fails', async () => {
    const view = renderRecords({
      notes: [parkNote],
      onSaveNote: () =>
        Promise.reject(new ApiError(409, 'CONFLICT', 'Note was modified concurrently')),
    });
    act(() => {
      Array.from(view.querySelectorAll('button'))
        .find((button) => button.textContent?.includes('Park hours'))
        ?.click();
    });
    const body = view.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note body"]');
    if (!body) {
      throw new Error('Note editor did not open');
    }
    setControlValue(body, 'Corrected hours.');
    await act(async () => {
      Array.from(view.querySelectorAll('button'))
        .find((button) => button.textContent === 'Save')
        ?.click();
    });

    expect(view.querySelector('[role="alert"]')?.textContent).toBe(
      'Note was modified concurrently',
    );
    expect(view.querySelector('textarea')).not.toBeNull();
  });
});

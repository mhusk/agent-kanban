/**
 * @vitest-environment happy-dom
 */
import { CardSchema, type Card } from '@agent-kanban/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { CardRow } from '../components/CardRow.js';
import { ListCursorProvider } from '../hooks/useListKeyboardNav.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function card(items: Card['checklists'][number]['items']): Card {
  return CardSchema.parse({
    id: 'card-chip',
    title: 'Replace the furnace filter',
    status: 'todo',
    visibleToUserIds: ['user-alex'],
    priorityScore: null,
    priorityReason: null,
    due: null,
    recurrence: null,
    checklists: [
      {
        id: 'chk-steps',
        title: 'Steps',
        items,
      },
    ],
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
  });
}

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

function renderRow(value: Card): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <MemoryRouter>
        <ListCursorProvider>
          <CardRow card={value} usersById={new Map()} element="div" />
        </ListCursorProvider>
      </MemoryRouter>,
    );
  });
  return container;
}

describe('board checklist chip', () => {
  it('shows the checked ratio and adds a no count only when an item is declined', () => {
    const openOnly = renderRow(
      card([
        { id: 'item-yes', text: 'Buy a filter', checked: true, declined: false, due: null },
        { id: 'item-open', text: 'Rinse the housing', checked: false, declined: false, due: null },
      ]),
    );
    const openChip = openOnly.querySelector('[aria-label="Checklist progress 1 of 2"]');
    expect(openChip?.textContent?.replace(/\s+/g, ' ').trim()).toBe('☑ 1/2');
    expect(openChip?.textContent).not.toContain('✕');

    act(() => {
      root?.render(
        <MemoryRouter>
          <ListCursorProvider>
            <CardRow
              card={card([
                { id: 'item-yes', text: 'Buy a filter', checked: true, declined: false, due: null },
                {
                  id: 'item-no',
                  text: 'Skip the gasket',
                  checked: false,
                  declined: true,
                  due: null,
                },
                {
                  id: 'item-open',
                  text: 'Rinse the housing',
                  checked: false,
                  declined: false,
                  due: null,
                },
              ])}
              usersById={new Map()}
              element="div"
            />
          </ListCursorProvider>
        </MemoryRouter>,
      );
    });
    const mixedChip = container?.querySelector(
      '[aria-label="Checklist progress 1 yes and 1 no of 3"]',
    );
    expect(mixedChip?.textContent).toBe('☑ 1/3✕ 1');
    expect(mixedChip?.querySelector('.text-rose-700')?.textContent).toBe('✕ 1');
  });
});

/**
 * @vitest-environment happy-dom
 */
import { CardSchema, type Card } from '@agent-kanban/shared';
import { useState } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { PanelAddOns, type CardAddon } from '../components/PanelAddOns.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function card(status: Card['status']): Card {
  return CardSchema.parse({
    id: 'card-schedule',
    title: 'Water the fern',
    status,
    visibleToUserIds: ['user-alex'],
    priorityScore: null,
    priorityReason: null,
    due: null,
    recurrence: null,
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
  });
}

function Harness({ value }: { value: Card }) {
  const [open, setOpen] = useState<CardAddon | null>(null);
  return (
    <PanelAddOns
      card={value}
      users={[]}
      onPatch={async () => undefined}
      onCreateChecklist={async () => undefined}
      files={[]}
      onAddLink={async () => undefined}
      onDeleteLink={async () => undefined}
      onRenameLink={async () => undefined}
      onUploadAttachment={async () => undefined}
      onArchive={async () => undefined}
      onRescore={async () => undefined}
      activityOpen={false}
      onToggleActivity={() => undefined}
      timeZone="America/New_York"
      open={open}
      onOpenChange={setOpen}
    />
  );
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

function renderAddOns(value: Card): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<Harness value={value} />);
  });
  const nav = container.querySelector('nav[aria-label="Add to card"]');
  if (!(nav instanceof HTMLElement)) {
    throw new Error('Add to card nav missing');
  }
  return nav;
}

function accessibleName(button: HTMLButtonElement): string {
  return button.getAttribute('aria-label') ?? button.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

function buttonsNamed(scope: ParentNode, name: string): HTMLButtonElement[] {
  return [...scope.querySelectorAll('button')].filter(
    (button): button is HTMLButtonElement =>
      button instanceof HTMLButtonElement && accessibleName(button) === name,
  );
}

function sideButtonLabels(nav: ParentNode): string[] {
  return [...nav.querySelectorAll(':scope > ul > li > button')].map((button) =>
    button instanceof HTMLButtonElement ? accessibleName(button) : '',
  );
}

function openSchedule(nav: HTMLElement): HTMLElement {
  const [schedule] = buttonsNamed(nav, 'Schedule');
  if (!schedule) {
    throw new Error('Schedule button missing');
  }
  act(() => {
    schedule.click();
  });
  const region = nav.querySelector('[role="region"][aria-label="Schedule"]');
  if (!(region instanceof HTMLElement)) {
    throw new Error('Schedule region missing');
  }
  return region;
}

describe('desktop Schedule add-on', () => {
  it('replaces Dates, Repeat, Snooze, and Follow-up with one Schedule popover on a To-Do card', () => {
    const nav = renderAddOns(card('todo'));

    expect(buttonsNamed(nav, 'Schedule')).toHaveLength(1);
    expect(buttonsNamed(nav, 'Dates')).toHaveLength(0);
    expect(buttonsNamed(nav, 'Repeat')).toHaveLength(0);
    expect(buttonsNamed(nav, 'Snooze')).toHaveLength(0);
    expect(buttonsNamed(nav, 'Follow-up')).toHaveLength(0);
    expect(sideButtonLabels(nav)).toEqual([
      'Members',
      'Tags',
      'Schedule',
      'Checklist',
      'Attachment',
      'Actions',
    ]);

    const region = openSchedule(nav);
    expect(region.querySelector('#panel-due')).toBeInstanceOf(HTMLInputElement);
    expect(region.querySelector('label[for="panel-due"]')?.textContent).toBe('Due date');
    expect(region.querySelector('#panel-waiting-on-person')).toBeInstanceOf(HTMLInputElement);
    expect(region.querySelector('#panel-waiting-on-reason')).toBeInstanceOf(HTMLInputElement);
    expect(region.querySelector('#panel-check-back')).toBeNull();
    expect(region.querySelector('#panel-next-action')).toBeInstanceOf(HTMLInputElement);
    expect(region.querySelector('select[aria-label="Repeat"]')).toBeInstanceOf(HTMLSelectElement);
    expect(
      [...region.querySelectorAll('label')].some((label) => label.textContent?.trim() === 'Repeat'),
    ).toBe(false);
    const followUpRadio = region.querySelector(
      'input[type="radio"][name="panel-next-action-reason"][value="follow_up"]',
    ) as HTMLInputElement | null;
    expect(followUpRadio?.disabled).toBe(true);
    expect([...region.querySelectorAll('h3')].map((heading) => heading.textContent)).toEqual([
      'Due',
      'Next action',
      'Repeat',
    ]);
    expect(region.className).toContain('w-72');
    expect(region.className).toContain('max-h-[min(32rem,70vh)]');
    expect(region.className).toContain('overflow-y-auto');
  });

  it('enables the Follow up reason radio inside Schedule on a Blocked card with no separate side button', () => {
    const nav = renderAddOns(card('blocked'));

    expect(buttonsNamed(nav, 'Schedule')).toHaveLength(1);
    expect(buttonsNamed(nav, 'Follow-up')).toHaveLength(0);
    expect(sideButtonLabels(nav)).toEqual([
      'Members',
      'Tags',
      'Schedule',
      'Checklist',
      'Attachment',
      'Actions',
    ]);

    const region = openSchedule(nav);
    const followUpRadio = region.querySelector(
      'input[type="radio"][name="panel-next-action-reason"][value="follow_up"]',
    ) as HTMLInputElement | null;
    expect(followUpRadio?.disabled).toBe(false);
  });
});

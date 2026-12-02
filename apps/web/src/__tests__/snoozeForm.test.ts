/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { CardSchema, isCardDeferred, type Card } from '@agent-kanban/shared';
import { SnoozeForm } from '../components/PanelAddOnForms.js';
import { formatSnoozeUntil } from '../lib/scheduleUi.js';

const NY = 'America/New_York';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function card(partial: Partial<Card> & Pick<Card, 'id' | 'title'>): Card {
  return CardSchema.parse({
    status: 'todo',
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
    ...partial,
  });
}

async function renderForm(
  value: Card,
): Promise<{ text: () => string; unmount: () => Promise<void> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(SnoozeForm, {
        card: value,
        disabled: false,
        timeZone: NY,
        onPatch: async () => {},
      }),
    );
  });
  return {
    text: () => host.textContent ?? '',
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

describe('SnoozeForm', () => {
  it('shows the snooze-until datetime the chip summarizes and keeps the actions', async () => {
    const wake = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
    wake.setUTCMinutes(0, 0, 0);
    const deferUntil = wake.toISOString();
    const view = await renderForm(card({ id: 'card-snoozed', title: 'Snoozed fern', deferUntil }));

    expect(view.text()).toContain(`Snoozed until ${formatSnoozeUntil(deferUntil, NY)}`);
    expect(view.text()).toContain('Tomorrow 9 AM');
    expect(view.text()).toContain('Next Monday');
    expect(view.text()).toContain('+7 days');
    expect(view.text()).toContain('Custom');
    expect(view.text()).toContain('Wake now');
    await view.unmount();
  });

  it('omits the snooze-until line when the card is awake', async () => {
    const view = await renderForm(card({ id: 'card-awake', title: 'Awake fern' }));

    expect(view.text()).not.toContain('Snoozed until');
    expect(view.text()).not.toContain('Wake now');
    expect(view.text()).toContain('Tomorrow 9 AM');
    await view.unmount();
  });

  it('omits the snooze-until line after the wake time, matching a hidden chip', async () => {
    const deferUntil = new Date(Date.now() - 60_000).toISOString();
    const elapsed = card({ id: 'card-elapsed', title: 'Elapsed fern', deferUntil });
    const view = await renderForm(elapsed);

    expect(isCardDeferred(elapsed, new Date())).toBe(false);
    expect(view.text()).not.toContain('Snoozed until');
    expect(view.text()).toContain('Wake now');
    await view.unmount();
  });
});

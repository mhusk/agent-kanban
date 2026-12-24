/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  ListCursorProvider,
  useCardCursor,
  useRegisterListCursor,
} from '../hooks/useListKeyboardNav.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function TestCardRow({ id }: { id: string }) {
  const cursor = useCardCursor(id);
  return <li {...cursor.rowProps}>{id}</li>;
}

function TestList({ ids }: { ids: readonly string[] }) {
  useRegisterListCursor({
    orderedIds: ids,
    cards: [],
    selectedIds: [],
    toggleCard: () => undefined,
    clearSelection: () => undefined,
  });
  return (
    <ul>
      {ids.map((id) => (
        <TestCardRow key={id} id={id} />
      ))}
    </ul>
  );
}

function OverlayHarness() {
  const [showOverlay, setShowOverlay] = useState(false);
  return (
    <MemoryRouter>
      <ListCursorProvider>
        <button type="button" onClick={() => setShowOverlay((open) => !open)}>
          Toggle overlay
        </button>
        <TestList ids={['base-1', 'base-2']} />
        {showOverlay ? <TestList ids={['overlay-1', 'overlay-2']} /> : null}
      </ListCursorProvider>
    </MemoryRouter>
  );
}

async function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(element);
  });
  return {
    host,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    },
  };
}

describe('useListKeyboardNav', () => {
  it('ignores synthetic mouseenter and deduplicates stationary mousemove', async () => {
    const view = await mount(
      createElement(
        MemoryRouter,
        null,
        createElement(
          ListCursorProvider,
          null,
          createElement(TestList, { ids: ['card-alpha', 'card-bravo'] }),
        ),
      ),
    );

    const alpha = view.host.querySelector('[data-card-row="card-alpha"]');
    const bravo = view.host.querySelector('[data-card-row="card-bravo"]');
    expect(alpha).toBeTruthy();
    expect(bravo).toBeTruthy();

    await act(async () => {
      alpha?.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    });
    expect(alpha?.getAttribute('data-list-cursor')).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    expect(alpha?.getAttribute('data-list-cursor')).toBe('true');
    expect(bravo?.getAttribute('data-list-cursor')).toBeNull();

    await act(async () => {
      bravo?.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 120, clientY: 240 }),
      );
    });
    expect(bravo?.getAttribute('data-list-cursor')).toBe('true');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    });
    expect(alpha?.getAttribute('data-list-cursor')).toBe('true');

    await act(async () => {
      bravo?.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 120, clientY: 240 }),
      );
    });
    expect(alpha?.getAttribute('data-list-cursor')).toBe('true');
    expect(bravo?.getAttribute('data-list-cursor')).toBeNull();

    await view.unmount();
  });

  it('restores the underlying list registration when an overlay list unmounts', async () => {
    const view = await mount(createElement(OverlayHarness));
    const toggle = view.host.querySelector('button');
    expect(toggle).toBeTruthy();

    await act(async () => {
      toggle?.click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    expect(
      view.host.querySelector('[data-card-row="overlay-1"]')?.getAttribute('data-list-cursor'),
    ).toBe('true');

    await act(async () => {
      toggle?.click();
    });
    expect(view.host.querySelector('[data-card-row="overlay-1"]')).toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    expect(
      view.host.querySelector('[data-card-row="base-1"]')?.getAttribute('data-list-cursor'),
    ).toBe('true');

    await view.unmount();
  });
});

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { Card } from '@agent-kanban/shared';
import { addCardLink, deleteCardLink } from '../../lib/api.js';
import { useAppAuth } from '../../lib/auth.js';

export function LinksSection({
  card,
  onError,
  onClearError,
  invalidateCardData,
}: {
  card: Card;
  onError: (err: unknown) => void;
  onClearError: () => void;
  invalidateCardData: () => Promise<void>;
}) {
  const { getAccessToken } = useAppAuth();
  const cardId = card.id;

  const [newLinkUrl, setNewLinkUrl] = useState('');
  const [newLinkLabel, setNewLinkLabel] = useState('');

  const addLinkMutation = useMutation({
    mutationFn: ({ url, label }: { url: string; label?: string }) =>
      addCardLink(getAccessToken, cardId, {
        url,
        ...(label ? { label } : {}),
      }),
    onSuccess: async () => {
      setNewLinkUrl('');
      setNewLinkLabel('');
      onClearError();
      await invalidateCardData();
    },
    onError,
  });

  const deleteLinkMutation = useMutation({
    mutationFn: (linkId: string) => deleteCardLink(getAccessToken, cardId, linkId),
    onSuccess: async () => {
      onClearError();
      await invalidateCardData();
    },
    onError,
  });

  // Links
  return (
    <section
      aria-labelledby="links-heading"
      className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
    >
      <h2
        id="links-heading"
        className="text-sm font-semibold tracking-wide text-slate-600 uppercase"
      >
        Links ({card.links.length})
      </h2>

      {card.links.length > 0 ? (
        <ul className="space-y-2">
          {card.links.map((link) => (
            <li
              key={link.id}
              className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 px-3 py-2"
            >
              <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="min-w-0 flex-1 truncate text-sm font-medium text-sky-700 underline"
              >
                {link.label ?? link.url}
              </a>
              <button
                type="button"
                aria-label={`Remove link ${link.label ?? link.url}`}
                onClick={() => deleteLinkMutation.mutate(link.id)}
                className="min-h-9 shrink-0 rounded-lg px-2.5 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-rose-700"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          const url = newLinkUrl.trim();
          if (url) {
            addLinkMutation.mutate({
              url,
              label: newLinkLabel.trim() || undefined,
            });
          }
        }}
        className="grid grid-cols-1 gap-2 sm:grid-cols-3"
      >
        <input
          type="url"
          aria-label="Link URL"
          placeholder="https://example.test/…"
          value={newLinkUrl}
          onChange={(event) => setNewLinkUrl(event.target.value)}
          className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-sm sm:col-span-2"
        />
        <input
          type="text"
          aria-label="Link label"
          placeholder="Optional label"
          value={newLinkLabel}
          onChange={(event) => setNewLinkLabel(event.target.value)}
          className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-sm"
        />
        <div className="sm:col-span-3 sm:flex sm:justify-end">
          <button
            type="submit"
            disabled={addLinkMutation.isPending}
            className="min-h-11 w-full rounded-xl border border-slate-300 bg-white px-4 text-xs font-semibold text-slate-800 hover:bg-slate-100 sm:w-auto"
          >
            Add link
          </button>
        </div>
      </form>
    </section>
  );
}

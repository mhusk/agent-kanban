import { useEffect, useState, type FormEvent, type MutableRefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchTags, isApiError, renameTag } from '../../lib/api.js';
import { invalidateCardsAndTags } from '../../hooks/useFilteredCards.js';
import { useAppAuth } from '../../lib/auth.js';
import {
  TAGS_QUERY_KEY,
  canonicalTagName,
  describeTagRenameResult,
  formatTagCountLabel,
} from '../../lib/tagPicker.js';
import { newIdempotencyKey, type SettingsEscapeControls } from './settingsShared.js';

export function TagManagerSection({
  escapeControlsRef,
}: {
  escapeControlsRef: MutableRefObject<SettingsEscapeControls>;
}) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();

  const tagsQuery = useQuery({
    queryKey: TAGS_QUERY_KEY,
    queryFn: ({ signal }) => fetchTags(getAccessToken, signal),
  });

  const [tagAction, setTagAction] = useState<
    { mode: 'rename'; tag: string } | { mode: 'remove'; tag: string } | null
  >(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [tagStatus, setTagStatus] = useState<string | null>(null);
  const [tagError, setTagError] = useState<string | null>(null);

  useEffect(() => {
    const controls = escapeControlsRef.current;
    controls.tagActionOpen = {
      isOpen: () => tagAction !== null,
      cancel: () => setTagAction(null),
    };
    return () => {
      controls.tagActionOpen = { isOpen: () => false, cancel: () => {} };
    };
  }, [escapeControlsRef, tagAction]);

  const renameTagMutation = useMutation({
    mutationFn: (payload: { fromTag: string; toTag: string | null; destinationExisted: boolean }) =>
      renameTag(
        getAccessToken,
        { fromTag: payload.fromTag, toTag: payload.toTag },
        newIdempotencyKey(),
      ),
    onSuccess: async (result, variables) => {
      setTagError(null);
      setTagStatus(describeTagRenameResult(result, variables.destinationExisted));
      setTagAction(null);
      setRenameDraft('');
      await Promise.all([
        invalidateCardsAndTags(queryClient),
        queryClient.invalidateQueries({ queryKey: ['card'] }),
      ]);
    },
    onError: (err) => {
      setTagStatus(null);
      setTagError(isApiError(err) ? err.message : 'Unable to update that tag.');
    },
  });

  const handleRenameTag = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (tagAction?.mode !== 'rename') {
      return;
    }
    const next = canonicalTagName(renameDraft);
    if (!next) {
      setTagStatus(null);
      setTagError('Enter a tag name up to 50 characters.');
      return;
    }
    if (next === tagAction.tag) {
      setTagStatus(null);
      setTagError('Choose a different tag name.');
      return;
    }
    setTagError(null);
    renameTagMutation.mutate({
      fromTag: tagAction.tag,
      toTag: next,
      destinationExisted: (tagsQuery.data ?? []).some((item) => item.tag === next),
    });
  };

  const householdTags = tagsQuery.data ?? [];

  return (
    <section
      aria-labelledby="tags-heading"
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div>
        <h2
          id="tags-heading"
          className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
        >
          Tags
        </h2>
        <p className="mt-1 text-xs text-slate-600">
          Rename, merge, or remove a tag on every card or note you can see.
        </p>
      </div>

      {tagError ? (
        <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {tagError}
        </p>
      ) : null}
      {tagStatus ? (
        <p
          role="status"
          className="rounded-xl bg-emerald-50 px-3 py-2 text-xs break-words text-emerald-900"
        >
          {tagStatus}
        </p>
      ) : null}

      {tagsQuery.isPending ? (
        <p className="text-xs text-slate-500">Loading tags…</p>
      ) : tagsQuery.isError ? (
        <p role="alert" className="text-xs text-rose-800">
          Unable to load tags.
        </p>
      ) : householdTags.length === 0 ? (
        <p className="text-xs text-slate-500">
          No tags yet. Tags show up here after they are added to a card or a note.
        </p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {householdTags.map((summary) => {
            const isRenaming = tagAction?.mode === 'rename' && tagAction.tag === summary.tag;
            const isRemoving = tagAction?.mode === 'remove' && tagAction.tag === summary.tag;
            return (
              <li key={summary.tag} className="space-y-2 py-3">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium break-all text-slate-900">#{summary.tag}</p>
                    <p className="text-xs text-slate-500 tabular-nums">
                      {formatTagCountLabel(summary)}
                    </p>
                  </div>
                  {!isRenaming && !isRemoving ? (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setTagAction({ mode: 'rename', tag: summary.tag });
                          setRenameDraft('');
                          setTagError(null);
                        }}
                        className="min-h-10 rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-100"
                      >
                        Rename / Merge
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTagAction({ mode: 'remove', tag: summary.tag });
                          setTagError(null);
                        }}
                        className="min-h-10 rounded-lg border border-rose-200 bg-white px-3 text-xs font-medium text-rose-700 hover:bg-rose-50"
                      >
                        Remove
                      </button>
                    </div>
                  ) : null}
                </div>

                {isRenaming ? (
                  <form onSubmit={handleRenameTag} className="space-y-2">
                    <div>
                      <label
                        htmlFor="rename-tag-input"
                        className="block text-xs font-medium text-slate-700"
                      >
                        New tag name
                      </label>
                      <input
                        id="rename-tag-input"
                        type="text"
                        required
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={renameDraft}
                        onChange={(event) => setRenameDraft(event.target.value)}
                        placeholder="shopping"
                        className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
                      />
                    </div>
                    <p className="text-xs text-slate-500">
                      Renames #{summary.tag} on every visible card. If the new name already exists,
                      those cards are merged into it.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="submit"
                        disabled={renameTagMutation.isPending}
                        className="min-h-10 rounded-lg bg-slate-900 px-3 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
                      >
                        {renameTagMutation.isPending ? 'Saving…' : 'Confirm rename'}
                      </button>
                      <button
                        type="button"
                        disabled={renameTagMutation.isPending}
                        onClick={() => setTagAction(null)}
                        className="min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : null}

                {isRemoving ? (
                  <div className="space-y-2">
                    <p className="text-xs break-words text-slate-700">
                      Remove #{summary.tag} from {summary.totalCount} visible{' '}
                      {summary.totalCount === 1 ? 'card' : 'cards'}?
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={renameTagMutation.isPending}
                        onClick={() =>
                          renameTagMutation.mutate({
                            fromTag: summary.tag,
                            toTag: null,
                            destinationExisted: false,
                          })
                        }
                        className="min-h-10 rounded-lg bg-rose-700 px-3 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-60"
                      >
                        {renameTagMutation.isPending ? 'Removing…' : 'Confirm remove'}
                      </button>
                      <button
                        type="button"
                        disabled={renameTagMutation.isPending}
                        onClick={() => setTagAction(null)}
                        className="min-h-10 rounded-lg border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

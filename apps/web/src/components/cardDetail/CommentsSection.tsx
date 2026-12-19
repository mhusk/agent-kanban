import { useState } from 'react';
import { useMutation, type UseQueryResult } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import type { Activity, AgentConnection, Comment, User } from '@agent-kanban/shared';
import { createCardComment } from '../../lib/api.js';
import { useAppAuth } from '../../lib/auth.js';
import { formatActivitySummary, formatActorLabel } from '../../lib/format.js';
import { MentionTextarea } from '../MentionTextarea.js';
import { formatDateTime, renderCommentText } from './cardDetailUtils.js';

export function CommentsSection({
  user,
  cardId,
  comments,
  activity,
  commentsQuery,
  activityQuery,
  mentionUsers,
  mentionConnections,
  knownHandles,
  usersById,
  onError,
  onClearError,
  invalidateCardData,
}: {
  user: User;
  cardId: string;
  comments: readonly Comment[];
  activity: readonly Activity[];
  commentsQuery: UseQueryResult<Comment[]>;
  activityQuery: UseQueryResult<{ activity: Activity[]; nextCursor: string | null }>;
  mentionUsers: readonly User[];
  mentionConnections: readonly AgentConnection[];
  knownHandles: ReadonlySet<string>;
  usersById: ReadonlyMap<string, User>;
  onError: (err: unknown) => void;
  onClearError: () => void;
  invalidateCardData: () => Promise<void>;
}) {
  const { getAccessToken } = useAppAuth();
  const [commentText, setCommentText] = useState('');

  const postCommentMutation = useMutation({
    mutationFn: (text: string) => createCardComment(getAccessToken, cardId, text),
    onSuccess: async () => {
      setCommentText('');
      onClearError();
      await invalidateCardData();
    },
    onError,
  });

  return (
    <>
      {/* Comments */}
      <section
        aria-labelledby="comments-heading"
        className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
      >
        <h2
          id="comments-heading"
          className="text-sm font-semibold tracking-wide text-slate-600 uppercase"
        >
          Comments ({comments.length})
        </h2>

        {comments.length > 0 ? (
          <ul className="space-y-2.5">
            {comments.map((comment) => (
              <li
                key={comment.id}
                className="rounded-xl border border-slate-100 bg-slate-50 px-3.5 py-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-slate-900">
                    {formatActorLabel(comment, usersById)}
                  </span>
                  <span className="text-slate-500">{formatDateTime(comment.createdAt)}</span>
                </div>
                <p className="mt-1 text-sm whitespace-pre-wrap wrap-break-word text-slate-800">
                  {renderCommentText(comment.text, knownHandles)}
                </p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-slate-500">No comments yet.</p>
        )}

        <form
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = commentText.trim();
            if (trimmed) {
              postCommentMutation.mutate(trimmed);
            }
          }}
          className="space-y-2 pt-1"
        >
          <MentionTextarea
            ariaLabel="Add a comment"
            rows={2}
            value={commentText}
            onChange={setCommentText}
            users={mentionUsers}
            connections={mentionConnections}
            placeholder={`Write a comment… type @ to mention (signed in as @${user.handle})`}
          />
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={postCommentMutation.isPending}
              className="min-h-11 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {postCommentMutation.isPending ? 'Posting…' : 'Post comment'}
            </button>
          </div>
        </form>
      </section>

      {/* Collapsible Activity Log (native <details> without heading inside <summary>) */}
      <div className="relative rounded-2xl border border-slate-200 bg-white shadow-xs">
        <button
          type="button"
          aria-label="Refresh activity log"
          disabled={activityQuery.isFetching || commentsQuery.isFetching}
          onClick={() => {
            void Promise.all([activityQuery.refetch(), commentsQuery.refetch()]);
          }}
          className="absolute top-2.5 right-3 inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-60"
        >
          <RefreshCw
            className={[
              'h-3.5 w-3.5 shrink-0',
              activityQuery.isFetching || commentsQuery.isFetching ? 'animate-spin' : '',
            ].join(' ')}
            aria-hidden="true"
          />
          Refresh
        </button>

        <details className="p-4">
          <summary className="cursor-pointer list-none pr-24 text-sm font-semibold text-slate-800">
            Activity Log ({activity.length})
          </summary>
          {activity.length === 0 ? (
            <p className="mt-3 text-xs text-slate-500">No activity recorded yet.</p>
          ) : (
            <ul className="mt-3 space-y-2.5 border-t border-slate-100 pt-3">
              {activity.map((entry) => {
                const summary = formatActivitySummary(entry, usersById);
                return (
                  <li key={entry.id} className="text-xs text-slate-700">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span>
                        <strong className="font-semibold text-slate-900">
                          {formatActorLabel(entry, usersById)}
                        </strong>{' '}
                        {summary.headline}{' '}
                        <code className="rounded bg-slate-100 px-1 py-0.5 text-[10px] text-slate-500">
                          {entry.action}
                        </code>
                      </span>
                      <span className="shrink-0 text-slate-500">
                        {formatDateTime(entry.createdAt)}
                      </span>
                    </div>
                    {summary.details.length > 0 ? (
                      <ul className="mt-1 space-y-0.5 pl-3 text-slate-600">
                        {summary.details.map((detail, idx) => (
                          <li key={idx}>• {detail}</li>
                        ))}
                      </ul>
                    ) : null}
                    {entry.note ? (
                      <p className="mt-0.5 pl-3 text-slate-600">Note: {entry.note}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </details>
      </div>
    </>
  );
}

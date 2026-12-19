import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { User, UserRole } from '@agent-kanban/shared';
import { createHouseholdUser, fetchHouseholdUsers, isApiError } from '../../lib/api.js';
import { useAppAuth } from '../../lib/auth.js';
import { Select } from '../Select.js';

export function HouseholdMembersSection({ user }: { user: User }) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  // Add household member form (admin only)
  const [memberName, setMemberName] = useState('');
  const [memberEmail, setMemberEmail] = useState('');
  const [memberHandle, setMemberHandle] = useState('');
  const [memberRole, setMemberRole] = useState<UserRole>('member');
  const [memberError, setMemberError] = useState<string | null>(null);
  const [memberSaved, setMemberSaved] = useState<string | null>(null);

  const addMemberMutation = useMutation({
    mutationFn: () =>
      createHouseholdUser(getAccessToken, {
        displayName: memberName.trim(),
        email: memberEmail.trim(),
        handle: memberHandle.trim(),
        role: memberRole,
      }),
    onSuccess: (created) => {
      setMemberName('');
      setMemberEmail('');
      setMemberHandle('');
      setMemberRole('member');
      setMemberError(null);
      setMemberSaved(`Added ${created.displayName} (@${created.handle}).`);
      void queryClient.invalidateQueries({ queryKey: ['users'] });
    },
    onError: (err) => {
      setMemberSaved(null);
      setMemberError(isApiError(err) ? err.message : 'Unable to add household member.');
    },
  });

  const handleAddMember = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMemberError(null);
    setMemberSaved(null);
    addMemberMutation.mutate();
  };

  const users = usersQuery.data ?? [];

  // Household Roster
  return (
    <section
      aria-labelledby="roster-heading"
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <h2
        id="roster-heading"
        className="text-sm font-semibold tracking-wide text-slate-500 uppercase"
      >
        Household Roster ({users.length})
      </h2>

      {usersQuery.isPending ? (
        <p className="text-xs text-slate-500">Loading household members…</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {users.map((member) => (
            <li
              key={member.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
            >
              <div className="min-w-0">
                <p className="font-medium text-slate-900">
                  {member.displayName}{' '}
                  <span className="text-xs font-normal text-slate-500">@{member.handle}</span>
                </p>
                <p className="truncate text-xs text-slate-500">{member.email}</p>
              </div>
              <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700 capitalize">
                {member.role}
              </span>
            </li>
          ))}
        </ul>
      )}

      {user.role === 'admin' ? (
        <form onSubmit={handleAddMember} className="space-y-3 border-t border-slate-100 pt-4">
          <h3 className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
            Add household member
          </h3>

          {memberError ? (
            <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-800">
              {memberError}
            </p>
          ) : null}
          {memberSaved ? (
            <p
              role="status"
              className="rounded-xl bg-emerald-50 px-3 py-2 text-xs text-emerald-900"
            >
              {memberSaved}
            </p>
          ) : null}

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label htmlFor="member-name" className="block text-xs font-medium text-slate-700">
                Display name
              </label>
              <input
                id="member-name"
                type="text"
                required
                value={memberName}
                onChange={(event) => setMemberName(event.target.value)}
                placeholder="Taylor Rivera"
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="member-email" className="block text-xs font-medium text-slate-700">
                Email
              </label>
              <input
                id="member-email"
                type="email"
                required
                value={memberEmail}
                onChange={(event) => setMemberEmail(event.target.value)}
                placeholder="taylor@example.test"
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="member-handle" className="block text-xs font-medium text-slate-700">
                Handle
              </label>
              <input
                id="member-handle"
                type="text"
                required
                value={memberHandle}
                onChange={(event) => setMemberHandle(event.target.value)}
                placeholder="taylor"
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="member-role" className="block text-xs font-medium text-slate-700">
                Role
              </label>
              <Select
                id="member-role"
                value={memberRole}
                onChange={(event) => setMemberRole(event.target.value as UserRole)}
                wrapperClassName="mt-1 w-full"
              >
                <option value="member">Member</option>
                <option value="admin">Admin</option>
              </Select>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={addMemberMutation.isPending}
              className="min-h-11 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
            >
              {addMemberMutation.isPending ? 'Adding…' : 'Add member'}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}

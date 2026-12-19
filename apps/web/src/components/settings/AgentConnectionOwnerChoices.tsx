import type { AgentConnection } from '@agent-kanban/shared';
import { connectionOwnerLabel, ownerConnectionChoices } from '../../lib/webhookOwner.js';

export function AgentConnectionOwnerChoices({
  name,
  connections,
  value,
  onChange,
  includeConnectionId,
}: {
  name: string;
  connections: readonly AgentConnection[];
  value: string;
  onChange: (connectionId: string) => void;
  includeConnectionId: string | null;
}) {
  const choices = ownerConnectionChoices(connections, includeConnectionId);
  const knownIds = new Set(choices.map((connection) => connection.id));
  const showStoredFallback = value.length > 0 && !knownIds.has(value);

  return (
    <fieldset className="space-y-1.5">
      <legend className="text-xs font-medium text-slate-700">Agent connection</legend>
      <p className="text-xs text-slate-600">
        Owns this webhook. An @mention of this agent delivers card.commented here, even when that
        event is not selected.
      </p>
      {choices.length === 0 && !showStoredFallback ? (
        <p className="text-xs text-slate-500">No active agent connections yet.</p>
      ) : (
        <div className="flex flex-col gap-1">
          <label className="inline-flex min-h-10 items-center gap-2 text-xs text-slate-800">
            <input
              type="radio"
              name={name}
              value=""
              checked={value === ''}
              onChange={() => onChange('')}
              className="h-4 w-4 accent-sky-700"
            />
            <span>None</span>
          </label>
          {choices.map((connection) => {
            const inputId = `${name}-${connection.id}`;
            return (
              <label
                key={connection.id}
                htmlFor={inputId}
                className="inline-flex min-h-10 items-center gap-2 text-xs text-slate-800"
              >
                <input
                  id={inputId}
                  type="radio"
                  name={name}
                  value={connection.id}
                  checked={value === connection.id}
                  onChange={() => onChange(connection.id)}
                  className="h-4 w-4 accent-sky-700"
                />
                <span>{connectionOwnerLabel(connection)}</span>
              </label>
            );
          })}
          {showStoredFallback ? (
            <label className="inline-flex min-h-10 items-center gap-2 text-xs text-slate-800">
              <input
                type="radio"
                name={name}
                value={value}
                checked
                onChange={() => onChange(value)}
                className="h-4 w-4 accent-sky-700"
              />
              <span>{value}</span>
            </label>
          ) : null}
        </div>
      )}
    </fieldset>
  );
}

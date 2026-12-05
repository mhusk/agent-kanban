import { Calendar } from 'lucide-react';
import { formatChecklistItemDue } from '../lib/format.js';

const hoverUntilSet =
  '[@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/item:opacity-100 [@media(hover:hover)]:group-focus-within/item:opacity-100 focus-within:opacity-100';

export function ChecklistItemDue({
  itemText,
  due,
  checked,
  onChange,
  size,
}: {
  itemText: string;
  due: string | null;
  checked: boolean;
  onChange: (due: string | null) => void;
  size: 'compact' | 'comfortable';
}) {
  const label = due ? formatChecklistItemDue(due) : null;
  const comfortable = size === 'comfortable';

  return (
    <span
      data-due-affordance={label ? 'date' : 'icon'}
      className={[
        'relative inline-flex shrink-0 items-center justify-center',
        comfortable ? 'min-h-11' : 'h-7',
        label ? (comfortable ? 'px-2 text-sm' : 'px-1.5 text-xs') : comfortable ? 'w-11' : 'w-7',
        label ? '' : hoverUntilSet,
      ].join(' ')}
    >
      {label ? (
        <span
          aria-hidden="true"
          className={[
            'font-medium tabular-nums',
            checked ? 'text-slate-400 line-through' : 'text-slate-600',
          ].join(' ')}
        >
          {label}
        </span>
      ) : (
        <Calendar
          aria-hidden="true"
          className={comfortable ? 'h-4 w-4 text-slate-500' : 'h-3.5 w-3.5 text-slate-500'}
        />
      )}
      {/* Invisible so an unset item does not show the browser's date text. */}
      <input
        type="date"
        aria-label={label ? `Due date for ${itemText}` : `Set due date for ${itemText}`}
        value={due ?? ''}
        onChange={(event) => {
          const value = event.target.value;
          onChange(value.length > 0 ? value : null);
        }}
        className="absolute inset-0 cursor-pointer opacity-0"
      />
    </span>
  );
}

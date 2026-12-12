import { Check, X } from 'lucide-react';

export type ChecklistItemMarkState = {
  checked: boolean;
  declined: boolean;
};

const unanswered: ChecklistItemMarkState = { checked: false, declined: false };

export function ChecklistItemMarks({
  itemText,
  checked,
  declined,
  size,
  onChange,
}: {
  itemText: string;
  checked: boolean;
  declined: boolean;
  size: 'compact' | 'comfortable';
  onChange: (marks: ChecklistItemMarkState) => void;
}) {
  const comfortable = size === 'comfortable';
  const buttonSize = comfortable ? 'h-11 w-11 rounded-xl' : 'h-8 w-8 rounded-lg';
  const iconSize = comfortable ? 'h-5 w-5' : 'h-4 w-4';

  return (
    <div className={['flex shrink-0 items-center', comfortable ? 'gap-1' : 'gap-0.5'].join(' ')}>
      <button
        type="button"
        aria-pressed={checked}
        aria-label={`Yes for ${itemText}`}
        onClick={() => {
          onChange(checked ? unanswered : { checked: true, declined: false });
        }}
        className={[
          'inline-flex shrink-0 items-center justify-center border',
          buttonSize,
          checked
            ? 'border-emerald-700 bg-emerald-600 text-white'
            : 'border-slate-300 bg-white text-emerald-700 hover:bg-emerald-50',
        ].join(' ')}
      >
        <Check className={iconSize} aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-pressed={declined}
        aria-label={`No for ${itemText}`}
        onClick={() => {
          onChange(declined ? unanswered : { checked: false, declined: true });
        }}
        className={[
          'inline-flex shrink-0 items-center justify-center border',
          buttonSize,
          declined
            ? 'border-rose-700 bg-rose-600 text-white'
            : 'border-slate-300 bg-white text-rose-700 hover:bg-rose-50',
        ].join(' ')}
      >
        <X className={iconSize} aria-hidden="true" />
      </button>
    </div>
  );
}

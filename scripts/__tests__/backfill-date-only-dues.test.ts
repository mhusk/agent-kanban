import { describe, expect, it } from 'vitest';
import { computeBackfillDueUpdate, parseBackfillArgs } from '../backfill-date-only-dues.js';

describe('backfill-date-only-dues', () => {
  it('normalizes legacy midnight UTC and non-midnight UTC dueHasTime: false strings', () => {
    expect(
      computeBackfillDueUpdate({ due: '2026-12-05T00:00:00.000Z', dueHasTime: false }),
    ).toEqual({
      from: '2026-12-05T00:00:00.000Z',
      to: '2026-12-05',
    });

    expect(
      computeBackfillDueUpdate({ due: '2026-12-05T10:00:00.000Z', dueHasTime: false }),
    ).toEqual({
      from: '2026-12-05T10:00:00.000Z',
      to: '2026-12-05',
    });
  });

  it('skips already-plain YYYY-MM-DD, timed dues, and null dues', () => {
    expect(computeBackfillDueUpdate({ due: '2026-11-30', dueHasTime: false })).toBeNull();
    expect(
      computeBackfillDueUpdate({ due: '2026-12-05T17:00:00-05:00', dueHasTime: true }),
    ).toBeNull();
    expect(computeBackfillDueUpdate({ due: null, dueHasTime: false })).toBeNull();
    expect(computeBackfillDueUpdate({ due: '2026-12-05T00:00:00.000Z' })).toBeNull();
  });

  it('defaults to dry-run unless --apply is passed', () => {
    expect(parseBackfillArgs([], {})).toEqual({
      apply: false,
      projectId: undefined,
      help: false,
    });
    expect(parseBackfillArgs(['--apply', '--project', 'demo-agent-kanban'], {})).toEqual({
      apply: true,
      projectId: 'demo-agent-kanban',
      help: false,
    });
  });
});

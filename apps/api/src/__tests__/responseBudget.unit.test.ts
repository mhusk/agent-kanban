import { describe, expect, it } from 'vitest';
import { fitToByteBudget } from '../lib/responseBudget.js';

describe('fitToByteBudget', () => {
  it('shortens long text without slicing a tracking number', () => {
    const trackingNumber = '1Z999AA10123456784';
    const fitted = fitToByteBudget(
      {
        trackingNumber,
        description: 'x'.repeat(5_000),
      },
      180,
    );

    expect(fitted.trackingNumber).toBe(trackingNumber);
    expect(fitted.textTrimmed).toBe(true);
    expect(fitted.description.length).toBeLessThan(5_000);
  });
});

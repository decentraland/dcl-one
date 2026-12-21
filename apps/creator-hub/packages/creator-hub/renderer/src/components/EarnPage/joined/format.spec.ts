import { describe, expect, it } from 'vitest';

import { formatUsdc } from './format';

describe('formatUsdc', () => {
  it.each([
    [22, '22'],
    [1842, '1,842'],
    [1842.5, '1,842.50'],
    [0.49, '0.49'],
    [0.05, '0.05'],
  ])('should show %s USDC as %s', (amount, shown) => {
    expect(formatUsdc(amount, 'en')).toBe(shown);
  });
});

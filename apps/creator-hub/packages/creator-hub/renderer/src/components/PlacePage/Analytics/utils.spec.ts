import { describe, expect, it } from 'vitest';

import {
  NO_VALUE,
  formatCount,
  formatDecimal,
  formatExportDate,
  formatPercentage,
  getRetentionColor,
} from './utils';

describe('formatCount', () => {
  it('should keep small counts exact', () => {
    expect(formatCount(127)).toBe('127');
  });

  it('should shorten large counts', () => {
    expect(formatCount(2000)).toBe('2K');
    expect(formatCount(1470)).toBe('1.47K');
  });

  it('should render missing data as a dash', () => {
    expect(formatCount(null)).toBe(NO_VALUE);
  });

  it('should keep a real zero distinct from missing data', () => {
    expect(formatCount(0)).toBe('0');
  });
});

describe('formatDecimal', () => {
  it('should keep up to two decimals', () => {
    expect(formatDecimal(106.7)).toBe('106.7');
    expect(formatDecimal(56)).toBe('56');
  });

  it('should keep a fractional concurrent-user average readable', () => {
    expect(formatDecimal(1.330414)).toBe('1.33');
  });

  it('should render missing data as a dash', () => {
    expect(formatDecimal(null)).toBe(NO_VALUE);
  });
});

describe('formatExportDate', () => {
  it('should render the export stamp as a plain date', () => {
    expect(formatExportDate('2026-08-12T00:17:01.099Z')).toMatch(/^\d{2}\/\d{2}\/\d{4}$/);
  });

  it('should render an unusable stamp as a dash rather than "Invalid Date"', () => {
    expect(formatExportDate('')).toBe(NO_VALUE);
    expect(formatExportDate('not-a-date')).toBe(NO_VALUE);
  });
});

describe('formatPercentage', () => {
  it('should append a percent sign', () => {
    expect(formatPercentage(35)).toBe('35%');
    expect(formatPercentage(10.25)).toBe('10.25%');
  });

  it('should render missing data as a dash', () => {
    expect(formatPercentage(null)).toBe(NO_VALUE);
  });
});

describe('getRetentionColor', () => {
  it('should read as positive at or above the Day 7 benchmark', () => {
    expect(getRetentionColor(35)).toBe('success.main');
    expect(getRetentionColor(20)).toBe('success.main');
  });

  it('should call out a value below the benchmark in the brand colour', () => {
    expect(getRetentionColor(12)).toBe('primary.main');
  });

  it('should hold Day 3 to the same benchmark as Day 7', () => {
    expect(getRetentionColor(19.99)).toBe('primary.main');
  });

  it('should not colour missing data', () => {
    expect(getRetentionColor(null)).toBeUndefined();
  });
});

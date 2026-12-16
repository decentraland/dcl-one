import { describe, expect, it } from 'vitest';

import type { LocationMetrics } from '/@/lib/metricsApi';

import { formatUsdc, metricValue } from './format';

const location = (values: Record<string, number>): LocationMetrics => ({
  x: 0,
  y: 0,
  location_key: '0,0',
  builder_project_id: null,
  metrics: Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      [
        { series: 'all', period: null, value },
        { series: 'desktop', period: null, value: value / 2 },
      ],
    ]),
  ),
});

describe('metricValue', () => {
  it('should read the whole-population series', () => {
    expect(
      metricValue(
        location({ active_playtime_seconds_range: 5400 }),
        'active_playtime_seconds_range',
      ),
    ).toBe(5400);
  });

  it('should be null when the metric is absent, never 0', () => {
    expect(
      metricValue(location({ unique_visits_30d: 4 }), 'active_playtime_seconds_range'),
    ).toBeNull();
  });

  it('should be null without metrics', () => {
    expect(metricValue(undefined, 'active_playtime_seconds_range')).toBeNull();
  });
});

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

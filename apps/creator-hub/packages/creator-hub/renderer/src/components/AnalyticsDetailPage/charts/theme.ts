/**
 * Shared chart palette. Colours are validated against the inner panel surface (#141316); re-run
 * `scripts/validate_palette.js` before adding or changing a series colour.
 */

export const SERIES_COLOR = '#ff2d55';

export const REFERENCE_HEADROOM = 1.25;

/**
 * Categorical hues for multi-series charts, in fixed order so a series keeps its colour. Validated all-pairs for
 * colour-vision deficiency; re-run `scripts/validate_palette.js` after any change.
 */
export const CATEGORICAL_COLORS = ['#6690f0', '#17a06f', '#c9761f'];

export const END_MARKER_RADIUS = 6;

export const CHART_HEIGHT = 351;

export const CHART_MARGIN = { left: 51, right: 40, top: 9, bottom: 26 };

export const FINAL_SERIES_ID = 'final';
export const SETTLING_SERIES_ID = 'settling';

export const seriesPaint = (gradientId?: string) =>
  gradientId ? `url(#${gradientId})` : SERIES_COLOR;

export const tickDateFormat = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
export const tooltipDateFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

export const fortnightlyTicks = (dates: number[]) =>
  dates.filter((_date, index) => index % 2 === 0);

export const percentTicks = (maxValue?: number) =>
  maxValue === 100 ? [0, 25, 50, 75, 100] : undefined;

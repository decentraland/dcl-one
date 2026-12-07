// The LAND price filter's slider (Figma `filter-price` on the LAND browse: 0 to 4,000,000 MANA). LAND prices
// span tens to millions of MANA, so the handle moves on a log scale and lands on round amounts.

export const LAND_PRICE_SLIDER_MAX = 4_000_000;
export const LAND_PRICE_SLIDER_STEPS = 1000;

const LOG_MAX = Math.log(LAND_PRICE_SLIDER_MAX + 1);

/** An amount kept to two significant digits (12,345 → 12,000), so a dragged handle shows a round price. */
function round2(n: number): number {
  if (n < 100) return Math.round(n);
  const unit = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.round(n / unit) * unit;
}

/** The MANA amount at a handle position, from 0 to `LAND_PRICE_SLIDER_STEPS`. */
export function landSliderPosToPrice(pos: number): number {
  if (pos <= 0) return 0;
  if (pos >= LAND_PRICE_SLIDER_STEPS) return LAND_PRICE_SLIDER_MAX;
  return Math.min(LAND_PRICE_SLIDER_MAX, round2(Math.exp((pos / LAND_PRICE_SLIDER_STEPS) * LOG_MAX) - 1));
}

/** The handle position for a MANA amount; amounts past the ends sit at the ends. */
export function landPriceToSliderPos(price: number): number {
  if (!(price > 0)) return 0;
  if (price >= LAND_PRICE_SLIDER_MAX) return LAND_PRICE_SLIDER_STEPS;
  return Math.round((Math.log(price + 1) / LOG_MAX) * LAND_PRICE_SLIDER_STEPS);
}

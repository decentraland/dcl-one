import { YGO_HIDDEN, YGO_SCROLL, YGO_VISIBLE } from '../../../../lib/sdk/ui-transform-constants';

export type OverflowFlag = 'scroll' | 'clip';

export interface OverflowFlags {
  scroll: boolean;
  clip: boolean;
  clipLocked: boolean;
}

export function overflowFlags(transform: Record<string, unknown> | null): OverflowFlags {
  const value = ((transform ?? {}).overflow as number | undefined) ?? YGO_VISIBLE;
  const scroll = value === YGO_SCROLL;
  return { scroll, clip: scroll || value === YGO_HIDDEN, clipLocked: scroll };
}

export function overflowPatch(
  flag: OverflowFlag,
  on: boolean,
  transform: Record<string, unknown> | null,
): Record<string, unknown> {
  if (flag === 'scroll' && on) return { overflow: YGO_SCROLL };
  const clip = flag === 'clip' ? on : overflowFlags(transform).clip;
  return { overflow: clip ? YGO_HIDDEN : YGO_VISIBLE };
}

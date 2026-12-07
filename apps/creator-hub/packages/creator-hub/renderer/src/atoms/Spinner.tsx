import type { ComponentPropsWithoutRef, CSSProperties } from 'react';
import { Spinner as SharedSpinner } from '@dcl/one-ui';

type SpinnerProps = {
  size?: number;
  color?: string;
  label?: string;
  ring?: 'wide';
  role?: ComponentPropsWithoutRef<'span'>['role'];
} & Omit<ComponentPropsWithoutRef<'span'>, 'role'>;

const COLORS: Record<string, string> = { inherit: 'currentColor', primary: 'var(--brand)' };

export default function Spinner({ color, ring, style, ...props }: SpinnerProps) {
  const appearance: CSSProperties & { '--spinner-arc'?: string } = { ...style };
  if (color) appearance['--spinner-arc'] = COLORS[color] ?? color;
  return (
    <SharedSpinner
      {...props}
      variant={ring === 'wide' ? 'wideArc' : 'arc'}
      style={appearance}
    />
  );
}

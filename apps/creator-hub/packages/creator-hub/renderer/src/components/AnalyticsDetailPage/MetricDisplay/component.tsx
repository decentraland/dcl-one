import type { ReactNode } from 'react';
import IconButton from '/@/atoms/IconButton';
import Text from '/@/atoms/Text';
import { Tooltip } from '@dcl/one-ui';

import { InfoOutlinedIcon } from '/@/atoms/icons-material';

import './styles.css';

export type Metric = {
  label: string;
  tooltip: string;
  value: ReactNode;
  unit?: string;
  color?: string;
};

const PALETTE_COLORS: Record<string, string> = {
  'success.main': 'var(--success)',
  'primary.main': 'var(--primary)',
};

export function MetricDisplay({ label, tooltip, value, unit, color }: Metric) {
  return (
    <div className="MetricDisplay">
      <div className="MetricLabel">
        <Text
          variant="body2"
          className="Label"
        >
          {label}
        </Text>
        <Tooltip
          label={tooltip}
          side="top"
          arrow
          portal
          keepInViewport
          snap
          maxWidth={300}
          tipClassName="MetricTooltip"
        >
          <IconButton
            className="MetricInfo"
            aria-label={tooltip}
          >
            <InfoOutlinedIcon />
          </IconButton>
        </Tooltip>
      </div>
      <Text
        variant="h4"
        as="p"
        className="MetricValue"
        style={{
          color: color ? (PALETTE_COLORS[color] ?? color) : 'var(--palette-neutral-softWhite)',
        }}
      >
        {value}
        {unit && <span className="MetricUnit"> {unit}</span>}
      </Text>
    </div>
  );
}

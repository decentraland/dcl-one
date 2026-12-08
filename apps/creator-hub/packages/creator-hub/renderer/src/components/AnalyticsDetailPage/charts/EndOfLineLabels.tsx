import type { LineChartScales } from '/@/atoms/LineChart';

import { END_MARKER_RADIUS } from './theme';

export type EndLabel = {
  key: string;
  date: number;
  value: number;
  color: string;
  text: string;
};

const MIN_LABEL_GAP = 18;

/**
 * Labels the end of each line. Labels that finish close together are nudged apart, with a thin leader back to their
 * own line, so a nudged label never reads as another line's.
 */
export function EndOfLineLabels({
  labels,
  scales,
}: {
  labels: EndLabel[];
  scales: LineChartScales;
}) {
  const { left, width, top, height } = scales.area;

  const positioned = labels
    .map(label => ({
      ...label,
      x: scales.x(label.date),
      y: scales.y(label.value),
    }))
    .filter(label => Number.isFinite(label.x) && Number.isFinite(label.y))
    .sort((a, b) => a.y - b.y);

  let lastLabelY = -Infinity;
  const laidOut = positioned.map(label => {
    const labelY = Math.max(label.y, lastLabelY + MIN_LABEL_GAP);
    lastLabelY = labelY;
    return {
      ...label,
      labelY: Math.min(Math.max(labelY, top + 8), top + height - 8),
    };
  });

  return (
    <g className="EndOfLineLabels">
      {laidOut.map(label => (
        <g key={label.key}>
          {Math.abs(label.labelY - label.y) > 1 && (
            <line
              x1={label.x + END_MARKER_RADIUS}
              y1={label.y}
              x2={label.x + 10}
              y2={label.labelY}
              stroke={label.color}
              strokeWidth={1}
              strokeOpacity={0.6}
            />
          )}
          <circle
            cx={label.x}
            cy={label.y}
            r={END_MARKER_RADIUS}
            fill={label.color}
            style={{ stroke: 'var(--black)' }}
            strokeWidth={2}
          />
          <text
            x={Math.min(label.x + 12, left + width + 12)}
            y={label.labelY}
            dominantBaseline="middle"
            className="EndOfLineLabelText"
          >
            {label.text}
          </text>
        </g>
      ))}
    </g>
  );
}

const SETTLED_LABEL_GAP = 14;

type SeriesPoint = { date: number; value: number };

export function SettlingEndMarks({
  end,
  lastFinal,
  paint,
  scales,
}: {
  end: SeriesPoint;
  lastFinal?: SeriesPoint & { text: string };
  paint: string;
  scales: LineChartScales;
}) {
  const at = ({ date, value }: SeriesPoint) => ({ x: scales.x(date), y: scales.y(value) });
  const endAt = at(end);
  const finalAt = lastFinal && at(lastFinal);

  return (
    <g className="EndOfLineLabels">
      {lastFinal && finalAt && (
        <>
          <circle
            cx={finalAt.x}
            cy={finalAt.y}
            r={END_MARKER_RADIUS}
            fill={paint}
            style={{ stroke: 'var(--black)' }}
            strokeWidth={2}
          />
          <text
            x={finalAt.x}
            y={finalAt.y - END_MARKER_RADIUS - SETTLED_LABEL_GAP}
            textAnchor="middle"
            className="EndOfLineLabelText Haloed"
          >
            {lastFinal.text}
          </text>
        </>
      )}
      <circle
        cx={endAt.x}
        cy={endAt.y}
        r={END_MARKER_RADIUS}
        style={{ fill: 'var(--black)' }}
        stroke={paint}
        strokeWidth={2}
      />
    </g>
  );
}

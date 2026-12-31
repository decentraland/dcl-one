import React, { useEffect, useRef, useState } from 'react';

import { RangeField } from '../../ui';
import type { ToolPanelProps } from '../../../lib/tools/types';
import { FALLOFF_KINDS } from '../../../lib/tools/terrain/brush';
import type { FalloffKind } from '../../../lib/tools/terrain/brush';
import {
  MAX_BRUSH_RADIUS,
  MIN_BRUSH_RADIUS,
  MIN_BRUSH_STRENGTH,
} from '../../../lib/tools/terrain/session';
import type { TerrainAction, TerrainState } from '../../../lib/tools/terrain/session';

import styles from './TerrainPanel.module.css';
import { Hint } from '../shared/Hint';

export type Props = ToolPanelProps<TerrainState, TerrainAction>;

export const numberOf = (e: { target: unknown }) => Number((e.target as HTMLInputElement).value);

/** How long a slider rests before its value is saved: one undo step per adjustment, not per pixel. */
const COMMIT_DELAY_MS = 400;

/**
 * A slider whose value saves once the creator stops moving it, for settings that rebake
 * the terrain. Shows its own value meanwhile.
 */
export const CommitRange: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  onCommit(value: number): void;
}> = ({ label, value, min, max, step, disabled, onCommit }) => {
  const [local, setLocal] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  useEffect(() => setLocal(value), [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <RangeField
      label={label}
      min={min}
      max={max}
      step={step}
      value={local}
      disabled={disabled}
      onChange={e => {
        const next = numberOf(e);
        setLocal(next);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          if (next !== value) commitRef.current(next);
        }, COMMIT_DELAY_MS);
      }}
    />
  );
};

/** A row of exclusive choices, as a radio group. */
export function Segmented<T extends string>(props: {
  label: string;
  options: { value: T; label: React.ReactNode; hint?: string }[];
  value: T;
  disabled?: boolean;
  onChange(value: T): void;
}) {
  return (
    <div
      className={styles.brushes}
      role="radiogroup"
      aria-label={props.label}
    >
      {props.options.map(option => (
        <Hint
          key={option.value}
          label={option.hint}
        >
          <button
            type="button"
            role="radio"
            aria-checked={props.value === option.value}
            disabled={props.disabled}
            className={styles.brush}
            onClick={() => props.onChange(option.value)}
          >
            {option.label}
          </button>
        </Hint>
      ))}
    </div>
  );
}

const FALLOFF_LABELS: Record<FalloffKind, { label: string; hint: string }> = {
  smooth: { label: 'Smooth', hint: 'Fades gently to the rim' },
  linear: { label: 'Linear', hint: 'Fades evenly: a cone' },
  sharp: { label: 'Sharp', hint: 'Strong in the middle: a peak' },
  flat: { label: 'Flat', hint: 'Even across, for plateaus and terraces' },
};

/** Size, strength and falloff, shared by the brushes. */
export const BrushBlock: React.FC<
  Props & { strength?: boolean; falloff?: boolean; sizeLabel?: string; basics?: boolean }
> = ({
  state,
  perform,
  strength = true,
  falloff = true,
  sizeLabel = 'Size (m)',
  basics = true,
}) => (
  <>
    {basics && (
      <RangeField
        label={sizeLabel}
        min={MIN_BRUSH_RADIUS}
        max={MAX_BRUSH_RADIUS}
        step={0.5}
        value={state.brush.radius}
        onChange={e => void perform({ type: 'setBrush', brush: { radius: numberOf(e) } })}
      />
    )}
    {basics && strength && (
      <RangeField
        label="Strength"
        min={MIN_BRUSH_STRENGTH}
        max={1}
        step={0.05}
        value={state.brush.strength}
        onChange={e => void perform({ type: 'setBrush', brush: { strength: numberOf(e) } })}
      />
    )}
    {falloff && (
      <Segmented
        label="Falloff"
        value={state.brush.falloff}
        options={FALLOFF_KINDS.map(kind => ({ value: kind, ...FALLOFF_LABELS[kind] }))}
        onChange={kind => void perform({ type: 'setBrush', brush: { falloff: kind } })}
      />
    )}
    <div className={styles.rowBetween}>
      <Hint label="Keep each stroke on a straight line through where it starts. X and Z switch it from the keyboard.">
        <span className={styles.label}>Stroke line</span>
      </Hint>
      <Segmented
        label="Stroke line"
        value={state.brush.axis}
        options={[
          { value: 'free', label: 'Free', hint: 'Strokes follow the pointer' },
          { value: 'x', label: 'X', hint: 'Keep strokes on an east–west line (X)' },
          { value: 'z', label: 'Z', hint: 'Keep strokes on a north–south line (Z)' },
        ]}
        onChange={axis => void perform({ type: 'setBrush', brush: { axis } })}
      />
    </div>
  </>
);

/**
 * The scene's triangle cost against its budget: ground and scattered copies in two colours,
 * amber from 80 %, red over.
 */
export const TriangleMeter: React.FC<{ state: TerrainState }> = ({ state }) => {
  const budget = Math.max(1, state.triangleBudget);
  const scattered = state.scatterTriangles + state.grassTriangles;
  const total = state.triangles + scattered;
  const share = total / budget;
  const level = share > 1 ? 'over' : share >= 0.8 ? 'near' : 'ok';
  const width = (n: number) => `${Math.min(100, (n / Math.max(budget, total)) * 100)}%`;
  const title =
    `Ground ${state.triangles.toLocaleString()} + scatter ` +
    `${state.scatterTriangles.toLocaleString()} + grass ${state.grassTriangles.toLocaleString()} ` +
    `of ${state.triangleBudget.toLocaleString()} triangles (10,000 per parcel)`;
  const overTextures = state.textures > state.textureBudget;
  const overMaterials = state.materials > state.materialBudget;
  const nearLimit = state.maxHeight > 0 && state.highest >= state.maxHeight * 0.9;
  return (
    <Hint label={title}>
      <div
        className={styles.meter}
        data-level={level}
      >
        <div
          className={styles.meterBar}
          role="meter"
          aria-label="Triangles"
          aria-valuemin={0}
          aria-valuemax={state.triangleBudget}
          aria-valuenow={total}
          aria-valuetext={title}
        >
          <span
            className={styles.meterGround}
            style={{ width: width(state.triangles) }}
          />
          <span
            className={styles.meterScatter}
            style={{ width: width(scattered) }}
          />
        </div>
        <span className={styles.meterText}>
          {total.toLocaleString()} / {state.triangleBudget.toLocaleString()} triangles
        </span>
        <Hint label="Textures and materials the terrain's models use, of what the scene may hold">
          <span
            className={styles.meterText}
            data-over={overTextures || overMaterials || undefined}
          >
            {state.textures} / {state.textureBudget} textures · {state.materials} /{' '}
            {state.materialBudget} materials
          </span>
        </Hint>
        {nearLimit && (
          <span
            className={styles.meterText}
            data-over
          >
            The highest ground ({state.highest.toFixed(1)} m) is near the{' '}
            {state.maxHeight.toFixed(1)} m limit.
          </span>
        )}
      </div>
    </Hint>
  );
};

/**
 * A hidden file input for one image, opened by a button of the panel. `input` goes in the
 * panel; `open` shows the system's file picker, and the same file may be picked again.
 */
export const useImagePicker = (
  label: string,
  onFile: (file: File) => void,
  accept = 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp',
) => {
  const ref = useRef<HTMLInputElement>(null);
  const input = (
    <input
      ref={ref}
      className={styles.fileInput}
      type="file"
      accept={accept}
      aria-label={label}
      onChange={e => {
        const file = e.target.files?.[0];
        if (file) onFile(file);
        e.target.value = '';
      }}
    />
  );
  return { open: () => ref.current?.click(), input };
};

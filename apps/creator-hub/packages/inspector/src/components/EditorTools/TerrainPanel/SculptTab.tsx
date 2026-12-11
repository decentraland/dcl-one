import React, { useState } from 'react';

import { TbTrash } from 'react-icons/tb';

import { Button } from '../../Button';
import { Accordion, CheckboxField, RangeField, TextField } from '../../ui';
import type { SculptKind } from '../../../lib/tools/terrain/session';
import { MAX_STAMP_HEIGHT } from '../../../lib/tools/terrain/session';
import { MAX_HOLE_WALL } from '../../../lib/tools/terrain/codec';
import type { StampMode } from '../../../lib/tools/terrain/stamps';
import { MasksBlock, useFilePicker } from './advanced';
import { BrushBlock, CommitRange, Segmented, numberOf } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';

const SCULPT: { value: SculptKind; label: string; hint: string }[] = [
  { value: 'raise', label: 'Raise', hint: 'Lift the ground (1). Shift lowers.' },
  { value: 'lower', label: 'Lower', hint: 'Dig the ground (2). Shift raises.' },
  { value: 'smooth', label: 'Smooth', hint: 'Even out bumps (3). Hold Ctrl with any brush.' },
  { value: 'flatten', label: 'Flatten', hint: 'Level to one height (4). Alt+click picks it.' },
  { value: 'ramp', label: 'Ramp', hint: 'Click a start, then an end (5). Esc cancels.' },
  { value: 'stamp', label: 'Stamp', hint: 'Press a shape into the ground (6). Drag to repeat.' },
  { value: 'holes', label: 'Holes', hint: 'Cut through the ground (7). Shift fills.' },
];

/** The hole brush's floor and the walls around holes. */
const HolesBlock: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <>
    <p className={styles.hint}>
      Drag to cut holes through the ground and its collider · Shift fills them. Use holes for cave
      mouths and tunnels you build with models.
    </p>
    <CheckboxField
      label="Dark floor under new holes"
      checked={state.brush.holeFloor}
      onChange={e => void perform({ type: 'setBrush', brush: { holeFloor: e.target.checked } })}
    />
    <p className={styles.hint}>
      Turn it off to see into a cave you place below the hole. Cutting over a hole again changes its
      floor.
    </p>
    <Accordion label="Hole walls">
      <div className={styles.layerEditor}>
        <CommitRange
          label="Wall depth (m)"
          min={0}
          max={MAX_HOLE_WALL}
          step={0.5}
          value={state.holeWall}
          disabled={busy}
          onCommit={holeWall => void perform({ type: 'setLook', patch: { holeWall } })}
        />
        <p className={styles.hint}>Walls hang below a hole's rim, so its edge isn't paper thin.</p>
      </div>
    </Accordion>
  </>
);

const STAMP_MODES: { value: StampMode; label: string; hint: string }[] = [
  { value: 'raise', label: 'Raise', hint: 'Adds the shape. Shift lowers.' },
  { value: 'lower', label: 'Lower', hint: 'Digs the shape. Shift raises.' },
  { value: 'raise-to', label: 'Raise to', hint: 'Lifts ground up to the shape, never above it' },
];

/** The stamp to press, how, and the creator's own stamps. */
const StampBlock: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const b = state.brush;
  const picker = useFilePicker(async file => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    void perform({ type: 'addStamp', name: file.name, bytes });
  });
  const current = state.stamps.find(st => st.id === b.stamp);
  return (
    <>
      <div
        className={styles.chips}
        role="radiogroup"
        aria-label="Stamp"
      >
        {state.stamps.map(st => (
          <button
            key={st.id}
            type="button"
            role="radio"
            aria-checked={b.stamp === st.id}
            className={styles.chip}
            onClick={() => void perform({ type: 'setBrush', brush: { stamp: st.id } })}
          >
            {st.name}
          </button>
        ))}
      </div>
      <div className={styles.buttons}>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={picker.open}
        >
          Add stamp image…
        </Button>
        {current?.custom && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void perform({ type: 'removeStamp', id: current.id })}
          >
            <TbTrash /> Remove stamp
          </Button>
        )}
      </div>
      {picker.input}
      <Segmented
        label="Stamp mode"
        value={b.stampMode}
        options={STAMP_MODES}
        onChange={stampMode => void perform({ type: 'setBrush', brush: { stampMode } })}
      />
      <RangeField
        label="Height of white (m)"
        min={0.1}
        max={MAX_STAMP_HEIGHT}
        step={0.1}
        value={b.stampHeight}
        onChange={e => void perform({ type: 'setBrush', brush: { stampHeight: numberOf(e) } })}
      />
      <RangeField
        label="Rotation (°)"
        min={0}
        max={360}
        step={5}
        value={b.stampRotation}
        onChange={e => void perform({ type: 'setBrush', brush: { stampRotation: numberOf(e) } })}
      />
      <Accordion label="Jitter">
        <div className={styles.layerEditor}>
          <RangeField
            label="Random turn (°)"
            min={0}
            max={180}
            step={5}
            value={b.rotationJitter}
            onChange={e =>
              void perform({ type: 'setBrush', brush: { rotationJitter: numberOf(e) } })
            }
          />
          <RangeField
            label="Random size"
            min={0}
            max={0.5}
            step={0.05}
            value={b.sizeJitter}
            onChange={e => void perform({ type: 'setBrush', brush: { sizeJitter: numberOf(e) } })}
          />
        </div>
      </Accordion>
      <p className={styles.hint}>
        Click to stamp; drag to press it again every brush width. Your own stamps are greyscale PNG
        or JPEG, white highest, top edge north, at most 1024 pixels a side.
      </p>
    </>
  );
};

export const SculptTab: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const [fill, setFill] = useState(0);
  const kind = state.brush.kind;
  return (
    <>
      <section className={styles.section}>
        <Segmented
          label="Sculpt brush"
          value={kind}
          options={SCULPT}
          onChange={value => void perform({ type: 'setBrush', brush: { kind: value } })}
        />
        <BrushBlock
          state={state}
          perform={perform}
          strength={kind !== 'ramp' && kind !== 'stamp' && kind !== 'holes'}
          falloff={kind !== 'ramp' && kind !== 'stamp' && kind !== 'holes'}
          sizeLabel={kind === 'ramp' ? 'Half width (m)' : 'Size (m)'}
        />
        {kind === 'flatten' && (
          <>
            <CheckboxField
              label="Take the height from each stroke's start"
              checked={state.flattenHeight === null}
              onChange={e =>
                void perform({
                  type: 'setFlattenHeight',
                  height: e.target.checked ? null : (state.readout?.height ?? 0),
                })
              }
            />
            {state.flattenHeight !== null && (
              <TextField
                label="Height (m)"
                type="number"
                min={0}
                max={state.maxHeight}
                step={0.05}
                value={String(state.flattenHeight)}
                onChange={e => {
                  const height = Number(e.target.value);
                  if (Number.isFinite(height)) {
                    void perform({
                      type: 'setFlattenHeight',
                      height: Math.min(state.maxHeight, Math.max(0, height)),
                    });
                  }
                }}
              />
            )}
            <p className={styles.hint}>Alt+click picks the height under the pointer.</p>
          </>
        )}
        {kind === 'stamp' && (
          <StampBlock
            state={state}
            perform={perform}
            busy={busy}
          />
        )}
        {kind === 'ramp' && (
          <p className={styles.hint}>
            {state.rampStart
              ? `Starts at ${state.rampStart.y.toFixed(2)} m. Click where it should end; Esc cancels.`
              : 'Click where the ramp starts.'}
          </p>
        )}
        {kind === 'holes' && (
          <HolesBlock
            state={state}
            perform={perform}
            busy={busy}
          />
        )}
        <MasksBlock
          state={state}
          perform={perform}
          tab="sculpt"
        />
      </section>
      <section className={styles.section}>
        <span
          className={styles.label}
          title="Sets the ground of the whole scene to one height, wiping out hills and hollows"
        >
          Level the whole scene
        </span>
        <div className={styles.row}>
          <RangeField
            label="Height (m)"
            min={0}
            max={Math.max(1, Math.floor(state.maxHeight))}
            step={0.5}
            value={fill}
            onChange={e => setFill(numberOf(e))}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void perform({ type: 'fill', height: fill })}
          >
            Level all
          </Button>
        </div>
        <p className={styles.hint}>
          Flattens all the ground to this height in one step (one undo). The scene's edges still
          meet 0 m when the edge lock is on.
        </p>
      </section>
    </>
  );
};

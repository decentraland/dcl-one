import React, { useState } from 'react';

import { TbTrash } from 'react-icons/tb';

import { Button } from '../../Button';
import { CheckboxField, RangeField, TextField } from '../../ui';
import { Section } from './Section';
import { MAX_STAMP_HEIGHT } from '../../../lib/tools/terrain/session';
import { MAX_HOLE_WALL } from '../../../lib/tools/terrain/codec';
import type { StampMode } from '../../../lib/tools/terrain/stamps';
import { MasksBlock } from './advanced';
import { BrushBlock, CommitRange, Segmented, numberOf, useImagePicker } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';
import { Hint, WithInfo } from '../shared/Hint';

/** The hole brush's floor and the walls around holes. */
const HolesBlock: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <>
    <p className={styles.hint}>
      Drag to cut holes through the ground and its collider · Shift fills them. Use holes for cave
      mouths and tunnels you build with models.
    </p>
    <WithInfo text="Turn it off to see into a cave you place below the hole. Cutting over a hole again changes its floor.">
      <CheckboxField
        label="Dark floor under new holes"
        checked={state.brush.holeFloor}
        onChange={e => void perform({ type: 'setBrush', brush: { holeFloor: e.target.checked } })}
      />
    </WithInfo>
    <Section label="Hole walls">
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
    </Section>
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
  const picker = useImagePicker(
    'Stamp image',
    async file => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      void perform({ type: 'addStamp', name: file.name, bytes });
    },
    'image/png,image/jpeg,.png,.jpg,.jpeg',
  );
  const current = state.stamps.find(st => st.id === b.stamp);
  return (
    <>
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
      <Section label="Jitter">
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
      </Section>
      <p className={styles.hint}>
        Click to stamp; drag to press it again every brush width. Your own stamps are greyscale PNG
        or JPEG, white highest, top edge north, at most 1024 pixels a side.
      </p>
    </>
  );
};

/** Everything of Sculpt the card doesn't show: falloff, stroke line, each brush's options, masks. */
export const SculptMore: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const [fill, setFill] = useState(0);
  const kind = state.brush.kind;
  return (
    <>
      <section className={styles.section}>
        <BrushBlock
          state={state}
          perform={perform}
          basics={false}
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
        <Hint label="Sets the ground of the whole scene to one height, wiping out hills and hollows">
          <span className={styles.label}>Level the whole scene</span>
        </Hint>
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

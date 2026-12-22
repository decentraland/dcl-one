import React, { useEffect, useRef, useState } from 'react';
import {
  TbArrowsVertical,
  TbBox,
  TbBuildingArch,
  TbCopy,
  TbCylinder,
  TbDots,
  TbLine,
  TbShape,
  TbSlice,
  TbSquareDot,
  TbStackPush,
  TbStairs,
  TbTrash,
  TbTriangle,
  TbX,
} from 'react-icons/tb';

import { deactivateTool } from '../../../lib/tools/active';
import type { CombineKind } from '../../../lib/tools/level/combine';
import type { Budget } from '../../../lib/tools/level/limits';
import type { LevelAction, LevelMode, LevelState } from '../../../lib/tools/level/session';
import { GRID_SIZES } from '../../../lib/tools/level/session';
import { SMOOTH_DEGREES } from '../../../lib/tools/level/shapes';
import type { TextureChoice } from '../../../lib/tools/level/textures';
import { BUILTIN_TEXTURES } from '../../../lib/tools/terrain/layers';
import type { ToolPanelProps } from '../../../lib/tools/types';
import { Button } from '../../Button';
import { CheckboxField, ColorPicker, Dropdown } from '../../ui';
import { CommitRange, Segmented, useImagePicker } from '../TerrainPanel/controls';
import { Hint } from '../TerrainPanel/Hint';
import { Section } from '../TerrainPanel/Section';

import styles from './LevelPanel.module.css';

type Props = ToolPanelProps<LevelState, LevelAction>;

const DRAW = 'Drag a footprint on the ground or on a block, move for the height, then click.';
type Mode = { mode: LevelMode; label: string; icon: React.ReactNode; help: string };
const MODES: Mode[] = [
  { mode: 'box', label: 'Box', icon: <TbBox />, help: DRAW },
  {
    mode: 'ramp',
    label: 'Ramp',
    icon: <TbTriangle />,
    help: `${DRAW} It rises the way you drag the longer side.`,
  },
  {
    mode: 'stairs',
    label: 'Stairs',
    icon: <TbStairs />,
    help: `${DRAW} They rise the way you drag the longer side.`,
  },
  {
    mode: 'push',
    label: 'Push / pull',
    icon: <TbArrowsVertical />,
    help: 'Click a face to select it, or drag it in or out. Its sides follow.',
  },
  {
    mode: 'extrude',
    label: 'Extrude',
    icon: <TbStackPush />,
    help: 'Drag a face out to add a new section you can shape on its own.',
  },
];
/** For creators who want more control: behind the More tools button. */
const MORE_MODES: Mode[] = [
  { mode: 'cylinder', label: 'Cylinder', icon: <TbCylinder />, help: DRAW },
  {
    mode: 'arch',
    label: 'Arch',
    icon: <TbBuildingArch />,
    help: `${DRAW} It spans the longer side.`,
  },
  {
    mode: 'edge',
    label: 'Edges',
    icon: <TbLine />,
    help: 'Drag an edge up, down or sideways. Shift+click picks several.',
  },
  {
    mode: 'corner',
    label: 'Corners',
    icon: <TbShape />,
    help: 'Click a block to see its corners, then drag one. Shift+click picks several.',
  },
  {
    mode: 'inset',
    label: 'Inset',
    icon: <TbSquareDot />,
    help: 'Drag on a face to frame a smaller one inside it, to push or pull next.',
  },
  {
    mode: 'cut',
    label: 'Loop cut',
    icon: <TbSlice />,
    help: 'Point at an edge and click to cut all the way around the block there.',
  },
];
const ALL_MODES = [...MODES, ...MORE_MODES];

const COMBINE: Array<{ kind: CombineKind; label: string; hint: string }> = [
  {
    kind: 'subtract',
    label: 'Cut out',
    hint: 'Cut the blue blocks out of the first one, for a door or a window',
  },
  { kind: 'union', label: 'Join', hint: 'Make them one solid shape' },
  { kind: 'intersect', label: 'Keep overlap', hint: 'Keep only the part they share' },
];

/** The modes that change the shape itself, where a face's look would only be in the way. */
const SHAPING: LevelMode[] = ['edge', 'corner', 'cut'];

/** How long the colour rests before it is saved: one undo step per colour, not per pixel. */
const COLOR_DELAY_MS = 400;

const FaceColor: React.FC<{ value: string; onCommit(color: string): void }> = ({
  value,
  onCommit,
}) => {
  const [local, setLocal] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  useEffect(() => setLocal(value), [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <ColorPicker
      aria-label="Colour"
      value={local}
      onChange={e => {
        const next = String((e.target as HTMLInputElement).value).toLowerCase();
        setLocal(next);
        clearTimeout(timer.current);
        if (!/^#[0-9a-f]{6}$/.test(next)) return;
        timer.current = setTimeout(() => commitRef.current(next), COLOR_DELAY_MS);
      }}
    />
  );
};

/** Colour and texture of the selected face, or of its whole block. */
const Material: React.FC<Props & { selected: NonNullable<LevelState['selected']> }> = ({
  state,
  perform,
  selected,
}) => {
  const [whole, setWhole] = useState(false);
  const { material, uv, smooth } = selected;
  const shade = (degrees: number | null) => void perform({ type: 'smooth', degrees, whole });
  const setTexture = (texture: TextureChoice | null) =>
    void perform({ type: 'texture', texture, whole });
  const picker = useImagePicker('Import a texture', file => {
    void file
      .arrayBuffer()
      .then(buffer => setTexture({ name: file.name, bytes: new Uint8Array(buffer) }));
  });
  const performRef = useRef(perform);
  performRef.current = perform;
  useEffect(() => {
    void performRef.current({ type: 'listImages' });
  }, [material.texture]);
  const set = (patch: Extract<LevelAction, { type: 'uv' }>['uv']) =>
    void perform({ type: 'uv', uv: patch, whole });

  return (
    <>
      <Segmented
        label="Paint"
        value={whole ? 'block' : 'face'}
        options={[
          { value: 'face', label: 'This face' },
          { value: 'block', label: 'Whole block' },
        ]}
        onChange={value => setWhole(value === 'block')}
      />
      <FaceColor
        value={material.color}
        onCommit={color => void perform({ type: 'color', color, whole })}
      />
      <div
        className={styles.textures}
        role="group"
        aria-label="Textures"
      >
        {BUILTIN_TEXTURES.map(texture => (
          <Hint
            key={texture.id}
            label={texture.name}
          >
            <button
              type="button"
              className={styles.texture}
              style={{ backgroundImage: `url("${texture.url}")` }}
              aria-label={`${texture.name} texture`}
              aria-pressed={!!material.texture?.startsWith(`${texture.id}-`)}
              disabled={state.busy}
              onClick={() => setTexture({ builtin: texture.id })}
            />
          </Hint>
        ))}
      </div>
      {state.sceneImages.length > 0 && (
        <Dropdown
          label="Texture from the scene"
          placeholder="Choose an image"
          searchable
          disabled={state.busy}
          options={state.sceneImages.map(path => ({ value: path, label: path }))}
          value=""
          onChange={e => setTexture({ path: String(e.target.value) })}
        />
      )}
      <div className={styles.row}>
        <Button
          variant="secondary"
          size="sm"
          disabled={state.busy}
          onClick={picker.open}
        >
          Import image…
        </Button>
        {material.texture && (
          <Button
            variant="outline"
            size="sm"
            disabled={state.busy}
            onClick={() => setTexture(null)}
          >
            Remove texture
          </Button>
        )}
      </div>
      {picker.input}
      {material.texture && (
        <Section label="Texture position">
          <CommitRange
            label="Width (m)"
            min={0.1}
            max={16}
            step={0.1}
            value={uv.scale[0]}
            onCommit={x => set({ scale: [x, uv.scale[1]] })}
          />
          <CommitRange
            label="Height (m)"
            min={0.1}
            max={16}
            step={0.1}
            value={uv.scale[1]}
            onCommit={y => set({ scale: [uv.scale[0], y] })}
          />
          <CommitRange
            label="Move across (m)"
            min={-8}
            max={8}
            step={0.05}
            value={uv.offset[0]}
            onCommit={x => set({ offset: [x, uv.offset[1]] })}
          />
          <CommitRange
            label="Move up (m)"
            min={-8}
            max={8}
            step={0.05}
            value={uv.offset[1]}
            onCommit={y => set({ offset: [uv.offset[0], y] })}
          />
          <CommitRange
            label="Rotate (°)"
            min={-180}
            max={180}
            step={5}
            value={uv.rotation}
            onCommit={rotation => set({ rotation })}
          />
          <Hint label="Size the texture to cover the face exactly once">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void perform({ type: 'fit', whole })}
            >
              Fit to face
            </Button>
          </Hint>
        </Section>
      )}
      <Section label="Shading">
        <CheckboxField
          label="Smooth"
          checked={smooth !== null}
          onChange={e => shade(e.target.checked ? SMOOTH_DEGREES : null)}
        />
        {smooth !== null && (
          <CommitRange
            label="Round corners up to (°)"
            min={5}
            max={90}
            step={5}
            value={smooth}
            onCommit={shade}
          />
        )}
      </Section>
    </>
  );
};

const COUNTS: Array<{ key: keyof Budget; label: string }> = [
  { key: 'triangles', label: 'Triangles' },
  { key: 'entities', label: 'Entities' },
  { key: 'bodies', label: 'Bodies' },
  { key: 'materials', label: 'Materials' },
  { key: 'textures', label: 'Textures' },
  { key: 'files', label: 'Files' },
];

/** The scene budget as a ring that follows the count nearest its limit; opens to all of them. */
const Gauge: React.FC<{ usage: Budget; budget: Budget }> = ({ usage, budget }) => {
  const [open, setOpen] = useState(false);
  const shares = COUNTS.map(count => ({
    ...count,
    share: usage[count.key] / Math.max(1, budget[count.key]),
  }));
  const worst = shares.reduce((a, b) => (b.share > a.share ? b : a));
  const levelOf = (share: number) => (share > 1 ? 'over' : share >= 0.8 ? 'near' : 'ok');
  const level = levelOf(worst.share);
  const text = `${usage[worst.key].toLocaleString()} / ${budget[worst.key].toLocaleString()} ${worst.label.toLowerCase()}`;
  return (
    <div className={styles.budget}>
      <button
        type="button"
        className={styles.gauge}
        data-level={level}
        aria-expanded={open}
        aria-label={`Scene budget: ${text}${
          level === 'over' ? ', over the limit' : level === 'near' ? ', near the limit' : ''
        }`}
        onClick={() => setOpen(!open)}
      >
        <span
          className={styles.ring}
          style={{ ['--pct' as string]: `${Math.min(100, Math.round(worst.share * 100))}%` }}
          aria-hidden="true"
        />
        {text}
      </button>
      {open && (
        <dl className={styles.counts}>
          {shares.map(({ key, label, share }) => (
            <div
              key={key}
              data-level={levelOf(share)}
            >
              <dt>{label}</dt>
              <dd>
                {usage[key].toLocaleString()} / {budget[key].toLocaleString()}
              </dd>
            </div>
          ))}
          <p>
            Entities count the whole scene and files its assets; the rest count its blocks. Files of
            deleted or replaced blocks are cleaned up when the scene is next opened.
          </p>
        </dl>
      )}
    </div>
  );
};

const ModeButtons: React.FC<Props & { label: string; modes: Mode[] }> = ({
  state,
  perform,
  label,
  modes,
}) => (
  <div
    className={styles.modes}
    role="toolbar"
    aria-label={label}
  >
    {modes.map(({ mode, label, icon }) => (
      <Hint
        key={mode}
        label={label}
      >
        <button
          type="button"
          className={styles.button}
          aria-label={label}
          aria-pressed={mode === state.mode}
          onClick={() => void perform({ type: 'mode', mode })}
        >
          {icon}
        </button>
      </Hint>
    ))}
  </div>
);

export const LevelPanel: React.FC<Props> = ({ state, perform }) => {
  const { selected } = state;
  const [more, setMore] = useState(false);
  const moreOpen = more || MORE_MODES.some(m => m.mode === state.mode);
  const help =
    state.drawing === 'height'
      ? 'Move for the height, then click. Esc cancels.'
      : ALL_MODES.find(m => m.mode === state.mode)!.help;
  return (
    <section
      className={styles.panel}
      aria-label="Level editor"
    >
      <div className={styles.row}>
        <ModeButtons
          state={state}
          perform={perform}
          label="Level editor tools"
          modes={MODES}
        />
        <Hint label="More tools">
          <button
            type="button"
            className={styles.button}
            aria-label="More tools"
            aria-expanded={moreOpen}
            onClick={() => {
              // Closing it leaves no tool on that can't be seen.
              if (moreOpen && !MODES.some(m => m.mode === state.mode)) {
                void perform({ type: 'mode', mode: 'push' });
              }
              setMore(!moreOpen);
            }}
          >
            <TbDots />
          </button>
        </Hint>
        <button
          type="button"
          className={styles.button}
          aria-label="Close the level editor"
          onClick={deactivateTool}
        >
          <TbX />
        </button>
      </div>
      {moreOpen && (
        <ModeButtons
          state={state}
          perform={perform}
          label="More level editor tools"
          modes={MORE_MODES}
        />
      )}
      <p className={styles.help}>
        {state.supported
          ? help
          : 'This viewport can’t draw live shapes, so blocks can’t be edited.'}
      </p>
      <output className={styles.readout}>{state.readout}</output>
      {state.notice && (
        <p
          className={styles.notice}
          role="status"
        >
          {state.notice}
        </p>
      )}
      {state.error && (
        <p
          className={styles.error}
          role="alert"
        >
          {state.error}
        </p>
      )}
      <div className={styles.snapping}>
        <CheckboxField
          label="Snap to grid (m)"
          checked={state.snapping}
          onChange={e => void perform({ type: 'snapping', on: e.target.checked })}
        />
        <Segmented
          label="Grid size in metres"
          value={String(state.grid)}
          disabled={!state.snapping}
          options={GRID_SIZES.map(size => ({ value: String(size), label: String(size) }))}
          onChange={size => void perform({ type: 'grid', grid: Number(size) })}
        />
      </div>
      <Gauge
        usage={state.usage}
        budget={state.budget}
      />
      {selected && (
        <div className={styles.selected}>
          <div className={styles.row}>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void perform({ type: 'duplicate' })}
            >
              <TbCopy aria-hidden="true" /> Duplicate
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void perform({ type: 'delete' })}
            >
              <TbTrash aria-hidden="true" /> Delete
            </Button>
            <Hint label="Shift+click other blocks, then merge them into one entity">
              <Button
                variant="secondary"
                size="sm"
                disabled={selected.others === 0 || state.busy}
                onClick={() => void perform({ type: 'merge' })}
              >
                {selected.others > 0 ? `Merge ${selected.others + 1} blocks` : 'Merge'}
              </Button>
            </Hint>
          </div>
          {selected.others > 0 && (
            <div
              className={styles.row}
              role="group"
              aria-label="Combine blocks"
            >
              {COMBINE.map(({ kind, label, hint }) => (
                <Hint
                  key={kind}
                  label={hint}
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={state.busy}
                    onClick={() => void perform({ type: 'combine', kind })}
                  >
                    {label}
                  </Button>
                </Hint>
              ))}
            </div>
          )}
          <CheckboxField
            label="Players collide with it"
            checked={selected.collides}
            onChange={e => void perform({ type: 'collision', on: e.target.checked })}
          />
          {!SHAPING.includes(state.mode) && (
            <Material
              state={state}
              perform={perform}
              selected={selected}
            />
          )}
        </div>
      )}
    </section>
  );
};

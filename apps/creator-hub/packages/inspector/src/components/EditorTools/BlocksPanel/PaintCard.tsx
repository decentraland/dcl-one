import React, { useEffect, useRef, useState } from 'react';
import { TbBan, TbEraser, TbPhoto } from 'react-icons/tb';

import type { BlocksAction } from '../../../lib/tools/blocks/session';
import { SMOOTH_DEGREES } from '../../../lib/tools/blocks/shapes';
import type { TextureChoice } from '../../../lib/tools/blocks/textures';
import { BUILTIN_TEXTURES } from '../../../lib/tools/terrain/layers';
import { Button } from '../../Button';
import { CheckboxField, ColorPicker, Dropdown } from '../../ui';
import { CommitRange, Segmented, useImagePicker } from '../TerrainPanel/controls';
import { Section } from '../TerrainPanel/Section';
import { Hint } from '../shared/Hint';
import type { Props, Selected } from './cards';

import overlay from '../shared/Overlay.module.css';
import styles from './BlocksPanel.module.css';

/** How long the colour rests before it is saved: one undo step per colour, not per pixel. */
const COLOR_DELAY_MS = 400;

/** White leaves a texture as it is. */
const NO_TINT = '#ffffff';
const MOST_SWATCHES = 7;

const FaceColor: React.FC<{ label: string; value: string; onCommit(color: string): void }> = ({
  label,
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
      label={label}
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

/** The textures the editor ships, staying in place over the settings that scroll. */
export const Textures: React.FC<Props & { selected: Selected }> = ({
  state,
  perform,
  selected: { material },
}) => {
  return (
    <div
      className={styles.textures}
      role="group"
      aria-label="Textures"
    >
      {BUILTIN_TEXTURES.map(({ id, name, url }, i) => (
        <Hint
          key={id}
          label={name}
        >
          <button
            type="button"
            className={styles.texture}
            style={{ backgroundImage: `url("${url}")` }}
            aria-label={`${name} texture`}
            aria-pressed={!!material.texture?.startsWith(`${id}-`)}
            disabled={state.busy}
            onClick={() =>
              void perform({ type: 'texture', texture: { builtin: id }, whole: state.whole })
            }
          >
            {i < 9 && <kbd className={styles.textureKey}>{i + 1}</kbd>}
          </button>
        </Hint>
      ))}
    </div>
  );
};

/** What to paint, with which colour, and the creator's own images. */
export const Look: React.FC<Props & { selected: Selected }> = ({ state, perform, selected }) => {
  const { whole } = state;
  const { material, uv } = selected;
  const colorLabel = material.texture ? 'Tint' : 'Colour';
  const setColor = (color: string) => void perform({ type: 'color', color, whole });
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
  const set = (patch: Extract<BlocksAction, { type: 'uv' }>['uv']) =>
    void perform({ type: 'uv', uv: patch, whole });

  return (
    <>
      <div className={styles.color}>
        <FaceColor
          label={colorLabel}
          value={material.color}
          onCommit={setColor}
        />
        <div
          className={styles.swatches}
          role="group"
          aria-label="Colours in this scene"
        >
          {material.texture && (
            <Hint label="The texture’s own colours">
              <button
                type="button"
                className={styles.swatch}
                aria-label="No tint"
                aria-pressed={material.color === NO_TINT}
                onClick={() => setColor(NO_TINT)}
              >
                <TbBan aria-hidden="true" />
              </button>
            </Hint>
          )}
          {state.colors
            .filter(color => !material.texture || color !== NO_TINT)
            .slice(0, MOST_SWATCHES)
            .map(color => (
              <Hint
                key={color}
                label={color}
              >
                <button
                  type="button"
                  className={styles.swatch}
                  style={{ backgroundColor: color }}
                  aria-label={`Colour ${color}`}
                  aria-pressed={color === material.color}
                  onClick={() => setColor(color)}
                />
              </Hint>
            ))}
        </div>
      </div>
      <div className={overlay.actions}>
        <button
          type="button"
          className={overlay.action}
          disabled={state.busy}
          onClick={picker.open}
        >
          <TbPhoto aria-hidden="true" /> Import image
        </button>
        {material.texture && (
          <button
            type="button"
            className={overlay.action}
            disabled={state.busy}
            onClick={() => setTexture(null)}
          >
            <TbEraser aria-hidden="true" /> Remove texture
          </button>
        )}
      </div>
      {picker.input}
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
      {material.texture && (
        <Section label="Texture size and position">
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
              onClick={() => void perform({ type: 'fit', whole: state.whole })}
            >
              Fit to face
            </Button>
          </Hint>
        </Section>
      )}
    </>
  );
};

/** Shading: a round side drawn round, or every face flat. */
export const Shading: React.FC<Props & { selected: Selected }> = ({
  state,
  perform,
  selected: { smooth },
}) => {
  const shade = (degrees: number | null) =>
    void perform({ type: 'smooth', degrees, whole: state.whole });
  return (
    <>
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
    </>
  );
};

export const PaintTarget: React.FC<Props> = ({ state, perform }) => (
  <Segmented
    label="Paint"
    value={state.whole ? 'block' : 'face'}
    options={[
      { value: 'face', label: 'This face' },
      { value: 'block', label: 'Whole block' },
    ]}
    onChange={value => void perform({ type: 'whole', on: value === 'block' })}
  />
);

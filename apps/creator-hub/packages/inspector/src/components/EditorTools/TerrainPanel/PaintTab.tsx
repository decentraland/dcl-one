import React, { useEffect, useRef, useState } from 'react';
import { TbPlus, TbX } from 'react-icons/tb';

import { Button } from '../../Button';
import { Accordion, CheckboxField, Dropdown, TextField } from '../../ui';
import type { LayerTexture, PaintMode } from '../../../lib/tools/terrain/session';
import { AUTO_LAYER } from '../../../lib/tools/terrain/session';
import { BUILTIN_TEXTURES } from '../../../lib/tools/terrain/layers';
import { MAX_HOLE_WALL } from '../../../lib/tools/terrain/codec';
import { LayerSettings, MasksBlock, TintField } from './advanced';
import { BrushBlock, CommitRange, Segmented } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';

/** Name, texture, border and removal of the layer the brush lays down. */
const LayerEditor: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const index = state.brush.layer;
  const layer = state.layers[index];
  const fileInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(layer?.name ?? '');

  useEffect(() => setName(layer?.name ?? ''), [layer?.id, layer?.name]);
  // The scene's images, listed again each time the tab opens.
  const performRef = useRef(perform);
  performRef.current = perform;
  useEffect(() => {
    void performRef.current({ type: 'listImages' });
  }, []);

  if (!layer) return null;

  const rename = (next: string) => {
    if (next.trim() && next !== layer.name)
      void perform({ type: 'renameLayer', index, name: next });
    else setName(layer.name);
  };

  const importFile = async (file: File | undefined) => {
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    void perform({ type: 'setLayerTexture', index, image: { name: file.name, bytes } });
  };

  return (
    <div className={styles.layerEditor}>
      <TextField
        label="Layer name"
        value={name}
        disabled={busy}
        onChange={e => setName(e.target.value)}
        onBlur={e => rename(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
      />
      <Dropdown
        label="Texture from the scene"
        placeholder={state.sceneImages.length ? 'Choose an image' : 'No images in the scene'}
        searchable
        disabled={busy || state.sceneImages.length === 0}
        options={state.sceneImages.map(path => ({ value: path, label: path }))}
        value=""
        onChange={e =>
          void perform({ type: 'setLayerTexture', index, image: { path: String(e.target.value) } })
        }
      />
      <CommitRange
        label="Soft edge (m)"
        min={0}
        max={2}
        step={0.25}
        value={layer.edge}
        disabled={busy}
        onCommit={edge => void perform({ type: 'setLayerEdge', index, edge })}
      />
      <div className={styles.buttons}>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => fileInput.current?.click()}
        >
          Import image…
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || state.layers.length <= 1}
          title="Ground painted with this layer shows the first layer"
          onClick={() => void perform({ type: 'removeLayer', index })}
        >
          Remove layer
        </Button>
      </div>
      <input
        ref={fileInput}
        className={styles.fileInput}
        type="file"
        accept="image/png,image/jpeg,.png,.jpg,.jpeg"
        aria-label="Import a layer texture"
        onChange={e => {
          void importFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <p className={styles.hint}>
        Textures are PNG or JPEG, each side a power of two up to 1024 pixels. They repeat every 4 m.
        A soft edge wanders into the neighbouring layers; 0 follows the grid.
      </p>
      <LayerSettings
        state={state}
        perform={perform}
        busy={busy}
        index={index}
      />
    </div>
  );
};

const PAINT_MODES: { value: PaintMode; label: string; hint: string }[] = [
  { value: 'texture', label: 'Texture', hint: 'Paint a layer' },
  { value: 'tint', label: 'Tint', hint: 'Colour the ground; Shift removes the tint' },
  { value: 'holes', label: 'Holes', hint: 'Cut through the ground; Shift fills' },
];

/** The tint brush, and the colour variation over the whole terrain. */
const TintMode: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <>
    <TintField
      state={state}
      perform={perform}
    />
    <BrushBlock
      state={state}
      perform={perform}
    />
    <p className={styles.hint}>Drag to tint the ground · Shift removes the tint.</p>
    <Accordion label="Colour variation">
      <div className={styles.layerEditor}>
        <CommitRange
          label="Strength"
          min={0}
          max={1}
          step={0.05}
          value={state.variation.strength}
          disabled={busy}
          onCommit={strength =>
            void perform({
              type: 'setLook',
              patch: { variation: { ...state.variation, strength } },
            })
          }
        />
        <CommitRange
          label="Patch size (m)"
          min={4}
          max={64}
          step={2}
          value={state.variation.size}
          disabled={busy}
          onCommit={size =>
            void perform({ type: 'setLook', patch: { variation: { ...state.variation, size } } })
          }
        />
        <p className={styles.hint}>
          Large, soft patches of lighter and darker ground over the whole terrain, so a texture
          doesn't look repeated.
        </p>
      </div>
    </Accordion>
  </>
);

/** The hole brush and the walls around holes. */
const HolesMode: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <>
    <BrushBlock
      state={state}
      perform={perform}
      strength={false}
      falloff={false}
    />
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

/** Asks which texture a new layer starts with, then adds it as one undo step. */
const NewLayer: React.FC<Props & { busy: boolean; onDone: () => void }> = ({
  state,
  perform,
  busy,
  onDone,
}) => {
  const fileInput = useRef<HTMLInputElement>(null);
  const add = (texture: LayerTexture) => {
    onDone();
    void perform({ type: 'addLayer', texture });
  };
  const importFile = async (file: File | undefined) => {
    if (!file) return;
    add({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  };

  return (
    <div
      className={styles.layerEditor}
      role="group"
      aria-label="New layer"
    >
      <span className={styles.label}>Texture for the new layer</span>
      <div className={styles.layers}>
        {BUILTIN_TEXTURES.map(texture => (
          <button
            key={texture.id}
            type="button"
            className={styles.layer}
            disabled={busy}
            title={`Add a ${texture.name.toLowerCase()} layer`}
            onClick={() => add({ builtin: texture.id })}
          >
            <span
              className={styles.swatch}
              style={{ backgroundImage: `url("${texture.url}")` }}
            />
            <span className={styles.layerName}>{texture.name}</span>
          </button>
        ))}
      </div>
      <Dropdown
        label="Texture from the scene"
        placeholder={state.sceneImages.length ? 'Choose an image' : 'No images in the scene'}
        searchable
        disabled={busy || state.sceneImages.length === 0}
        options={state.sceneImages.map(path => ({ value: path, label: path }))}
        value=""
        onChange={e => add({ path: String(e.target.value) })}
      />
      <div className={styles.buttons}>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => fileInput.current?.click()}
        >
          Your own image…
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={onDone}
        >
          Cancel
        </Button>
      </div>
      <input
        ref={fileInput}
        className={styles.fileInput}
        type="file"
        accept="image/png,image/jpeg,.png,.jpg,.jpeg"
        aria-label="Import a texture for the new layer"
        onChange={e => {
          void importFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <p className={styles.hint}>PNG or JPEG, each side a power of two up to 1024 pixels.</p>
    </div>
  );
};

const TextureMode: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const [adding, setAdding] = useState(false);
  const canRemove = state.layers.length > 1;
  return (
    <>
      <div
        className={styles.layers}
        role="radiogroup"
        aria-label="Paint layer"
      >
        <button
          type="button"
          role="radio"
          aria-checked={state.brush.layer === AUTO_LAYER}
          title="Hand ground back to the layers' slope rules (0)"
          className={styles.layer}
          onClick={() => void perform({ type: 'setBrush', brush: { layer: AUTO_LAYER } })}
        >
          <span className={`${styles.swatch} ${styles.addSwatch}`}>A</span>
          <span className={styles.layerName}>Auto</span>
        </button>
        {state.layers.map((layer, index) => (
          <div
            key={layer.id}
            className={styles.layerItem}
          >
            <button
              type="button"
              role="radio"
              aria-checked={state.brush.layer === index}
              title={index < 9 ? `${layer.name} (${index + 1})` : layer.name}
              className={styles.layer}
              onClick={() => void perform({ type: 'setBrush', brush: { layer: index } })}
            >
              <span
                className={styles.swatch}
                style={{ backgroundImage: layer.url ? `url("${layer.url}")` : undefined }}
              />
              <span className={styles.layerName}>{layer.name}</span>
            </button>
            <button
              type="button"
              className={styles.layerRemove}
              disabled={busy || !canRemove}
              aria-label={`Remove layer ${layer.name}`}
              title={
                canRemove
                  ? `Remove ${layer.name}: its ground shows the first layer`
                  : 'The terrain keeps at least one layer'
              }
              onClick={() => void perform({ type: 'removeLayer', index })}
            >
              <TbX size={12} />
            </button>
          </div>
        ))}
        {state.layers.length < state.maxLayers && (
          <button
            type="button"
            className={styles.layer}
            disabled={busy}
            title="Add a layer"
            aria-label="Add a layer"
            aria-expanded={adding}
            onClick={() => setAdding(!adding)}
          >
            <span className={`${styles.swatch} ${styles.addSwatch}`}>
              <TbPlus size={18} />
            </span>
            <span className={styles.layerName}>Add</span>
          </button>
        )}
      </div>
      {adding && state.layers.length < state.maxLayers && (
        <NewLayer
          state={state}
          perform={perform}
          busy={busy}
          onDone={() => setAdding(false)}
        />
      )}
      <BrushBlock
        state={state}
        perform={perform}
        strength={false}
        falloff={false}
      />
      <p className={styles.hint}>
        Shift paints the first layer. Alt+click picks the layer under it.
      </p>
      <LayerEditor
        state={state}
        perform={perform}
        busy={busy}
      />
    </>
  );
};

export const PaintTab: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <section className={styles.section}>
    <Segmented
      label="Paint"
      value={state.brush.paintMode}
      options={PAINT_MODES}
      onChange={paintMode => void perform({ type: 'setBrush', brush: { paintMode } })}
    />
    {state.brush.paintMode === 'tint' && (
      <TintMode
        state={state}
        perform={perform}
        busy={busy}
      />
    )}
    {state.brush.paintMode === 'holes' && (
      <HolesMode
        state={state}
        perform={perform}
        busy={busy}
      />
    )}
    {state.brush.paintMode === 'texture' && (
      <TextureMode
        state={state}
        perform={perform}
        busy={busy}
      />
    )}
    <MasksBlock
      state={state}
      perform={perform}
      tab="paint"
    />
  </section>
);

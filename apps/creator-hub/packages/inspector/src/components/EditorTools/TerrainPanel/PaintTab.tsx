import React, { useEffect, useRef, useState } from 'react';

import { Button } from '../../Button';
import { Accordion, Dropdown, RangeField, TextField } from '../../ui';
import type { GreyImage } from '../../../lib/tools/terrain/generate';
import { readHeightmap } from '../../../lib/tools/terrain/heightmap';
import type { LayerTexture } from '../../../lib/tools/terrain/session';
import { BUILTIN_TEXTURES, COVER_PRESETS } from '../../../lib/tools/terrain/layers';
import { LayerSettings, MasksBlock } from './advanced';
import { BrushBlock, CommitRange, Segmented } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';
import { Hint, Info, WithInfo } from './Hint';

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
      <WithInfo text="How far the layer wanders into its neighbours; 0 follows the grid.">
        <CommitRange
          label="Soft edge (m)"
          min={0}
          max={2}
          step={0.25}
          value={layer.edge}
          disabled={busy}
          onCommit={edge => void perform({ type: 'setLayerEdge', index, edge })}
        />
      </WithInfo>
      <div className={styles.buttons}>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => fileInput.current?.click()}
        >
          Import image…
        </Button>
        <Info text="Any PNG, JPEG or WebP image: one that isn't a power of two on each side, or is over 1024 pixels, is resized to fit. Textures repeat every 4 m." />
        <Hint label="Ground painted with this layer shows the first layer">
          <Button
            variant="outline"
            size="sm"
            disabled={busy || state.layers.length <= 1}
            onClick={() => void perform({ type: 'removeLayer', index })}
          >
            Remove layer
          </Button>
        </Hint>
      </div>
      <input
        ref={fileInput}
        className={styles.fileInput}
        type="file"
        accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
        aria-label="Import a layer texture"
        onChange={e => {
          void importFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <PaintFromImage
        state={state}
        perform={perform}
        busy={busy}
        index={index}
      />
      <LayerSettings
        state={state}
        perform={perform}
        busy={busy}
        index={index}
      />
    </div>
  );
};

/**
 * Paint the chosen layer from a greyscale image: white covers, black leaves the ground as
 * it is, laid over the scene as a heightmap is.
 */
const PaintFromImage: React.FC<Props & { busy: boolean; index: number }> = ({
  state,
  perform,
  busy,
  index,
}) => {
  const fileInput = useRef<HTMLInputElement>(null);
  const [image, setImage] = useState<{ grey: GreyImage; name: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [fit, setFit] = useState<'stretch' | 'crop'>('stretch');
  const [threshold, setThreshold] = useState(0.5);
  const layer = state.layers[index];
  const open = async (file: File | undefined) => {
    if (!file) return;
    setProblem(null);
    try {
      const grey = await readHeightmap(new Uint8Array(await file.arrayBuffer()), file.name);
      setImage({ grey, name: file.name });
    } catch (e) {
      setImage(null);
      setProblem(e instanceof Error ? e.message : String(e));
    }
  };
  if (!layer) return null;
  return (
    <Accordion
      label="Paint from image…"
      initialOpen={false}
    >
      <div className={styles.layerEditor}>
        <div className={styles.row}>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
          >
            {image ? 'Choose another…' : 'Choose an image…'}
          </Button>
          {image && <span className={styles.hint}>{image.name}</span>}
        </div>
        <input
          ref={fileInput}
          className={styles.fileInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
          aria-label="Image to paint the layer from"
          onChange={e => {
            void open(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        {problem && <p className={styles.error}>{problem}</p>}
        <Segmented
          label="Fit"
          value={fit}
          options={[
            { value: 'stretch', label: 'Stretch', hint: 'The whole image covers the scene' },
            { value: 'crop', label: 'Crop', hint: 'Keeps the image’s shape, centred' },
          ]}
          onChange={value => setFit(value as 'stretch' | 'crop')}
        />
        <RangeField
          label="Paint where lighter than (%)"
          min={5}
          max={95}
          step={5}
          value={Math.round(threshold * 100)}
          onChange={e => setThreshold(Number((e.target as HTMLInputElement).value) / 100)}
        />
        <WithInfo
          text={`A greyscale image, top edge north, laid over the scene like a heightmap: white ground takes ${layer.name}, black keeps what it has. Locked ground stays as it is. One undo step.`}
        >
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !image}
            onClick={() =>
              image &&
              void perform({
                type: 'paintLayerFromImage',
                index,
                image: image.grey,
                fit,
                threshold,
              })
            }
          >
            Paint {layer.name}
          </Button>
        </WithInfo>
      </div>
    </Accordion>
  );
};

/** The tint brush, and the colour variation over the whole terrain. */
const TintMode: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <>
    <BrushBlock
      state={state}
      perform={perform}
      basics={false}
    />
    <Accordion
      label="Colour variation"
      initialOpen={false}
    >
      <div className={styles.layerEditor}>
        <WithInfo text="Large, soft patches of lighter and darker ground over the whole terrain, so a texture doesn't look repeated.">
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
        </WithInfo>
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
      </div>
    </Accordion>
  </>
);

/** Asks which texture a new layer starts with, then adds it as one undo step. */
export const NewLayer: React.FC<Props & { busy: boolean; onDone: () => void }> = ({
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
          <Hint label={`Add a ${texture.name.toLowerCase()} layer`}>
            <button
              key={texture.id}
              type="button"
              className={styles.layer}
              disabled={busy}
              onClick={() => add({ builtin: texture.id })}
            >
              <span
                className={styles.swatch}
                style={{ backgroundImage: `url("${texture.url}")` }}
              />
              <span className={styles.layerName}>{texture.name}</span>
            </button>
          </Hint>
        ))}
      </div>
      <span className={styles.label}>Or a cover that lies on the ground</span>
      <div className={styles.buttons}>
        {COVER_PRESETS.map(preset => (
          <Hint
            label={`A ${preset.name.toLowerCase()} layer that raises the ground a little and settles where ${preset.name.toLowerCase()} would`}
          >
            <Button
              key={preset.id}
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => {
                onDone();
                void perform({ type: 'addCoverLayer', preset: preset.id });
              }}
            >
              {preset.name} cover
            </Button>
          </Hint>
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
        <Info text="Any PNG, JPEG or WebP image; it is resized to a power of two on each side, at most 1024 pixels, if it needs to be." />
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
        accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
        aria-label="Import a texture for the new layer"
        onChange={e => {
          void importFile(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
    </div>
  );
};

/** Everything of Paint the card doesn't show: the layer's settings, colour variation, masks. */
export const PaintMore: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <section className={styles.section}>
    {state.brush.paintMode === 'tint' ? (
      <TintMode
        state={state}
        perform={perform}
        busy={busy}
      />
    ) : (
      <>
        <BrushBlock
          state={state}
          perform={perform}
          basics={false}
          strength={false}
          falloff={false}
        />
        <LayerEditor
          state={state}
          perform={perform}
          busy={busy}
        />
      </>
    )}
    <MasksBlock
      state={state}
      perform={perform}
      tab="paint"
    />
  </section>
);

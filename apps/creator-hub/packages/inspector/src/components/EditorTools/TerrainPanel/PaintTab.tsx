import React, { useEffect, useRef, useState } from 'react';
import { TbPlus } from 'react-icons/tb';

import { Button } from '../../Button';
import { Dropdown, TextField } from '../../ui';
import { BrushBlock, CommitRange } from './controls';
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
    </div>
  );
};

export const PaintTab: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <section className={styles.section}>
    <div
      className={styles.layers}
      role="radiogroup"
      aria-label="Paint layer"
    >
      {state.layers.map((layer, index) => (
        <button
          key={layer.id}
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
      ))}
      {state.layers.length < state.maxLayers && (
        <button
          type="button"
          className={styles.layer}
          disabled={busy}
          title="Add a layer"
          aria-label="Add a layer"
          onClick={() => void perform({ type: 'addLayer' })}
        >
          <span className={`${styles.swatch} ${styles.addSwatch}`}>
            <TbPlus size={18} />
          </span>
          <span className={styles.layerName}>Add</span>
        </button>
      )}
    </div>
    <BrushBlock
      state={state}
      perform={perform}
      strength={false}
      falloff={false}
    />
    <p className={styles.hint}>Shift paints the first layer. Alt+click picks the layer under it.</p>
    <LayerEditor
      state={state}
      perform={perform}
      busy={busy}
    />
  </section>
);

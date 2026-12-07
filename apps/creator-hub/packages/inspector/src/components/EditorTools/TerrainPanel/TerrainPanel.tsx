import React, { useEffect, useRef, useState } from 'react';

import { Button } from '../../Button';
import { CheckboxField, Dropdown, RangeField, TextField } from '../../ui';
import type { ToolPanelProps } from '../../../lib/tools/types';
import type { BrushKind } from '../../../lib/tools/terrain/brush';
import type { TerrainAction, TerrainState } from '../../../lib/tools/terrain/session';

import styles from './TerrainPanel.module.css';

const BRUSHES: { kind: BrushKind; label: string; hint: string }[] = [
  { kind: 'raise', label: 'Raise', hint: 'Lift the ground under the brush' },
  { kind: 'lower', label: 'Lower', hint: 'Dig the ground under the brush' },
  { kind: 'smooth', label: 'Smooth', hint: 'Even out bumps' },
  { kind: 'flatten', label: 'Flatten', hint: 'Level to the height where the stroke starts' },
  { kind: 'paint', label: 'Paint', hint: 'Cover the ground under the brush with a layer' },
];

const numberOf = (e: { target: unknown }) => Number((e.target as HTMLInputElement).value);

type Props = ToolPanelProps<TerrainState, TerrainAction>;

/** Name, texture, adding and removing for the paint layer the brush lays down. */
const LayerEditor: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const index = state.brush.layer;
  const layer = state.layers[index];
  const fileInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(layer?.name ?? '');

  useEffect(() => setName(layer?.name ?? ''), [layer?.id, layer?.name]);
  // The scene's images, listed again each time the editor opens.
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
          void perform({
            type: 'setLayerTexture',
            index,
            image: { path: String(e.target.value) },
          })
        }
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
          variant="secondary"
          size="sm"
          disabled={busy || state.layers.length >= state.maxLayers}
          onClick={() => void perform({ type: 'addLayer' })}
        >
          Add layer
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
      </p>
    </div>
  );
};

const TerrainPanel: React.FC<Props> = ({ state, perform }) => {
  const [replaceGround, setReplaceGround] = useState(true);
  const [fill, setFill] = useState(0);
  const busy = state.saving || state.status === 'loading';

  if (state.status === 'loading') {
    return <div className={styles.root}>Loading terrain…</div>;
  }

  if (state.status === 'error') {
    return (
      <div className={styles.root}>
        <h2 className={styles.title}>Terrain</h2>
        <p className={styles.error}>The terrain could not be loaded: {state.error}</p>
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => void perform({ type: 'reload' })}
        >
          Try again
        </Button>
      </div>
    );
  }

  if (state.status === 'empty') {
    return (
      <div className={styles.root}>
        <h2 className={styles.title}>Terrain</h2>
        <p className={styles.text}>
          Add ground you can sculpt across your {state.parcels} parcel
          {state.parcels === 1 ? '' : 's'}. It is saved as ordinary models, so it shows in every
          Decentraland client.
        </p>
        {state.hasGround && (
          <CheckboxField
            label="Replace the current ground tiles"
            checked={replaceGround}
            onChange={e => setReplaceGround(e.target.checked)}
          />
        )}
        <Button
          variant="primary"
          disabled={busy}
          onClick={() =>
            void perform({ type: 'create', replaceGround: state.hasGround && replaceGround })
          }
        >
          Create terrain
        </Button>
        {state.error && <p className={styles.error}>{state.error}</p>}
      </div>
    );
  }

  const overBudget = state.triangles > state.triangleBudget;
  const painting = state.brush.kind === 'paint';

  return (
    <div className={styles.root}>
      <h2 className={styles.title}>Terrain</h2>
      {!state.canSculpt && (
        <p className={styles.notice}>
          This viewport can't sculpt yet. Switch to the Babylon viewport to edit the terrain.
        </p>
      )}
      {state.layoutChanged && (
        <div className={styles.notice}>
          <p>The scene's parcels changed since the terrain was made.</p>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void perform({ type: 'sync' })}
          >
            Fit terrain to the parcels
          </Button>
        </div>
      )}

      {state.canSculpt && (
        <>
          <section className={styles.section}>
            <span className={styles.label}>Brush</span>
            <div
              className={styles.brushes}
              role="radiogroup"
              aria-label="Brush"
            >
              {BRUSHES.map(brush => (
                <button
                  key={brush.kind}
                  type="button"
                  role="radio"
                  aria-checked={state.brush.kind === brush.kind}
                  title={brush.hint}
                  className={styles.brush}
                  onClick={() => void perform({ type: 'setBrush', brush: { kind: brush.kind } })}
                >
                  {brush.label}
                </button>
              ))}
            </div>
            <RangeField
              label="Size (m)"
              min={0.5}
              max={16}
              step={0.5}
              value={state.brush.radius}
              onChange={e => void perform({ type: 'setBrush', brush: { radius: numberOf(e) } })}
            />
            {painting ? (
              <>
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
                      className={styles.layer}
                      onClick={() => void perform({ type: 'setBrush', brush: { layer: index } })}
                    >
                      <span
                        className={styles.swatch}
                        style={{ backgroundImage: layer.url ? `url("${layer.url}")` : undefined }}
                      />
                      {layer.name}
                    </button>
                  ))}
                </div>
                <LayerEditor
                  state={state}
                  perform={perform}
                  busy={busy}
                />
              </>
            ) : (
              <RangeField
                label="Strength"
                min={0.05}
                max={1}
                step={0.05}
                value={state.brush.strength}
                onChange={e => void perform({ type: 'setBrush', brush: { strength: numberOf(e) } })}
              />
            )}
            <p className={styles.hint}>
              Drag with the left mouse button to {painting ? 'paint' : 'sculpt'}. Right or middle
              drag moves the camera. Esc leaves the tool.
            </p>
          </section>

          <section className={styles.section}>
            <span className={styles.label}>Scene edges</span>
            <CheckboxField
              label="Keep the scene's outer edge at ground level"
              checked={state.edges.lock}
              disabled={busy}
              onChange={e =>
                void perform({
                  type: 'setEdges',
                  edges: { ...state.edges, lock: e.target.checked },
                })
              }
            />
            {state.edges.lock && (
              <RangeField
                label="Edge slope width (m)"
                min={0}
                max={8}
                step={0.5}
                value={state.edges.falloff}
                disabled={busy}
                onChange={e =>
                  void perform({
                    type: 'setEdges',
                    edges: { ...state.edges, falloff: numberOf(e) },
                  })
                }
              />
            )}
          </section>

          <section className={styles.section}>
            <span className={styles.label}>Fill</span>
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
                Fill
              </Button>
            </div>
          </section>
        </>
      )}

      <section className={styles.section}>
        <span className={styles.label}>Limits</span>
        <p className={styles.text}>Highest point allowed: {state.maxHeight.toFixed(1)} m</p>
        <p className={overBudget ? styles.error : styles.text}>
          Triangles: {state.triangles.toLocaleString()} of {state.triangleBudget.toLocaleString()}
        </p>
      </section>

      <div className={styles.footer}>
        {state.saving && <span className={styles.hint}>Saving…</span>}
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void perform({ type: 'remove' })}
        >
          Remove terrain
        </Button>
      </div>
      {state.error && <p className={styles.error}>{state.error}</p>}
    </div>
  );
};

export default TerrainPanel;

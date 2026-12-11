import React, { useEffect, useRef, useState } from 'react';
import { TbTrash } from 'react-icons/tb';

import { Button } from '../../Button';
import { Accordion, CheckboxField, ColorPicker, Dropdown } from '../../ui';
import { MAX_GRASS_BUDGET, MAX_SCATTER_TILT } from '../../../lib/tools/terrain/codec';
import type { ScatterWater } from '../../../lib/tools/terrain/codec';
import { MasksBlock, hexOfLinear, linearOfHex } from './advanced';
import { BrushBlock, CommitRange, Segmented } from './controls';
import type { Props } from './controls';
import type { TerrainAction } from '../../../lib/tools/terrain/session';

import styles from './TerrainPanel.module.css';

/** Where a model's copies may stand around water, as the scatter tab offers it. */
const WATER_PLACES: { value: ScatterWater; label: string; hint: string }[] = [
  { value: 'dry', label: 'Avoid water', hint: 'No copies under water; ones already there hide.' },
  { value: 'anywhere', label: 'Anywhere', hint: 'Copies stand on the ground, wet or dry.' },
  {
    value: 'shallow',
    label: 'Only in shallow water',
    hint: 'On the bed of water up to 0.8 m deep: reeds, stones, sunken logs.',
  },
  {
    value: 'shore',
    label: 'Only at the shore',
    hint: 'At the waterline and on the bank up to 1.5 m from it.',
  },
  {
    value: 'floating',
    label: 'Floating on the water',
    hint: 'On the surface of any water: lily pads, leaves.',
  },
];

/** Pick a model to scatter: one of the scene's, or an asset pack's nature model. */
const AddModel: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const [open, setOpen] = useState(state.scatter.length === 0);
  const performRef = useRef(perform);
  performRef.current = perform;
  useEffect(() => {
    if (open) void performRef.current({ type: 'listModels' });
  }, [open]);

  if (!open) {
    return (
      <Button
        variant="secondary"
        size="sm"
        disabled={busy}
        onClick={() => setOpen(true)}
      >
        Add model…
      </Button>
    );
  }
  const used = new Set(state.scatter.map(m => m.src));
  return (
    <div className={styles.layerEditor}>
      <Dropdown
        label="A model from the scene"
        placeholder={state.sceneModels.length ? 'Choose a model' : 'No models in the scene'}
        searchable
        disabled={busy || state.sceneModels.length === 0}
        options={state.sceneModels
          .filter(path => !used.has(path))
          .map(path => ({ value: path, label: path }))}
        value=""
        onChange={e => {
          setOpen(false);
          void perform({ type: 'addScatterModel', source: { src: String(e.target.value) } });
        }}
      />
      {state.catalogModels === null ? (
        <p className={styles.hint}>Loading the asset packs…</p>
      ) : state.catalogModels.length > 0 ? (
        <>
          <span className={styles.label}>From the asset packs: Nature</span>
          <div className={styles.catalog}>
            {state.catalogModels.map(model => (
              <button
                key={model.id}
                type="button"
                className={styles.catalogItem}
                disabled={busy}
                title={model.name}
                onClick={() => {
                  setOpen(false);
                  void perform({ type: 'addScatterModel', source: { catalogId: model.id } });
                }}
              >
                {model.thumbnail ? (
                  <img
                    src={model.thumbnail}
                    alt=""
                  />
                ) : (
                  <span className={styles.swatch} />
                )}
                <span className={styles.layerName}>{model.name}</span>
              </button>
            ))}
          </div>
        </>
      ) : null}
      {state.scatter.length > 0 && (
        <Button
          variant="text"
          size="sm"
          onClick={() => setOpen(false)}
        >
          Cancel
        </Button>
      )}
      <p className={styles.hint}>
        Still models only: rigged or animated ones are refused. Each parcel saves one file per
        model, so a copy costs only its triangles.
      </p>
    </div>
  );
};

/** One model's settings: how many, how big, how turned and tilted, how it stands. */
const ModelSettings: React.FC<Props & { busy: boolean; index: number }> = ({
  state,
  perform,
  busy,
  index,
}) => {
  const model = state.scatter[index];
  if (!model) return null;
  type Patch = Extract<TerrainAction, { type: 'setScatterModel' }>['patch'];
  const set = (values: Patch) => void perform({ type: 'setScatterModel', index, patch: values });
  return (
    <Accordion label={`${model.name} settings`}>
      <div className={styles.layerEditor}>
        <CommitRange
          label="Copies per 10 m²"
          min={0.2}
          max={20}
          step={0.2}
          value={model.density}
          disabled={busy}
          onCommit={density => set({ density })}
        />
        <div className={styles.pair}>
          <CommitRange
            label="Smallest"
            min={0.1}
            max={4}
            step={0.05}
            value={model.scaleMin}
            disabled={busy}
            onCommit={scaleMin => set({ scaleMin })}
          />
          <CommitRange
            label="Largest"
            min={0.1}
            max={4}
            step={0.05}
            value={model.scaleMax}
            disabled={busy}
            onCommit={scaleMax => set({ scaleMax })}
          />
        </div>
        <CommitRange
          label="Random heading (°)"
          min={0}
          max={360}
          step={15}
          value={model.turnMax}
          disabled={busy}
          onCommit={turnMax => set({ turnMax })}
        />
        <CommitRange
          label="Random tilt (°)"
          min={0}
          max={MAX_SCATTER_TILT}
          step={1}
          value={model.tiltMax}
          disabled={busy}
          onCommit={tiltMax => set({ tiltMax })}
        />
        <Segmented
          label="Stands"
          value={model.lean ? 'lean' : 'upright'}
          disabled={busy}
          options={[
            { value: 'upright', label: 'Upright', hint: 'Trees and posts stand straight' },
            { value: 'lean', label: 'With the slope', hint: 'Rocks and bushes follow the ground' },
          ]}
          onChange={value => set({ lean: value === 'lean' })}
        />
        <Dropdown
          label="Water"
          disabled={busy}
          options={WATER_PLACES}
          value={model.water}
          onChange={e => set({ water: e.target.value as ScatterWater })}
        />
        <p className={styles.hint}>
          {WATER_PLACES.find(place => place.value === model.water)?.hint}
        </p>
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          title="Removes every copy of this model"
          onClick={() => void perform({ type: 'removeScatterModel', index })}
        >
          <TbTrash /> Remove model
        </Button>
      </div>
    </Accordion>
  );
};

/** Grass: the brush paints density; the settings say where and how it grows. */
const GrassMode: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const grass = state.grass;
  return (
    <>
      <BrushBlock
        state={state}
        perform={perform}
      />
      <p className={styles.hint}>
        Drag to grow grass · Shift thins it. It shows once the stroke is saved, on the layers below.
      </p>
      <div
        className={styles.chips}
        role="group"
        aria-label="Grows on"
      >
        <span className={styles.label}>Grows on</span>
        {state.layers.map(layer => {
          const on = grass.layers.includes(layer.id);
          return (
            <button
              key={layer.id}
              type="button"
              aria-pressed={on}
              className={styles.chip}
              disabled={busy}
              onClick={() =>
                void perform({
                  type: 'setGrass',
                  patch: {
                    layers: on
                      ? grass.layers.filter(id => id !== layer.id)
                      : [...grass.layers, layer.id],
                  },
                })
              }
            >
              {layer.name}
            </button>
          );
        })}
      </div>
      <Accordion label="Grass settings">
        <div className={styles.layerEditor}>
          <CommitRange
            label="Blade height (m)"
            min={0.1}
            max={2}
            step={0.05}
            value={grass.height}
            disabled={busy}
            onCommit={height => void perform({ type: 'setGrass', patch: { height } })}
          />
          <CheckboxField
            label="Avoid water"
            checked={grass.avoidWater}
            disabled={busy}
            title="Grows no grass under water"
            onChange={e =>
              void perform({ type: 'setGrass', patch: { avoidWater: e.target.checked } })
            }
          />
          <ColorPicker
            label="Colour"
            value={hexOfLinear(grass.color)}
            disabled={busy}
            onChange={e =>
              void perform({
                type: 'setGrass',
                patch: { color: linearOfHex(String(e.target.value)) },
              })
            }
          />
          {state.layers
            .filter(layer => grass.layers.includes(layer.id))
            .map(layer => {
              const own = grass.layerColors?.[layer.id];
              const setOwn = (color: [number, number, number] | null) => {
                const next = { ...grass.layerColors };
                if (color) next[layer.id] = color;
                else delete next[layer.id];
                void perform({ type: 'setGrass', patch: { layerColors: next } });
              };
              return (
                <div
                  key={layer.id}
                  className={styles.layerEditor}
                >
                  <CheckboxField
                    label={`Own colour on ${layer.name}`}
                    checked={!!own}
                    disabled={busy}
                    title="Grass on this layer keeps its own colour; the Colour above no longer changes it"
                    onChange={e => setOwn(e.target.checked ? grass.color : null)}
                  />
                  {own && (
                    <ColorPicker
                      label={`Grass on ${layer.name}`}
                      value={hexOfLinear(own)}
                      disabled={busy}
                      onChange={e => setOwn(linearOfHex(String(e.target.value)))}
                    />
                  )}
                </div>
              );
            })}
          <p className={styles.hint}>
            Colour is for all grass; give a layer its own colour to keep, say, dry grass on Dirt and
            green grass on Grass.
          </p>
          <CommitRange
            label="Triangles per parcel"
            min={0}
            max={MAX_GRASS_BUDGET}
            step={100}
            value={grass.budget}
            disabled={busy}
            onCommit={budget => void perform({ type: 'setGrass', patch: { budget } })}
          />
          <p className={styles.hint}>
            Each tuft is 4 triangles. Past the budget a parcel's grass thins evenly, so the scene
            stays inside its triangle limit.
          </p>
        </div>
      </Accordion>
    </>
  );
};

export const ScatterTab: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const index = state.brush.model;
  const model = state.scatter[index];
  const mix = state.brush.mix;
  const grass = state.brush.scatterMode === 'grass';
  return (
    <section className={styles.section}>
      <Segmented
        label="Scatter"
        value={state.brush.scatterMode}
        options={[
          { value: 'models', label: 'Models' },
          { value: 'grass', label: 'Grass' },
        ]}
        onChange={scatterMode => void perform({ type: 'setBrush', brush: { scatterMode } })}
      />
      {grass ? (
        <GrassMode
          state={state}
          perform={perform}
          busy={busy}
        />
      ) : (
        <>
          {state.scatter.length > 0 && (
            <div
              className={styles.modelList}
              role="radiogroup"
              aria-label="Model to scatter"
            >
              {state.scatter.map((m, i) => (
                <div
                  key={m.id}
                  className={styles.modelRow}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={index === i}
                    className={styles.modelItem}
                    onClick={() => void perform({ type: 'setBrush', brush: { model: i } })}
                  >
                    <span>{m.name}</span>
                    <span className={styles.hint}>
                      {m.problem
                        ? m.problem
                        : `${m.copies} placed · ${m.triangles.toLocaleString()} tris each`}
                    </span>
                  </button>
                  <CheckboxField
                    label="In brush"
                    checked={mix.includes(i)}
                    onChange={e =>
                      void perform({
                        type: 'setBrush',
                        brush: {
                          mix: e.target.checked ? [...mix, i] : mix.filter(x => x !== i),
                        },
                      })
                    }
                  />
                  {mix.length > 1 && mix.includes(i) && (
                    <CommitRange
                      label="Weight"
                      min={0.1}
                      max={10}
                      step={0.1}
                      value={m.weight}
                      disabled={busy}
                      onCommit={weight =>
                        void perform({ type: 'setScatterModel', index: i, patch: { weight } })
                      }
                    />
                  )}
                </div>
              ))}
            </div>
          )}
          <AddModel
            state={state}
            perform={perform}
            busy={busy}
          />
          {model && (
            <>
              <Segmented
                label="Brush"
                value={state.brush.erase ? 'erase' : 'place'}
                options={[
                  { value: 'place', label: 'Place' },
                  { value: 'erase', label: 'Erase' },
                ]}
                onChange={value =>
                  void perform({ type: 'setBrush', brush: { erase: value === 'erase' } })
                }
              />
              <BrushBlock
                state={state}
                perform={perform}
                falloff={false}
              />
              <p className={styles.hint}>
                {mix.length > 1
                  ? 'Drag to place the ticked models by weight · Shift erases them.'
                  : 'Drag to place copies · Shift erases this model.'}
              </p>
              <ModelSettings
                state={state}
                perform={perform}
                busy={busy}
                index={index}
              />
            </>
          )}
        </>
      )}
      <MasksBlock
        state={state}
        perform={perform}
        tab="scatter"
      />
    </section>
  );
};

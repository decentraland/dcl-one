import React, { useEffect, useRef } from 'react';
import { TbTrash } from 'react-icons/tb';

import { t } from '../../../lib/i18n';
import { Button } from '../../Button';
import { CheckboxField, ColorPicker, Dropdown } from '../../ui';
import { Section } from './Section';
import { MAX_GRASS_BUDGET, MAX_SCATTER_TILT } from '../../../lib/tools/terrain/codec';
import type { ScatterWater } from '../../../lib/tools/terrain/codec';
import { MasksBlock, hexOfLinear, linearOfHex } from './advanced';
import { BrushBlock, CommitRange, Segmented } from './controls';
import type { Props } from './controls';
import type { TerrainAction } from '../../../lib/tools/terrain/session';

import styles from './TerrainPanel.module.css';
import { Hint, WithInfo } from '../shared/Hint';

/** Where a model's copies may stand around water, as the scatter tab offers it. */
const WATER_PLACES: { value: ScatterWater; label: string; hint: string }[] = [
  {
    value: 'dry',
    label: t('Avoid water'),
    hint: t('No copies under water; ones already there hide.'),
  },
  { value: 'anywhere', label: t('Anywhere'), hint: t('Copies stand on the ground, wet or dry.') },
  {
    value: 'shallow',
    label: t('Only in shallow water'),
    hint: t('On the bed of water up to 0.8 m deep: reeds, stones, sunken logs.'),
  },
  {
    value: 'shore',
    label: t('Only at the shore'),
    hint: t('At the waterline and on the bank up to 1.5 m from it.'),
  },
  {
    value: 'floating',
    label: t('Floating on the water'),
    hint: t('On the surface of any water: lily pads, leaves.'),
  },
];

/**
 * Pick a model to scatter: one of the scene's, or an asset pack's nature model. `onClose`
 * puts the picker away again; without it (no model yet) the picker stays.
 */
export const AddModel: React.FC<Props & { busy: boolean; onClose?: () => void }> = ({
  state,
  perform,
  busy,
  onClose,
}) => {
  const performRef = useRef(perform);
  performRef.current = perform;
  useEffect(() => {
    void performRef.current({ type: 'listModels' });
  }, []);
  const add = (source: { src: string } | { catalogId: string }) => {
    onClose?.();
    void perform({ type: 'addScatterModel', source });
  };

  const used = new Set(state.scatter.map(m => m.src));
  return (
    <div className={styles.layerEditor}>
      <Dropdown
        label={t('A model from the scene')}
        placeholder={state.sceneModels.length ? t('Choose a model') : t('No models in the scene')}
        searchable
        disabled={busy || state.sceneModels.length === 0}
        options={state.sceneModels
          .filter(path => !used.has(path))
          .map(path => ({ value: path, label: path }))}
        value=""
        onChange={e => add({ src: String(e.target.value) })}
      />
      {state.catalogModels === null ? (
        <p className={styles.hint}>{t('Loading the asset packs…')}</p>
      ) : state.catalogModels.length > 0 ? (
        <>
          <span className={styles.label}>{t('From the asset packs: Nature')}</span>
          <div className={styles.catalog}>
            {state.catalogModels.map(model => (
              <Hint
                key={model.id}
                label={model.name}
              >
                <button
                  type="button"
                  className={styles.catalogItem}
                  disabled={busy}
                  onClick={() => add({ catalogId: model.id })}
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
              </Hint>
            ))}
          </div>
        </>
      ) : null}
      {onClose && (
        <Button
          variant="text"
          size="sm"
          onClick={onClose}
        >
          {t('Cancel')}
        </Button>
      )}
      <p className={styles.hint}>
        {t(
          'Still models only: rigged or animated ones are refused. Each parcel saves one file per model, so a copy costs only its triangles.',
        )}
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
    <Section
      label={model.name}
      initialOpen
    >
      <div className={styles.layerEditor}>
        <CommitRange
          label={t('Copies per 10 m²')}
          min={0.2}
          max={20}
          step={0.2}
          value={model.density}
          disabled={busy}
          onCommit={density => set({ density })}
        />
        <div className={styles.pair}>
          <CommitRange
            label={t('Smallest')}
            min={0.1}
            max={4}
            step={0.05}
            value={model.scaleMin}
            disabled={busy}
            onCommit={scaleMin => set({ scaleMin })}
          />
          <CommitRange
            label={t('Largest')}
            min={0.1}
            max={4}
            step={0.05}
            value={model.scaleMax}
            disabled={busy}
            onCommit={scaleMax => set({ scaleMax })}
          />
        </div>
        <CommitRange
          label={t('Random heading (°)')}
          min={0}
          max={360}
          step={15}
          value={model.turnMax}
          disabled={busy}
          onCommit={turnMax => set({ turnMax })}
        />
        <CommitRange
          label={t('Random tilt (°)')}
          min={0}
          max={MAX_SCATTER_TILT}
          step={1}
          value={model.tiltMax}
          disabled={busy}
          onCommit={tiltMax => set({ tiltMax })}
        />
        <Segmented
          label={t('Stands')}
          value={model.lean ? 'lean' : 'upright'}
          disabled={busy}
          options={[
            { value: 'upright', label: t('Upright'), hint: t('Trees and posts stand straight') },
            {
              value: 'lean',
              label: t('With the slope'),
              hint: t('Rocks and bushes follow the ground'),
            },
          ]}
          onChange={value => set({ lean: value === 'lean' })}
        />
        <Dropdown
          label={t('Water')}
          disabled={busy}
          options={WATER_PLACES}
          value={model.water}
          onChange={e => set({ water: e.target.value as ScatterWater })}
        />
        <p className={styles.hint}>
          {WATER_PLACES.find(place => place.value === model.water)?.hint}
        </p>
        <Hint label={t('Removes every copy of this model')}>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void perform({ type: 'removeScatterModel', index })}
          >
            <TbTrash /> {t('Remove model')}
          </Button>
        </Hint>
      </div>
    </Section>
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
        basics={false}
      />
      <Section
        label={t('Grass')}
        initialOpen
      >
        <div className={styles.layerEditor}>
          <CommitRange
            label={t('Blade height (m)')}
            min={0.1}
            max={2}
            step={0.05}
            value={grass.height}
            disabled={busy}
            onCommit={height => void perform({ type: 'setGrass', patch: { height } })}
          />
          <Hint label={t('Grows no grass under water')}>
            <CheckboxField
              label={t('Avoid water')}
              checked={grass.avoidWater}
              disabled={busy}
              onChange={e =>
                void perform({ type: 'setGrass', patch: { avoidWater: e.target.checked } })
              }
            />
          </Hint>
          <WithInfo
            text={t(
              'Blades take the colour of the ground they grow from: green on Grass, dry on Sand or Dirt. Turn it off to give all grass one colour.',
            )}
          >
            <CheckboxField
              label={t('Match the ground')}
              checked={grass.matchGround}
              disabled={busy}
              onChange={e =>
                void perform({ type: 'setGrass', patch: { matchGround: e.target.checked } })
              }
            />
          </WithInfo>
          {!grass.matchGround && (
            <WithInfo
              text={t(
                'Colour is for all grass; give a layer its own colour to keep, say, dry grass on Dirt and green grass on Grass.',
              )}
            >
              <ColorPicker
                label={t('Colour')}
                value={hexOfLinear(grass.color)}
                disabled={busy}
                onChange={e =>
                  void perform({
                    type: 'setGrass',
                    patch: { color: linearOfHex(String(e.target.value)) },
                  })
                }
              />
            </WithInfo>
          )}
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
                  <Hint
                    label={t(
                      'Grass on this layer keeps a colour of its own, whatever the ground or the Colour above',
                    )}
                  >
                    <CheckboxField
                      label={t('Own colour on {name}', { name: layer.name })}
                      checked={!!own}
                      disabled={busy}
                      onChange={e => setOwn(e.target.checked ? grass.color : null)}
                    />
                  </Hint>
                  {own && (
                    <ColorPicker
                      label={t('Grass on {name}', { name: layer.name })}
                      value={hexOfLinear(own)}
                      disabled={busy}
                      onChange={e => setOwn(linearOfHex(String(e.target.value)))}
                    />
                  )}
                </div>
              );
            })}
          <WithInfo
            text={t(
              "Each tuft is 4 triangles. Past the budget a parcel's grass thins evenly, so the scene stays inside its triangle limit.",
            )}
          >
            <CommitRange
              label={t('Triangles per parcel')}
              min={0}
              max={MAX_GRASS_BUDGET}
              step={100}
              value={grass.budget}
              disabled={busy}
              onCommit={budget => void perform({ type: 'setGrass', patch: { budget } })}
            />
          </WithInfo>
        </div>
      </Section>
    </>
  );
};

/** Everything of Scatter the card doesn't show: a model's settings and weights, grass settings, masks. */
export const ScatterMore: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const index = state.brush.model;
  const model = state.scatter[index];
  const mix = state.brush.mix;
  return (
    <section className={styles.section}>
      {state.brush.scatterMode === 'grass' ? (
        <GrassMode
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
            falloff={false}
          />
          {mix.length > 1 && (
            <div
              className={styles.layerEditor}
              role="group"
              aria-label={t('Weights')}
            >
              <span className={styles.label}>{t('How often each model is placed')}</span>
              {mix.map(i => {
                const m = state.scatter[i];
                if (!m) return null;
                return (
                  <CommitRange
                    key={m.id}
                    label={m.name}
                    min={0.1}
                    max={10}
                    step={0.1}
                    value={m.weight}
                    disabled={busy}
                    onCommit={weight =>
                      void perform({ type: 'setScatterModel', index: i, patch: { weight } })
                    }
                  />
                );
              })}
            </div>
          )}
          {model && (
            <>
              <p className={styles.hint}>
                {model.problem ??
                  t('{name}: {copies} placed · {triangles} triangles each', {
                    name: model.name,
                    copies: model.copies,
                    triangles: model.triangles.toLocaleString(),
                  })}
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

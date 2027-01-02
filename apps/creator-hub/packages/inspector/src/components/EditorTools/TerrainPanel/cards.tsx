import React, { useEffect, useRef, useState } from 'react';
import { TbArrowsShuffle, TbEraser, TbPalette, TbPhoto, TbPlus, TbTree, TbX } from 'react-icons/tb';

import { t } from '../../../lib/i18n';
import { Button } from '../../Button';
import type { Preset } from '../../../lib/tools/terrain/generate';
import { WATER_STYLES } from '../../../lib/tools/terrain/codec';
import type { WaterStyle } from '../../../lib/tools/terrain/codec';
import type { SculptKind } from '../../../lib/tools/terrain/session';
import {
  AUTO_LAYER,
  MAX_BRUSH_RADIUS,
  MIN_BRUSH_RADIUS,
  MIN_BRUSH_STRENGTH,
} from '../../../lib/tools/terrain/session';
import { TintField } from './advanced';
import type { Props } from './controls';
import { NewLayer } from './PaintTab';
import { AddModel } from './ScatterTab';
import { STYLE_LABELS } from './WaterTab';

import flatArt from './presets/flat.jpg';
import rollingArt from './presets/rolling.jpg';
import valleyArt from './presets/valley.jpg';
import islandArt from './presets/island.jpg';

import { usePreview } from '../shared/preview';
import { SculptProfile } from './SculptProfile';
import { SCULPT_ICONS } from './sculptIcons';
import { SCATTER_ART, WATER_ART } from './pictures';

import styles from '../shared/Overlay.module.css';
import { Hint } from '../shared/Hint';

export type CardProps = Props & {
  busy: boolean;
  /** Opens the tool's further settings under the card and brings them into view. */
  openMore(): void;
  /** The tool's further settings, shown at the end of the part of the card that scrolls. */
  more: React.ReactNode;
};

/**
 * Everything of a card under its pictures, followed by the tool's further settings. This part
 * scrolls when the panel is taller than the viewport; the pictures above it stay put.
 */
export const CardBody: React.FC<{ more: React.ReactNode; children?: React.ReactNode }> = ({
  more,
  children,
}) => (
  <div className={styles.cardBody}>
    {children}
    {more}
  </div>
);

// Pictures of each preset as the tool makes it on a 3×3 scene, taken in the Bevy viewport from
// one camera in a low morning sun so the slopes shade, cropped inside the scene.
export const PRESETS: { preset: Preset; label: string; art: string; line: string }[] = [
  { preset: 'flat', label: t('Flat'), art: flatArt, line: t('Level ground to build on') },
  { preset: 'rolling', label: t('Rolling hills'), art: rollingArt, line: t('Soft hills all over') },
  {
    preset: 'valley',
    label: t('Valley with pond'),
    art: valleyArt,
    line: t('High sides around a low middle with a pond'),
  },
  {
    preset: 'island',
    label: t('Island'),
    art: islandArt,
    line: t('Land in the middle, water around'),
  },
];

/** A labelled slider with its value beside it, small enough for a card. */
const MiniSlider: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  text: string;
  onChange(value: number): void;
}> = ({ label, value, min, max, step, text, onChange }) => (
  <label className={styles.mini}>
    <span className={styles.miniLabel}>{label}</span>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={e => onChange(Number(e.target.value))}
    />
    <output className={styles.miniValue}>{text}</output>
  </label>
);

/** Brush size and, when the brush has one, strength. */
export const BrushSliders: React.FC<Props & { strength?: boolean; sizeLabel?: string }> = ({
  state,
  perform,
  strength = true,
  sizeLabel = t('Size'),
}) => (
  <div className={styles.sliders}>
    <Hint label={t('[ and ] over the viewport')}>
      <MiniSlider
        label={sizeLabel}
        min={MIN_BRUSH_RADIUS}
        max={MAX_BRUSH_RADIUS}
        step={0.5}
        value={state.brush.radius}
        text={`${state.brush.radius.toFixed(1)} m`}
        onChange={radius => void perform({ type: 'setBrush', brush: { radius } })}
      />
    </Hint>
    {strength && (
      <Hint label={t('Shift+[ and Shift+] over the viewport')}>
        <MiniSlider
          label={t('Strength')}
          min={MIN_BRUSH_STRENGTH}
          max={1}
          step={0.05}
          value={state.brush.strength}
          text={`${Math.round(state.brush.strength * 100)}%`}
          onChange={value => void perform({ type: 'setBrush', brush: { strength: value } })}
        />
      </Hint>
    )}
  </div>
);

const KIND_TILES: { kind: SculptKind; label: string; icon: React.ReactNode; title: string }[] = [
  {
    kind: 'raise',
    label: t('Raise'),
    icon: SCULPT_ICONS.raise,
    title: t('Pushes ground up. Shift lowers'),
  },
  {
    kind: 'lower',
    label: t('Lower'),
    icon: SCULPT_ICONS.lower,
    title: t('Digs it down. Shift raises'),
  },
  {
    kind: 'smooth',
    label: t('Smooth'),
    icon: SCULPT_ICONS.smooth,
    title: t('Evens out bumps. Ctrl smooths with any brush'),
  },
  {
    kind: 'flatten',
    label: t('Flatten'),
    icon: SCULPT_ICONS.flatten,
    title: t('Levels to one height. Alt+click picks it'),
  },
  {
    kind: 'ramp',
    label: t('Ramp'),
    icon: SCULPT_ICONS.ramp,
    title: t('Click a start, then an end'),
  },
  {
    kind: 'stamp',
    label: t('Stamp'),
    icon: SCULPT_ICONS.stamp,
    title: t('Presses a shape into the ground'),
  },
  {
    kind: 'holes',
    label: t('Hole'),
    icon: SCULPT_ICONS.holes,
    title: t('Cuts through the ground. Shift fills'),
  },
];

export const SculptCard: React.FC<CardProps> = ({ state, perform, more }) => {
  const hover = usePreview();
  const kind = state.brush.kind;
  const plain = kind !== 'ramp' && kind !== 'stamp' && kind !== 'holes';
  return (
    <>
      <div
        className={styles.tiles}
        role="radiogroup"
        aria-label={t('Sculpt brush')}
      >
        {KIND_TILES.map((tile, i) => (
          <button
            key={tile.kind}
            type="button"
            role="radio"
            aria-checked={kind === tile.kind}
            className={styles.tile}
            {...hover({
              id: `sculpt-${tile.kind}`,
              art: <SculptProfile kind={tile.kind} />,
              line: tile.title,
            })}
            onClick={() => void perform({ type: 'setBrush', brush: { kind: tile.kind } })}
          >
            {tile.icon}
            <span>{tile.label}</span>
            <kbd className={styles.key}>{i + 1}</kbd>
          </button>
        ))}
      </div>
      <CardBody more={more}>
        {kind === 'stamp' && (
          <div
            className={styles.chips}
            role="radiogroup"
            aria-label={t('Stamp')}
          >
            {state.stamps.map(st => (
              <button
                key={st.id}
                type="button"
                role="radio"
                aria-checked={state.brush.stamp === st.id}
                className={styles.chip}
                onClick={() => void perform({ type: 'setBrush', brush: { stamp: st.id } })}
              >
                {st.custom ? st.name : t(st.name)}
              </button>
            ))}
          </div>
        )}
        {kind === 'ramp' && (
          <p
            className={styles.status}
            aria-live="polite"
          >
            {state.rampStart
              ? t('From {y} m · click the end', { y: state.rampStart.y.toFixed(2) })
              : t('Click the start')}
          </p>
        )}
        <BrushSliders
          state={state}
          perform={perform}
          strength={plain}
          sizeLabel={kind === 'ramp' ? t('Width') : t('Size')}
        />
      </CardBody>
    </>
  );
};

export const PaintCard: React.FC<CardProps> = ({ state, perform, busy, openMore, more }) => {
  const hover = usePreview();
  const [adding, setAdding] = useState(false);
  const tint = state.brush.paintMode === 'tint';
  const performRef = useRef(perform);
  performRef.current = perform;
  useEffect(() => {
    if (adding) void performRef.current({ type: 'listImages' });
  }, [adding]);
  const pickLayer = (layer: number) =>
    void perform({ type: 'setBrush', brush: { paintMode: 'texture', layer } });
  return (
    <>
      <div
        className={styles.swatches}
        role="radiogroup"
        aria-label={t('Paint layer')}
      >
        <button
          type="button"
          role="radio"
          aria-checked={!tint && state.brush.layer === AUTO_LAYER}
          aria-label={t('Auto')}
          className={styles.swatch}
          {...hover({
            id: 'paint-auto',
            art: <span className={`${styles.previewSwatch} ${styles.swatchAuto}`}>A</span>,
            line: t("Hands the ground back to the layers' slope rules"),
          })}
          onClick={() => pickLayer(AUTO_LAYER)}
        >
          <span className={`${styles.swatchArt} ${styles.swatchAuto}`}>A</span>
          <span className={styles.swatchName}>{t('Auto')}</span>
          <kbd className={styles.key}>0</kbd>
        </button>
        {state.layers.map((layer, index) => (
          <button
            key={layer.id}
            type="button"
            role="radio"
            aria-checked={!tint && state.brush.layer === index}
            aria-label={layer.name}
            className={styles.swatch}
            {...hover({
              id: `paint-${layer.id}`,
              art: (
                <span
                  className={styles.previewSwatch}
                  style={{ backgroundImage: layer.url ? `url("${layer.url}")` : undefined }}
                />
              ),
              line: t('Paints {name}. Shift paints it away', { name: layer.name }),
            })}
            onClick={() => pickLayer(index)}
          >
            <span
              className={styles.swatchArt}
              style={{ backgroundImage: layer.url ? `url("${layer.url}")` : undefined }}
            />
            <span className={styles.swatchName}>{layer.name}</span>
            {index < 9 && <kbd className={styles.key}>{index + 1}</kbd>}
          </button>
        ))}
        {state.layers.length < state.maxLayers && (
          <Hint label={t('Add a layer')}>
            <button
              type="button"
              className={styles.swatch}
              disabled={busy}
              aria-label={t('Add a layer')}
              aria-expanded={adding}
              onClick={() => setAdding(!adding)}
            >
              <span className={`${styles.swatchArt} ${styles.swatchAdd}`}>
                <TbPlus size={20} />
              </span>
              <span className={styles.swatchName}>{t('Add')}</span>
            </button>
          </Hint>
        )}
      </div>
      <CardBody more={more}>
        {adding && state.layers.length < state.maxLayers && (
          <div className={styles.inset}>
            <NewLayer
              state={state}
              perform={perform}
              busy={busy}
              onDone={() => setAdding(false)}
            />
          </div>
        )}
        <div className={styles.actions}>
          <Hint label={t('Colour the ground; Shift removes the tint')}>
            <button
              type="button"
              className={styles.action}
              aria-pressed={tint}
              onClick={() =>
                void perform({ type: 'setBrush', brush: { paintMode: tint ? 'texture' : 'tint' } })
              }
            >
              <TbPalette /> {t('Tint')}
            </button>
          </Hint>
          <Hint label={t("Paint a layer from a greyscale image, and the layer's own settings")}>
            <button
              type="button"
              className={styles.action}
              onClick={openMore}
            >
              <TbPhoto /> {t('From image')}
            </button>
          </Hint>
        </div>
        {tint && (
          <TintField
            state={state}
            perform={perform}
          />
        )}
        <BrushSliders
          state={state}
          perform={perform}
          strength={tint}
        />
      </CardBody>
    </>
  );
};

export const ScatterCard: React.FC<CardProps> = ({ state, perform, busy, more }) => {
  const hover = usePreview();
  const [adding, setAdding] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  // Under a long model list the picker opens out of sight: bring it into view.
  useEffect(() => {
    if (adding) picker.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [adding]);
  const grass = state.brush.scatterMode === 'grass';
  const performRef = useRef(perform);
  performRef.current = perform;
  // The asset packs' pictures, for the models' thumbnails.
  useEffect(() => {
    void performRef.current({ type: 'listModels' });
  }, []);
  const mix = state.brush.mix;
  const picked = (i: number) => (mix.length > 0 ? mix.includes(i) : state.brush.model === i);
  const toggle = (i: number) => {
    const current = mix.length > 0 ? mix : [state.brush.model];
    if (current.includes(i)) {
      if (current.length === 1) return;
      const next = current.filter(x => x !== i);
      void perform({
        type: 'setBrush',
        brush: { mix: next.length > 1 ? next : [], model: next[0] },
      });
    } else {
      const next = [...current, i];
      void perform({ type: 'setBrush', brush: { mix: next, model: i } });
    }
  };
  const thumbnail = (name: string) =>
    state.catalogModels?.find(model => model.name === name)?.thumbnail;
  const picture = (name: string) => SCATTER_ART[name];
  return (
    <>
      <div
        className={styles.segmented}
        role="radiogroup"
        aria-label={t('Scatter')}
      >
        {(['models', 'grass'] as const).map(mode => (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={state.brush.scatterMode === mode}
            onClick={() => void perform({ type: 'setBrush', brush: { scatterMode: mode } })}
          >
            {mode === 'models' ? t('Models') : t('Grass')}
          </button>
        ))}
      </div>
      {grass ? (
        <div
          className={styles.swatches}
          role="group"
          aria-label={t('Grows on')}
        >
          {state.layers.map(layer => {
            const on = state.grass.layers.includes(layer.id);
            return (
              <Hint
                key={layer.id}
                label={
                  on
                    ? t('Grass grows on {name}', { name: layer.name })
                    : t('No grass on {name}', { name: layer.name })
                }
              >
                <button
                  type="button"
                  aria-pressed={on}
                  aria-label={layer.name}
                  className={styles.swatch}
                  disabled={busy}
                  onClick={() =>
                    void perform({
                      type: 'setGrass',
                      patch: {
                        layers: on
                          ? state.grass.layers.filter(id => id !== layer.id)
                          : [...state.grass.layers, layer.id],
                      },
                    })
                  }
                >
                  <span
                    className={styles.swatchArt}
                    style={{ backgroundImage: layer.url ? `url("${layer.url}")` : undefined }}
                  />
                  <span className={styles.swatchName}>{layer.name}</span>
                </button>
              </Hint>
            );
          })}
        </div>
      ) : (
        <>
          <div
            className={styles.models}
            role="group"
            aria-label={t('Models in the brush')}
          >
            {state.scatter.map((m, i) => {
              const scene = picture(m.name);
              const art = scene ?? thumbnail(m.name);
              return (
                <div
                  key={m.id}
                  className={styles.modelTile}
                >
                  <button
                    type="button"
                    aria-pressed={picked(i)}
                    className={styles.model}
                    data-problem={m.problem ? true : undefined}
                    {...hover({
                      id: `scatter-${m.id}`,
                      art: art ? (
                        <img
                          src={art}
                          alt=""
                          className={
                            scene
                              ? styles.previewImage
                              : `${styles.previewImage} ${styles.previewModel}`
                          }
                        />
                      ) : (
                        <TbTree size={40} />
                      ),
                      line:
                        m.problem ??
                        t('{name}: {copies} placed, {triangles} triangles each', {
                          name: m.name,
                          copies: m.copies,
                          triangles: m.triangles.toLocaleString(),
                        }),
                    })}
                    onClick={() => toggle(i)}
                  >
                    {art ? (
                      <img
                        src={art}
                        alt=""
                        draggable={false}
                        className={scene ? styles.modelPicture : undefined}
                      />
                    ) : (
                      <TbTree size={30} />
                    )}
                    <span className={styles.swatchName}>{m.name}</span>
                  </button>
                  <Hint
                    label={
                      m.copies > 0
                        ? t(
                            'Remove {name} and its {count, plural, one {# copy} other {# copies}}',
                            { name: m.name, count: m.copies },
                          )
                        : t('Remove {name}', { name: m.name })
                    }
                  >
                    <button
                      type="button"
                      className={styles.modelRemove}
                      aria-label={t('Remove {name}', { name: m.name })}
                      disabled={busy}
                      onClick={() => void perform({ type: 'removeScatterModel', index: i })}
                    >
                      <TbX size={14} />
                    </button>
                  </Hint>
                </div>
              );
            })}
            <Hint label={t('Add a model from the scene or the asset packs')}>
              <button
                type="button"
                className={styles.model}
                disabled={busy}
                aria-label={t('Add a model')}
                aria-expanded={adding}
                onClick={() => setAdding(!adding)}
              >
                <TbPlus size={26} />
                <span className={styles.swatchName}>{t('Add')}</span>
              </button>
            </Hint>
          </div>
        </>
      )}
      <CardBody more={more}>
        {!grass && (
          <>
            {(adding || state.scatter.length === 0) && (
              <div
                ref={picker}
                className={styles.inset}
              >
                <AddModel
                  state={state}
                  perform={perform}
                  busy={busy}
                  onClose={state.scatter.length > 0 ? () => setAdding(false) : undefined}
                />
              </div>
            )}
            <div className={styles.actions}>
              <Hint label={t('Remove copies instead of placing them (as Shift does)')}>
                <button
                  type="button"
                  className={styles.action}
                  aria-pressed={state.brush.erase}
                  onClick={() =>
                    void perform({ type: 'setBrush', brush: { erase: !state.brush.erase } })
                  }
                >
                  <TbEraser /> {t('Erase')}
                </button>
              </Hint>
            </div>
          </>
        )}
        <BrushSliders
          state={state}
          perform={perform}
        />
      </CardBody>
    </>
  );
};

const WATER_LINES: Record<WaterStyle, string> = {
  lake: t('Clear blue water, for lakes and ponds'),
  tropical: t('Bright turquoise, clear in the shallows'),
  swamp: t('Murky green, for bogs and marshes'),
};

export const WaterCard: React.FC<CardProps> = ({ state, perform, more }) => {
  const hover = usePreview();
  return (
    <>
      <div
        className={styles.waterStyles}
        role="radiogroup"
        aria-label={t('Water style')}
      >
        {WATER_STYLES.map(style => (
          <button
            key={style}
            type="button"
            role="radio"
            aria-checked={state.brush.waterStyle === style}
            className={styles.preset}
            {...hover({
              id: `water-${style}`,
              art: (
                <img
                  src={WATER_ART[style]}
                  alt=""
                  className={styles.previewImage}
                />
              ),
              line: WATER_LINES[style],
            })}
            onClick={() => void perform({ type: 'setBrush', brush: { waterStyle: style } })}
          >
            <img
              src={WATER_ART[style]}
              alt=""
              draggable={false}
            />
            {STYLE_LABELS[style]}
          </button>
        ))}
      </div>
      <CardBody more={more}>
        {/* What a spot would do shows at the pointer, so the panel stays still. */}
        <p className={styles.status}>
          {t('Click a hollow to fill it, or open ground to flood up to the scene’s edge')}
        </p>
      </CardBody>
    </>
  );
};

const newSeed = () => 1 + Math.floor(Math.random() * 9999);

export const GenerateCard: React.FC<CardProps> = ({ state, perform, busy, openMore, more }) => {
  const hover = usePreview();
  const [picked, setPicked] = useState<Preset | 'hills' | null>(null);
  // Leaving Generate with a preview open puts the ground back.
  const performRef = useRef(perform);
  performRef.current = perform;
  useEffect(() => () => void performRef.current({ type: 'cancelGenerate' }), []);
  useEffect(() => {
    if (!state.generating) setPicked(null);
  }, [state.generating]);
  const top = Math.max(1, Math.floor(state.maxHeight));
  return (
    <>
      <div
        className={styles.presets}
        role="radiogroup"
        aria-label={t('New ground')}
      >
        {PRESETS.map(p => (
          <button
            key={p.preset}
            type="button"
            role="radio"
            aria-checked={picked === p.preset}
            className={styles.preset}
            disabled={busy}
            {...hover({
              id: `generate-${p.preset}`,
              art: (
                <img
                  src={p.art}
                  alt=""
                  className={styles.previewImage}
                />
              ),
              line: p.line,
            })}
            onClick={() => {
              setPicked(p.preset);
              void perform({
                type: 'previewGenerate',
                recipe: { kind: 'preset', preset: p.preset, seed: newSeed() },
              });
            }}
          >
            <img
              src={p.art}
              alt=""
              draggable={false}
            />
            <span>{p.label}</span>
          </button>
        ))}
      </div>
      <CardBody more={more}>
        <div className={styles.actions}>
          <Hint label={t('Previews new random hills; press again for others')}>
            <button
              type="button"
              className={styles.action}
              aria-pressed={picked === 'hills'}
              disabled={busy}
              onClick={() => {
                setPicked('hills');
                void perform({
                  type: 'previewGenerate',
                  recipe: {
                    kind: 'hills',
                    height: Math.min(4, top),
                    size: 24,
                    roughness: 0.45,
                    seed: newSeed(),
                    base: 0,
                  },
                });
              }}
            >
              <TbArrowsShuffle /> {t('Roll new hills')}
            </button>
          </Hint>
          <Hint
            label={t('Import or export a heightmap, shape hills by hand, raise the base level')}
          >
            <button
              type="button"
              className={styles.action}
              onClick={openMore}
            >
              <TbPhoto /> {t('Import map')}
            </button>
          </Hint>
        </div>
        {state.generating && picked !== null && (
          <div className={styles.applyBar}>
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void perform({ type: 'applyGenerate' })}
            >
              {t('Keep it')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void perform({ type: 'cancelGenerate' })}
            >
              {t('Cancel')}
            </Button>
          </div>
        )}
      </CardBody>
    </>
  );
};

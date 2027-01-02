import React from 'react';
import { Color3 } from '@dcl/ecs-math';

import { inSentence, t } from '../../../lib/i18n';
import { Button } from '../../Button';
import { CheckboxField, ColorPicker } from '../../ui';
import { Section } from './Section';
import type { LayerPatch, MaskTab } from '../../../lib/tools/terrain/session';
import { CONTOUR_STEPS, SLOPE_BANDS } from '../../../lib/tools/terrain/analysis';
import { MAX_COVER_DEPTH, MAX_RULE_HEIGHT } from '../../../lib/tools/terrain/codec';
import { COVER_PRESETS } from '../../../lib/tools/terrain/layers';
import { CommitRange, Segmented } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';
import { Hint, WithInfo } from '../shared/Hint';

type Busy = Props & { busy: boolean };

// Colours: the panel shows sRGB hex; the terrain keeps tints as sRGB bytes and material
// colours as linear values, as glTF does. Hex is read with `Color3.fromHexString`, as
// ColorField does, but written here: `Color3.toHexString` truncates instead of rounding, so a
// colour would darken by a step each time it went through the picker.
const toHex = (rgb: readonly number[]) =>
  '#' +
  rgb
    .map(c =>
      Math.round(Math.min(255, Math.max(0, c)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');
export const bytesOfHex = (hex: string): [number, number, number] => {
  const { r, g, b } = Color3.fromHexString(hex.startsWith('#') ? hex : `#${hex}`);
  return [r, g, b].map(c => Math.round(c * 255)) as [number, number, number];
};
const linear = (byte: number) => Math.round(Math.pow(byte / 255, 2.2) * 1000) / 1000;
const srgb = (value: number) =>
  Math.round(Math.pow(Math.min(1, Math.max(0, value)), 1 / 2.2) * 255);
export const hexOfLinear = (rgb: readonly number[]) => toHex(rgb.slice(0, 3).map(srgb));
export const linearOfHex = (hex: string) => bytesOfHex(hex).map(linear) as [number, number, number];
export const hexOfBytes = toHex;

/** The masks of one tab: a slope range, a layer filter (Scatter), and the locked area. */
export const MasksBlock: React.FC<Props & { tab: MaskTab }> = ({ state, perform, tab }) => {
  const mask = state.masks[tab];
  const set = (patch: Partial<typeof mask>) => void perform({ type: 'setMask', tab, mask: patch });
  return (
    <Section label={t('Limit the brush')}>
      <div className={styles.layerEditor}>
        <p className={styles.hint}>
          {tab === 'scatter'
            ? t(
                'Keep the brush off some ground: only on slopes in a range, only on some layers, and never on the locked area.',
              )
            : t(
                'Keep the brush off some ground: only on slopes in a range, and never on the locked area.',
              )}
        </p>
        <Hint
          label={t('The brush only works where the ground is this steep: 0° is flat, 90° a wall')}
        >
          <div className={styles.pair}>
            <CommitRange
              label={t('Slopes from (°)')}
              min={0}
              max={90}
              step={1}
              value={mask.slopeMin}
              onCommit={slopeMin => set({ slopeMin: Math.min(slopeMin, mask.slopeMax) })}
            />
            <CommitRange
              label={t('To (°)')}
              min={0}
              max={90}
              step={1}
              value={mask.slopeMax}
              onCommit={slopeMax => set({ slopeMax: Math.max(slopeMax, mask.slopeMin) })}
            />
          </div>
        </Hint>
        {tab === 'scatter' && (
          <div
            className={styles.chips}
            role="group"
            aria-label={t('Only on layers')}
          >
            <span className={styles.label}>{t('Only on layers')}</span>
            {state.layers.map((layer, index) => {
              const on = mask.layers?.includes(index) ?? false;
              return (
                <button
                  key={layer.id}
                  type="button"
                  aria-pressed={on}
                  className={styles.chip}
                  onClick={() => {
                    const current = mask.layers ?? [];
                    const next = on ? current.filter(i => i !== index) : [...current, index];
                    set({ layers: next.length ? next : null });
                  }}
                >
                  {layer.name}
                </button>
              );
            })}
          </div>
        )}
        <WithInfo
          text={t(
            'While on, the brush marks ground as locked (outlined in red) and Shift unlocks it. No brush changes locked ground.',
          )}
        >
          <CheckboxField
            label={t('Draw a locked area (L)')}
            checked={state.brush.lockPaint}
            onChange={e =>
              void perform({ type: 'setBrush', brush: { lockPaint: e.target.checked } })
            }
          />
        </WithInfo>
      </div>
    </Section>
  );
};

/** The view options: contour lines, slope colours and the readout. */
export const ViewMenu: React.FC<Props> = ({ state, perform }) => {
  const contours = state.analysis.contours;
  return (
    <div className={styles.section}>
      <CheckboxField
        label={t('Slope colours')}
        checked={state.analysis.slope}
        onChange={e => void perform({ type: 'setView', analysis: { slope: e.target.checked } })}
      />
      {state.analysis.slope && (
        <ul className={styles.legend}>
          {SLOPE_BANDS.map((band, i) => (
            <li key={band.name}>
              <span
                className={styles.legendSwatch}
                style={{ background: hexOfLinear(band.color) }}
              />
              {t(band.name)}{' '}
              {i === 0
                ? t('under {below}°', { below: band.below })
                : t('to {below}°', { below: band.below })}
            </li>
          ))}
        </ul>
      )}
      <CheckboxField
        label={t('Contour lines')}
        checked={contours !== null}
        onChange={e =>
          void perform({
            type: 'setView',
            analysis: { contours: e.target.checked ? 1 : null },
          })
        }
      />
      {contours !== null && (
        <Segmented
          label={t('Contour spacing')}
          value={String(contours)}
          options={CONTOUR_STEPS.map(step => ({ value: String(step), label: `${step} m` }))}
          onChange={value =>
            void perform({ type: 'setView', analysis: { contours: Number(value) } })
          }
        />
      )}
      <CheckboxField
        label={t('Readout under the pointer')}
        checked={state.showReadout}
        onChange={e => void perform({ type: 'setView', showReadout: e.target.checked })}
      />
    </div>
  );
};

/** One line on what is under the pointer, and how close the ground is to the height limit. */
export const Readout: React.FC<{ state: Props['state'] }> = ({ state }) => {
  if (!state.showReadout || !state.readout) return null;
  const { height, slope, layer } = state.readout;
  const below = Math.max(0, state.maxHeight - height);
  return (
    <p
      className={styles.readout}
      aria-live="off"
    >
      {t('{height} m · {slope}° · {layer} · {below} m below the {maxHeight} m limit', {
        height: height.toFixed(2),
        slope,
        layer,
        below: below.toFixed(1),
        maxHeight: state.maxHeight.toFixed(1),
      })}
    </p>
  );
};

/** A layer's slope rule, material and cover, each in a collapsed section. */
export const LayerSettings: React.FC<Busy & { index: number }> = ({
  state,
  perform,
  busy,
  index,
}) => {
  const layer = state.layers[index];
  if (!layer) return null;
  const rule = layer.rule;
  const setLayer = (patch: LayerPatch) => void perform({ type: 'setLayer', index, patch });
  const cover = layer.cover;
  const coverKind = !cover
    ? 'none'
    : (COVER_PRESETS.find(preset => preset.texture === layer.texture)?.id ?? 'custom');
  return (
    <>
      <Section label={t('Automatic')}>
        <div className={styles.layerEditor}>
          <WithInfo
            text={t(
              'Ground nobody painted takes this layer where it matches; later layers win. Hand paint always wins: the Auto swatch (0) hands ground back to the rules.',
            )}
          >
            <CheckboxField
              label={t('Cover ground by slope')}
              checked={!!rule}
              disabled={busy}
              onChange={e =>
                setLayer({
                  rule: e.target.checked
                    ? { slopeMin: 30, slopeMax: 90, heightMin: 0, heightMax: MAX_RULE_HEIGHT }
                    : null,
                })
              }
            />
          </WithInfo>
          {rule && (
            <>
              <div className={styles.pair}>
                <CommitRange
                  label={t('Slopes from (°)')}
                  min={0}
                  max={90}
                  step={1}
                  value={rule.slopeMin}
                  disabled={busy}
                  onCommit={slopeMin => setLayer({ rule: { ...rule, slopeMin } })}
                />
                <CommitRange
                  label={t('To (°)')}
                  min={0}
                  max={90}
                  step={1}
                  value={rule.slopeMax}
                  disabled={busy}
                  onCommit={slopeMax => setLayer({ rule: { ...rule, slopeMax } })}
                />
              </div>
              <div className={styles.pair}>
                <CommitRange
                  label={t('Heights from (m)')}
                  min={0}
                  max={Math.max(1, Math.ceil(state.maxHeight))}
                  step={0.5}
                  value={rule.heightMin}
                  disabled={busy}
                  onCommit={heightMin => setLayer({ rule: { ...rule, heightMin } })}
                />
                <CommitRange
                  label={t('To (m)')}
                  min={0}
                  max={MAX_RULE_HEIGHT}
                  step={0.5}
                  value={rule.heightMax}
                  disabled={busy}
                  onCommit={heightMax => setLayer({ rule: { ...rule, heightMax } })}
                />
              </div>
            </>
          )}
        </div>
      </Section>
      <Section label={t('Material##the look of the ground')}>
        <div className={styles.layerEditor}>
          <ColorPicker
            label={t('Colour')}
            value={hexOfLinear(layer.color ?? [1, 1, 1])}
            disabled={busy}
            onChange={e => setLayer({ color: linearOfHex(String(e.target.value)) })}
          />
          <CommitRange
            label={t('Shine')}
            min={0}
            max={1}
            step={0.05}
            value={1 - (layer.roughness ?? 1)}
            disabled={busy}
            onCommit={shine => setLayer({ roughness: Math.round((1 - shine) * 100) / 100 })}
          />
          <Hint label={t('Adds a layer with this texture, darker and glossier')}>
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || state.layers.length >= state.maxLayers}
              onClick={() => void perform({ type: 'addWetCopy', index })}
            >
              {t('Make wet copy')}
            </Button>
          </Hint>
        </div>
      </Section>
      <Section label={t('Cover')}>
        <div className={styles.layerEditor}>
          <WithInfo
            text={t(
              'A cover lies on the ground and raises it a little, like snow or sand. None takes it away; the layer keeps its paint.',
            )}
          >
            <Segmented
              label={t('Cover')}
              value={coverKind}
              disabled={busy}
              options={[
                { value: 'none', label: t('None'), hint: t('The layer only colours the ground') },
                ...COVER_PRESETS.map(preset => ({
                  value: preset.id,
                  label: t(preset.name),
                  hint: t('Turns this layer into {name} lying on the ground', {
                    name: inSentence(t(preset.name)),
                  }),
                })),
                ...(coverKind === 'custom'
                  ? [
                      {
                        value: 'custom',
                        label: t('Own texture'),
                        hint: t('A cover with its own texture'),
                      },
                    ]
                  : []),
              ]}
              onChange={kind => {
                if (kind !== 'custom') {
                  void perform({
                    type: 'setLayerCover',
                    index,
                    preset: kind === 'none' ? null : kind,
                  });
                }
              }}
            />
          </WithInfo>
          {cover && (
            <>
              <CommitRange
                label={t('Depth (m)')}
                min={0}
                max={MAX_COVER_DEPTH}
                step={0.01}
                value={cover.depth}
                disabled={busy}
                onCommit={depth => setLayer({ cover: { ...cover, depth } })}
              />
              <CommitRange
                label={t('Thins out above (°)')}
                min={0}
                max={90}
                step={1}
                value={cover.maxSlope}
                disabled={busy}
                onCommit={maxSlope => setLayer({ cover: { ...cover, maxSlope } })}
              />
            </>
          )}
        </div>
      </Section>
    </>
  );
};

/** A colour field for sRGB bytes, used by the tint brush. */
export const TintField: React.FC<Props> = ({ state, perform }) => {
  const swatches: [number, number, number][] = [
    [196, 150, 90],
    [120, 150, 70],
    [90, 70, 50],
    [230, 220, 200],
    [150, 160, 170],
  ];
  return (
    <>
      <ColorPicker
        label={t('Tint')}
        value={hexOfBytes(state.brush.tint)}
        onChange={e =>
          void perform({ type: 'setBrush', brush: { tint: bytesOfHex(String(e.target.value)) } })
        }
      />
      <div
        className={styles.chips}
        role="group"
        aria-label={t('Tint swatches')}
      >
        {swatches.map(rgb => (
          <button
            key={rgb.join()}
            type="button"
            className={styles.tintSwatch}
            style={{ background: hexOfBytes(rgb) }}
            aria-label={t('Tint {rgb}', { rgb: hexOfBytes(rgb) })}
            onClick={() => void perform({ type: 'setBrush', brush: { tint: rgb } })}
          />
        ))}
      </div>
    </>
  );
};

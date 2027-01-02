import React from 'react';
import { TbTrash } from 'react-icons/tb';

import { t } from '../../../lib/i18n';
import { MAX_DEPTH_RANGE, WATER_STYLES } from '../../../lib/tools/terrain/codec';
import type { WaterStyle } from '../../../lib/tools/terrain/codec';
import { DEFAULT_DEPTH_RANGE, WATER_DEPTH_COLOURS } from '../../../lib/tools/terrain/water';
import type { TerrainWaterView } from '../../../lib/tools/terrain/session';
import { CheckboxField, ColorPicker } from '../../ui';
import { Section } from './Section';
import { hexOfLinear, linearOfHex } from './advanced';
import { CommitRange, Segmented } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';
import { Hint } from '../shared/Hint';

type Rgba = [number, number, number, number];

/** Shallow and deep colours, and the depth at which the deep one is reached. */
const DepthColour: React.FC<Props & { busy: boolean; body: TerrainWaterView }> = ({
  perform,
  busy,
  body,
}) => {
  const on = !!body.shallow && !!body.deep;
  const shallow = body.shallow ?? WATER_DEPTH_COLOURS[body.style].shallow;
  const deep = body.deep ?? WATER_DEPTH_COLOURS[body.style].deep;
  const range = body.depthRange ?? DEFAULT_DEPTH_RANGE;
  const set = (patch: { shallow?: Rgba; deep?: Rgba; range?: number }) =>
    void perform({
      type: 'setWater',
      id: body.id,
      depth: {
        shallow: patch.shallow ?? shallow,
        deep: patch.deep ?? deep,
        range: patch.range ?? range,
      },
    });
  const colour = (rgba: Rgba, hex: string): Rgba => [...linearOfHex(hex), rgba[3]];
  return (
    <Section label={t('Depth colour')}>
      <div className={styles.layerEditor}>
        <CheckboxField
          label={t('Colour by depth')}
          checked={on}
          disabled={busy}
          onChange={e =>
            void perform({
              type: 'setWater',
              id: body.id,
              depth: e.target.checked ? { shallow, deep, range } : null,
            })
          }
        />
        {on && (
          <>
            <ColorPicker
              label={t('Shallow')}
              value={hexOfLinear(shallow)}
              disabled={busy}
              onChange={e => set({ shallow: colour(shallow, String(e.target.value)) })}
            />
            <CommitRange
              label={t('Shallow see-through')}
              min={0}
              max={1}
              step={0.05}
              value={1 - shallow[3]}
              disabled={busy}
              onCommit={clear => set({ shallow: [shallow[0], shallow[1], shallow[2], 1 - clear] })}
            />
            <ColorPicker
              label={t('Deep')}
              value={hexOfLinear(deep)}
              disabled={busy}
              onChange={e => set({ deep: colour(deep, String(e.target.value)) })}
            />
            <CommitRange
              label={t('Deep colour from (m)')}
              min={0.1}
              max={MAX_DEPTH_RANGE}
              step={0.1}
              value={range}
              disabled={busy}
              onCommit={next => set({ range: next })}
            />
            <p className={styles.hint}>
              {t(
                'The shore shows the shallow colour, fading to the deep one; the water near the shore costs about 2 triangles a square metre.',
              )}
            </p>
          </>
        )}
      </div>
    </Section>
  );
};

export const STYLE_LABELS: Record<WaterStyle, string> = {
  lake: t('Lake'),
  tropical: t('Tropical'),
  swamp: t('Swamp'),
};

/** The scene's water bodies, each with its level, look and depth colour. */
export const WaterMore: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <section className={styles.section}>
    <p className={styles.hint}>
      {t(
        "Water has no collider: avatars wade through it. The ground can't go below 0 m, so raise the base level (Generate) to dig deep ponds.",
      )}
    </p>
    {state.water.length === 0 && <p className={styles.hint}>{t('No water yet.')}</p>}
    {state.water.map(body => (
      <div
        key={body.id}
        className={styles.layerEditor}
      >
        <div className={styles.rowBetween}>
          <span className={styles.itemTitle}>{body.id}</span>
          <Hint label={t('Remove this water')}>
            <button
              type="button"
              className={styles.iconButton}
              disabled={busy}
              aria-label={t('Remove {id}', { id: body.id })}
              onClick={() => void perform({ type: 'removeWater', id: body.id })}
            >
              <TbTrash />
            </button>
          </Hint>
        </div>
        <CommitRange
          label={t('Level (m)')}
          min={0}
          max={Math.max(1, Math.floor(state.maxHeight))}
          step={0.05}
          value={body.level}
          disabled={busy}
          onCommit={level => void perform({ type: 'setWater', id: body.id, level })}
        />
        <Segmented
          label={t('Water style')}
          value={body.style}
          disabled={busy}
          options={WATER_STYLES.map(style => ({ value: style, label: STYLE_LABELS[style] }))}
          onChange={style => void perform({ type: 'setWater', id: body.id, style })}
        />
        <DepthColour
          state={state}
          perform={perform}
          busy={busy}
          body={body}
        />
        {body.empty && (
          <p className={styles.hint}>
            {body.covered
              ? t(
                  'Under other water: raise its level, or lower or remove the water over it, to see it.',
                )
              : t('Below the ground where it was placed: raise the level to see it.')}
          </p>
        )}
      </div>
    ))}
  </section>
);

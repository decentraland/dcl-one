import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  TbBrush,
  TbDroplet,
  TbEye,
  TbLeaf,
  TbMountain,
  TbSettings,
  TbTrees,
  TbWand,
  TbX,
} from 'react-icons/tb';

import { t } from '../../../lib/i18n';
import { Button } from '../../Button';
import { CheckboxField } from '../../ui';
import { deactivateTool } from '../../../lib/tools/active';
import type { Preset } from '../../../lib/tools/terrain/generate';
import type { TerrainMode } from '../../../lib/tools/terrain/session';
import { TriangleMeter } from './controls';
import type { Props } from './controls';
import { Readout, ViewMenu } from './advanced';
import { GenerateCard, PaintCard, PRESETS, ScatterCard, SculptCard, WaterCard } from './cards';
import type { CardProps } from './cards';
import { GenerateMore } from './GenerateTab';
import { PaintMore } from './PaintTab';
import { ScatterMore } from './ScatterTab';
import { SculptMore } from './SculptTab';
import { CursorLabel, Shortcuts, ShortcutsChip, useHeldQuestionMark } from '../shared/onCanvas';
import type { ShortcutRow } from '../shared/onCanvas';
import { BudgetGauge, SLOW_SAVE_MS, StripButton, Toast, useLasting } from '../shared/overlay';
import { PreviewSlot, usePreviewSlot } from '../shared/preview';
import { BiomeCard, BiomeMore } from './biome';
import { budgetLevel, cursorText, hiddenSettingsChanged } from './labels';
import { MoreSection, openSections } from '../shared/more';
import { Settings } from './settings';
import { WaterMore } from './WaterTab';

import styles from '../shared/Overlay.module.css';
import { Hint } from '../shared/Hint';

type ToolDef = {
  mode: TerrainMode;
  label: string;
  title: string;
  icon: React.ReactNode;
  Card: React.FC<CardProps>;
  More: React.FC<Props & { busy: boolean }>;
};

const TOOLS: ToolDef[] = [
  {
    mode: 'sculpt',
    label: t('Sculpt'),
    title: t('Sculpt: raise, dig, smooth and shape the ground'),
    icon: <TbMountain />,
    Card: SculptCard,
    More: SculptMore,
  },
  {
    mode: 'paint',
    label: t('Paint'),
    title: t('Paint: textures and tint'),
    icon: <TbBrush />,
    Card: PaintCard,
    More: PaintMore,
  },
  {
    mode: 'scatter',
    label: t('Scatter'),
    title: t('Scatter: trees, rocks, plants and grass'),
    icon: <TbTrees />,
    Card: ScatterCard,
    More: ScatterMore,
  },
  {
    mode: 'water',
    label: t('Water'),
    title: t('Water: ponds, lakes and open sea'),
    icon: <TbDroplet />,
    Card: WaterCard,
    More: WaterMore,
  },
  {
    mode: 'biome',
    label: t('Biome'),
    title: t('Biome: texture, grass and plants in one stroke'),
    icon: <TbLeaf />,
    Card: BiomeCard,
    More: BiomeMore,
  },
  {
    mode: 'generate',
    label: t('Generate'),
    title: t('Generate: new ground for the whole scene'),
    icon: <TbWand />,
    Card: GenerateCard,
    More: GenerateMore,
  },
];

/** The triangle budget as a small ring: quiet until it nears the limit. */
const Gauge: React.FC<{ state: Props['state']; open: boolean; onToggle(): void }> = ({
  state,
  open,
  onToggle,
}) => {
  const { level, total, share } = budgetLevel(state);
  return (
    <BudgetGauge
      hint={t('Scene budget: triangles, textures and height')}
      level={level}
      share={share}
      used={total}
      limit={state.triangleBudget}
      what={t('triangles')}
      open={open}
      onToggle={onToggle}
    />
  );
};

/** First run on a scene with no terrain: pick a starting landscape and start sculpting. */
const Gallery: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const [replaceGround, setReplaceGround] = useState(true);
  const [picked, setPicked] = useState<Preset | null>(null);
  const create = (preset: Preset) => {
    setPicked(preset);
    void perform({
      type: 'create',
      replaceGround: state.hasGround && replaceGround,
      preset,
    });
  };
  return (
    <div
      className={styles.gallery}
      role="dialog"
      aria-label={t('Start a terrain')}
    >
      <Hint label={t('Close (Esc)')}>
        <button
          type="button"
          className={`${styles.iconButton} ${styles.galleryClose}`}
          aria-label={t('Close the terrain tool')}
          onClick={deactivateTool}
        >
          <TbX />
        </button>
      </Hint>
      <h2 className={styles.galleryTitle}>{t('Pick a place to start')}</h2>
      <div className={styles.galleryGrid}>
        {PRESETS.map(p => (
          <button
            key={p.preset}
            type="button"
            className={styles.galleryCard}
            disabled={busy}
            aria-busy={busy && picked === p.preset}
            onClick={() => create(p.preset)}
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
      {state.hasGround && (
        <CheckboxField
          label={t('Replace the current ground tiles')}
          checked={replaceGround}
          onChange={e => setReplaceGround(e.target.checked)}
        />
      )}
      <p className={styles.galleryNote}>
        {busy
          ? t('Making your terrain…')
          : t(
              'Covers your {count, plural, one {# parcel} other {# parcels}}. You can reshape everything after.',
              { count: state.parcels },
            )}
      </p>
      {state.error && (
        <p
          className={styles.toast}
          data-kind="error"
          role="alert"
        >
          {state.error}
        </p>
      )}
    </div>
  );
};

const SHORTCUTS: ShortcutRow[] = [
  [t('B + move'), t('Brush size')],
  [t('Shift B + move'), t('Brush strength')],
  ['[  ]', t('Smaller, bigger')],
  ['Shift [  ]', t('Weaker, stronger')],
  ['1 – 9', t('Pick a brush, layer or model')],
  ['0', t('Auto layer')],
  ['Shift', t('Lower, erase, unlock')],
  ['Ctrl', t('Smooth')],
  [t('Alt click'), t('Pick the height')],
  ['X  Z', t('Keep to one axis')],
  ['L', t('Lock the ground')],
  ['Esc', t('Cancel a ramp or a new ground')],
];

type Popover = 'view' | 'settings' | 'budget' | null;

const TerrainPanel: React.FC<Props> = ({ state, perform }) => {
  const [popover, setPopover] = useState<Popover>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const hostRef = useCallback((root: HTMLDivElement | null) => {
    if (root) setHost(root.parentElement);
  }, []);
  const shortcuts = useHeldQuestionMark(host);
  const previews = usePreviewSlot();
  // A quick save blocks the pointer without greying the controls; only a slow one shows.
  const slowSave = useLasting(state.saving, SLOW_SAVE_MS);
  const busy = slowSave || state.status === 'loading';
  const toggle = (which: Popover) => setPopover(popover === which ? null : which);
  const [, setOpened] = useState(0);
  const moreRef = useRef<HTMLDivElement>(null);
  const setMoreOpen = (mode: TerrainMode, open: boolean) => {
    if (open) openSections.add(mode);
    else openSections.delete(mode);
    setOpened(n => n + 1);
  };
  useEffect(() => {
    previews.show(null);
  }, [state.mode]);
  useEffect(() => setPopover(null), [state.status]);

  if (state.status === 'loading') {
    return (
      <div className={styles.root}>
        <p
          className={styles.toast}
          role="status"
        >
          {t('Loading terrain…')}
        </p>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className={styles.root}>
        <div
          className={styles.toast}
          data-kind="error"
          role="alert"
        >
          <span>{t('The terrain could not be loaded: {error}', { error: state.error })}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void perform({ type: 'reload' })}
          >
            {t('Try again')}
          </Button>
        </div>
      </div>
    );
  }

  if (state.status === 'empty') {
    return (
      <div className={styles.root}>
        <Gallery
          state={state}
          perform={perform}
          busy={busy}
        />
      </div>
    );
  }

  const tool = TOOLS.find(t => t.mode === state.mode) ?? TOOLS[0];
  const changed = hiddenSettingsChanged(state, tool.mode);
  const moreOpen = openSections.has(tool.mode);

  return (
    <div
      className={styles.root}
      ref={hostRef}
    >
      <CursorLabel
        text={cursorText(state)}
        host={host}
      />
      {shortcuts && <Shortcuts rows={SHORTCUTS} />}
      <div className={styles.column}>
        <div
          className={styles.strip}
          role="toolbar"
          aria-label={t('Terrain tools')}
          aria-orientation="vertical"
        >
          {TOOLS.map(t => (
            <StripButton
              key={t.mode}
              hint={t.title}
              label={t.label}
              aria-pressed={state.mode === t.mode}
              disabled={!state.canSculpt}
              onClick={() => void perform({ type: 'setMode', mode: t.mode })}
            >
              {t.icon}
            </StripButton>
          ))}
          <span
            className={styles.stripRule}
            aria-hidden="true"
          />
          <StripButton
            hint={t('View: slope colours, contour lines, readout')}
            label={t('View')}
            aria-expanded={popover === 'view'}
            onClick={() => toggle('view')}
          >
            <TbEye />
          </StripButton>
          <StripButton
            hint={t('Terrain settings')}
            label={t('Terrain settings')}
            aria-expanded={popover === 'settings'}
            onClick={() => toggle('settings')}
          >
            <TbSettings />
          </StripButton>
          <StripButton
            hint={t('Close (Esc)')}
            label={t('Close the terrain tool')}
            onClick={deactivateTool}
          >
            <TbX />
          </StripButton>
        </div>
      </div>

      <div className={styles.side}>
        {state.canSculpt && (
          <section
            className={styles.card}
            aria-label={tool.label}
            aria-busy={state.saving}
          >
            <header className={styles.cardHeader}>
              <h2 className={styles.cardTitle}>{tool.label}</h2>
              <span
                className={styles.saving}
                role="status"
              >
                {slowSave && t('Saving…')}
              </span>
            </header>
            <previews.Provider value={previews.show}>
              <tool.Card
                state={state}
                perform={perform}
                busy={busy}
                openMore={() => {
                  setMoreOpen(tool.mode, true);
                  // Scrolls only the card's body, never the viewport behind it.
                  requestAnimationFrame(() => {
                    const section = moreRef.current;
                    const body = section?.parentElement;
                    if (section && body) body.scrollTo({ top: section.offsetTop });
                  });
                }}
                more={
                  <div ref={moreRef}>
                    <MoreSection
                      open={moreOpen}
                      changed={changed}
                      onToggle={() => setMoreOpen(tool.mode, !moreOpen)}
                    >
                      <tool.More
                        state={state}
                        perform={perform}
                        busy={busy}
                      />
                    </MoreSection>
                  </div>
                }
              />
            </previews.Provider>
          </section>
        )}
        <PreviewSlot preview={previews.preview} />
        <div
          className={styles.toasts}
          aria-live="polite"
        >
          {!state.canSculpt && (
            <p className={styles.toast}>
              {t(
                "This viewport can't edit the terrain. Switch to the Babylon viewport to edit it.",
              )}
            </p>
          )}
          {state.layoutChanged && (
            <div className={styles.toast}>
              <span>{t("The scene's parcels changed since the terrain was made.")}</span>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void perform({ type: 'sync' })}
              >
                {t('Fit to the parcels')}
              </Button>
            </div>
          )}
          {state.error && (
            <Toast
              key={state.error}
              text={state.error}
              error
            />
          )}
          {state.hint && (
            <Toast
              key={state.hint}
              text={state.hint}
            />
          )}
        </div>
      </div>

      {popover !== null && popover !== 'budget' && (
        <div
          className={styles.popover}
          role="dialog"
          aria-label={popover === 'view' ? t('View') : t('Terrain settings')}
        >
          <header className={styles.cardHeader}>
            <h3 className={styles.popoverTitle}>{popover === 'view' ? t('View') : t('Terrain')}</h3>
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('Close')}
              onClick={() => setPopover(null)}
            >
              <TbX />
            </button>
          </header>
          <div className={styles.popoverBody}>
            {popover === 'view' && (
              <ViewMenu
                state={state}
                perform={perform}
              />
            )}
            {popover === 'settings' && (
              <Settings
                state={state}
                perform={perform}
                busy={busy}
              />
            )}
          </div>
        </div>
      )}

      <div className={styles.bottom}>
        {popover === 'budget' && (
          <div className={`${styles.popover} ${styles.budget}`}>
            <TriangleMeter state={state} />
          </div>
        )}
        <div className={styles.bottomRow}>
          <Gauge
            state={state}
            open={popover === 'budget'}
            onToggle={() => toggle('budget')}
          />
          <Readout state={state} />
          <ShortcutsChip />
        </div>
      </div>
    </div>
  );
};

export default TerrainPanel;

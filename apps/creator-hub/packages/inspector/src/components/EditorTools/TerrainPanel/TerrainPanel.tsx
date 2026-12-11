import React, { useState } from 'react';
import { TbBrush, TbDroplet, TbMountain, TbSettings, TbTrees, TbWand } from 'react-icons/tb';

import { Button } from '../../Button';
import { CheckboxField } from '../../ui';
import type { Preset } from '../../../lib/tools/terrain/generate';
import type { MeshDetail } from '../../../lib/tools/terrain/codec';
import type { TerrainMode } from '../../../lib/tools/terrain/session';
import { CommitRange, FirstRunHint, Segmented, TriangleMeter } from './controls';
import type { Props } from './controls';
import { SculptTab } from './SculptTab';
import { PaintTab } from './PaintTab';
import { ScatterTab } from './ScatterTab';
import { WaterTab } from './WaterTab';
import { Readout, ViewMenu } from './advanced';
import { GenerateTab } from './GenerateTab';

import flatArt from './presets/flat.jpg';
import rollingArt from './presets/rolling.jpg';
import valleyArt from './presets/valley.jpg';
import islandArt from './presets/island.jpg';

import styles from './TerrainPanel.module.css';

const MODES: { mode: TerrainMode; label: string; icon: React.ReactNode }[] = [
  { mode: 'sculpt', label: 'Sculpt', icon: <TbMountain /> },
  { mode: 'paint', label: 'Paint', icon: <TbBrush /> },
  { mode: 'scatter', label: 'Scatter', icon: <TbTrees /> },
  { mode: 'water', label: 'Water', icon: <TbDroplet /> },
  { mode: 'generate', label: 'Generate', icon: <TbWand /> },
];

// Pictures of each preset as the tool makes it on a 3×3 scene, taken in the Bevy viewport from
// one camera in a low morning sun so the slopes shade, cropped inside the scene.
const PRESETS: { preset: Preset; label: string; hint: string; art: string }[] = [
  { preset: 'flat', label: 'Flat', hint: 'Level ground at 0 m', art: flatArt },
  { preset: 'rolling', label: 'Rolling hills', hint: 'Gentle grassy hills', art: rollingArt },
  { preset: 'valley', label: 'Valley with pond', hint: 'Hills around a pond', art: valleyArt },
  {
    preset: 'island',
    label: 'Island',
    hint: 'A hill with sandy shores, in a sea that fills the scene',
    art: islandArt,
  },
];

const DETAILS: { value: MeshDetail; label: string; hint: string }[] = [
  { value: 'exact', label: 'Exact', hint: 'Every grid point: most triangles' },
  {
    value: 'balanced',
    label: 'Balanced',
    hint: 'Within 2 cm of the heights; soft paint borders in 0.5 m steps',
  },
  {
    value: 'light',
    label: 'Light',
    hint: 'Within 6 cm; soft paint borders in 1 m steps: fewest triangles',
  },
];

/** Edge lock, mesh detail, grid size and removal: what a creator sets once. */
const Settings: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => (
  <section className={`${styles.section} ${styles.settings}`}>
    <CheckboxField
      label="Keep the scene's outer edge at ground level"
      checked={state.edges.lock}
      disabled={busy}
      onChange={e =>
        void perform({ type: 'setEdges', edges: { ...state.edges, lock: e.target.checked } })
      }
    />
    {state.edges.lock && (
      <CommitRange
        label="Edge slope width (m)"
        min={0}
        max={8}
        step={0.5}
        value={state.edges.falloff}
        disabled={busy}
        onCommit={falloff => void perform({ type: 'setEdges', edges: { ...state.edges, falloff } })}
      />
    )}
    <span className={styles.label}>Mesh detail</span>
    <Segmented
      label="Mesh detail"
      value={state.meshDetail}
      options={DETAILS}
      disabled={busy}
      onChange={detail => void perform({ type: 'setMeshDetail', detail })}
    />
    <span className={styles.label}>Grid</span>
    <Segmented
      label="Grid size"
      value={String(state.cellSize) as '0.5' | '0.25'}
      options={[
        { value: '0.5', label: '0.5 m', hint: 'Coarser: smaller files' },
        { value: '0.25', label: '0.25 m', hint: 'Finer detail for sculpting and paint' },
      ]}
      disabled={busy}
      onChange={size => void perform({ type: 'setCellSize', cellSize: Number(size) as 0.5 | 0.25 })}
    />
    <CheckboxField
      label="Texture cliffs from the side"
      checked={state.cliffProjection}
      disabled={busy}
      onChange={e =>
        void perform({ type: 'setLook', patch: { cliffProjection: e.target.checked } })
      }
    />
    <p className={styles.hint}>
      Steep faces take their texture from the side instead of stretching it from above.
    </p>
    <CheckboxField
      label="Break up texture repeats"
      checked={state.breakUpRepeats}
      disabled={busy}
      onChange={e => void perform({ type: 'setLook', patch: { breakUpRepeats: e.target.checked } })}
    />
    <p className={styles.hint}>
      Turns and shifts the texture in large patches so the same tile doesn't line up across a slope.
    </p>
    <p className={styles.hint}>
      Highest point allowed: {state.maxHeight.toFixed(1)} m. Changing the grid resamples the ground
      (one undo step).
    </p>
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      onClick={() => void perform({ type: 'remove' })}
    >
      Remove terrain
    </Button>
  </section>
);

const TerrainPanel: React.FC<Props> = ({ state, perform }) => {
  const [replaceGround, setReplaceGround] = useState(true);
  const [preset, setPreset] = useState<Preset>('rolling');
  const [showSettings, setShowSettings] = useState(false);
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
          Ground you sculpt, paint and plant across your {state.parcels} parcel
          {state.parcels === 1 ? '' : 's'}. It is saved as ordinary models, so it shows in every
          Decentraland client.
        </p>
        <div
          className={styles.presets}
          role="radiogroup"
          aria-label="Start from"
        >
          {PRESETS.map(p => (
            <button
              key={p.preset}
              type="button"
              role="radio"
              aria-checked={preset === p.preset}
              className={styles.preset}
              onClick={() => setPreset(p.preset)}
            >
              <img
                className={styles.presetArt}
                src={p.art}
                alt=""
                draggable={false}
              />
              <span className={styles.itemTitle}>{p.label}</span>
              <span className={styles.hint}>{p.hint}</span>
            </button>
          ))}
        </div>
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
            void perform({
              type: 'create',
              replaceGround: state.hasGround && replaceGround,
              preset,
            })
          }
        >
          Create terrain
        </Button>
        {state.error && <p className={styles.error}>{state.error}</p>}
      </div>
    );
  }

  const tab = {
    sculpt: SculptTab,
    paint: PaintTab,
    scatter: ScatterTab,
    water: WaterTab,
    generate: GenerateTab,
  }[state.mode];

  return (
    <div className={styles.root}>
      <header className={styles.header}>
        <h2 className={styles.title}>Terrain</h2>
        {state.saving && <span className={styles.hint}>Saving…</span>}
        {state.canSculpt && (
          <ViewMenu
            state={state}
            perform={perform}
          />
        )}
        <button
          type="button"
          className={styles.iconButton}
          aria-label="Terrain settings"
          aria-expanded={showSettings}
          title="Terrain settings"
          onClick={() => setShowSettings(!showSettings)}
        >
          <TbSettings size={16} />
        </button>
      </header>
      <TriangleMeter state={state} />
      {showSettings && (
        <Settings
          state={state}
          perform={perform}
          busy={busy}
        />
      )}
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
          <div
            className={styles.tabs}
            role="tablist"
            aria-label="Terrain tools"
          >
            {MODES.map(m => (
              <button
                key={m.mode}
                type="button"
                role="tab"
                aria-selected={state.mode === m.mode}
                className={styles.tab}
                onClick={() => void perform({ type: 'setMode', mode: m.mode })}
              >
                {m.icon}
                <span>{m.label}</span>
              </button>
            ))}
          </div>
          <Readout state={state} />
          <FirstRunHint />
          {state.error && (
            <p
              className={styles.error}
              role="alert"
            >
              {state.error}
            </p>
          )}
          {state.hint && (
            <p
              className={styles.notice}
              role="status"
            >
              {state.hint}
            </p>
          )}
          <div role="tabpanel">{React.createElement(tab, { state, perform, busy })}</div>
          <p className={styles.hint}>
            Left drag works the ground; right or middle drag moves the camera. Esc cancels a ramp or
            preview, or leaves the tool.
          </p>
        </>
      )}
      {!state.canSculpt && state.error && <p className={styles.error}>{state.error}</p>}
    </div>
  );
};

export default TerrainPanel;

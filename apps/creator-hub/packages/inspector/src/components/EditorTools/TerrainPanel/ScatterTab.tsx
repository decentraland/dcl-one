import React, { useEffect, useRef, useState } from 'react';
import { TbTrash } from 'react-icons/tb';

import { Button } from '../../Button';
import { CheckboxField, Dropdown } from '../../ui';
import { BrushBlock, CommitRange } from './controls';
import type { Props } from './controls';

import styles from './TerrainPanel.module.css';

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

export const ScatterTab: React.FC<Props & { busy: boolean }> = ({ state, perform, busy }) => {
  const index = state.brush.model;
  const model = state.scatter[index];
  return (
    <section className={styles.section}>
      {state.scatter.length > 0 && (
        <div
          className={styles.modelList}
          role="radiogroup"
          aria-label="Model to scatter"
        >
          {state.scatter.map((m, i) => (
            <button
              key={m.id}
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
          <BrushBlock
            state={state}
            perform={perform}
            falloff={false}
          />
          <p className={styles.hint}>Drag to place copies · Shift erases this model.</p>
          <div className={styles.layerEditor}>
            <CommitRange
              label="Copies per 10 m²"
              min={0.2}
              max={20}
              step={0.2}
              value={model.density}
              disabled={busy}
              onCommit={density =>
                void perform({ type: 'setScatterModel', index, patch: { density } })
              }
            />
            <div className={styles.pair}>
              <CommitRange
                label="Smallest"
                min={0.1}
                max={4}
                step={0.05}
                value={model.scaleMin}
                disabled={busy}
                onCommit={scaleMin =>
                  void perform({ type: 'setScatterModel', index, patch: { scaleMin } })
                }
              />
              <CommitRange
                label="Largest"
                min={0.1}
                max={4}
                step={0.05}
                value={model.scaleMax}
                disabled={busy}
                onCommit={scaleMax =>
                  void perform({ type: 'setScatterModel', index, patch: { scaleMax } })
                }
              />
            </div>
            <CheckboxField
              label="Turn each copy at random"
              checked={model.turn}
              disabled={busy}
              onChange={e =>
                void perform({ type: 'setScatterModel', index, patch: { turn: e.target.checked } })
              }
            />
            <CheckboxField
              label="Lean with the slope"
              checked={model.lean}
              disabled={busy}
              onChange={e =>
                void perform({ type: 'setScatterModel', index, patch: { lean: e.target.checked } })
              }
            />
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
        </>
      )}
    </section>
  );
};

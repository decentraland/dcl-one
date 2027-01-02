import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  TbArrowsMove,
  TbBox,
  TbBrush,
  TbFlipVertical,
  TbLayersSubtract,
  TbX,
} from 'react-icons/tb';

import { inSentence, t } from '../../../lib/i18n';
import { deactivateTool } from '../../../lib/tools/active';
import type { BlocksMode, BlocksTask } from '../../../lib/tools/blocks/modes';
import { TASKS, taskOf } from '../../../lib/tools/blocks/modes';
import { CheckboxField } from '../../ui';
import { CardBody } from '../TerrainPanel/cards';
import { MoreSection, openSections } from '../shared/more';
import { CursorLabel, Shortcuts, ShortcutsChip, useHeldQuestionMark } from '../shared/onCanvas';
import type { ShortcutRow } from '../shared/onCanvas';
import { BudgetGauge, SLOW_SAVE_MS, StripButton, Toast, useLasting } from '../shared/overlay';
import { PreviewSlot, usePreviewSlot } from '../shared/preview';
import type { Props } from './cards';
import {
  AsideCard,
  BlockActions,
  CombineRoles,
  CombineTiles,
  ModeOptions,
  ModeTiles,
  Snapping,
} from './cards';
import { budgetOf, cursorText, nextStep } from './labels';
import { Look, PaintTarget, Shading, Textures } from './PaintCard';

import overlay from '../shared/Overlay.module.css';
import styles from './BlocksPanel.module.css';

const TOOLS: Array<{ task: BlocksTask; label: string; title: string; icon: React.ReactNode }> = [
  {
    task: 'draw',
    label: t('Draw'),
    title: t('Draw: blocks, stairs, railings and trims'),
    icon: <TbBox />,
  },
  {
    task: 'shape',
    label: t('Shape##change the shape of a block'),
    title: t('Shape: push, pull, slant, cut and bevel a block'),
    icon: <TbArrowsMove />,
  },
  {
    task: 'copy',
    label: t('Copy'),
    title: t('Copy: repeat and mirror a block'),
    icon: <TbFlipVertical />,
  },
  {
    task: 'paint',
    label: t('Paint'),
    title: t('Paint: colours and textures'),
    icon: <TbBrush />,
  },
  {
    task: 'combine',
    label: t('Combine'),
    title: t('Combine: cut doors and windows, join blocks'),
    icon: <TbLayersSubtract />,
  },
];

/** What the tiles of a task with several modes choose. */
const MODE_LABELS: Partial<Record<BlocksTask, string>> = {
  draw: t('Shape to draw'),
  shape: t('Way to edit'),
  copy: t('Way to copy'),
};

const SHORTCUTS: ShortcutRow[] = [
  ['1 – 9', t('Pick a tile or a texture')],
  ['[  ]', t('Smaller, bigger grid')],
  ['G', t('Snap to the grid, or not')],
  [t('Shift click'), t('Pick several')],
  // untranslated: the name of a key
  ['Delete', t('Delete the block')],
  ['Esc', t('Cancel a shape or a drag')],
];

/** What the scene uses, of what it may hold, and what each count means. */
const BudgetList: React.FC<{ counts: ReturnType<typeof budgetOf>['counts'] }> = ({ counts }) => (
  <div
    className={`${overlay.popover} ${overlay.budget} ${styles.budget}`}
    role="dialog"
    aria-label={t('Scene budget')}
  >
    <h3 className={overlay.popoverTitle}>{t('Scene budget')}</h3>
    <p className={overlay.status}>
      {t('What your blocks and scene use, of what a scene of this size may hold.')}
    </p>
    <dl className={styles.counts}>
      {counts.map(({ key, label, what, used, limit, level }) => (
        <div
          key={key}
          data-level={level}
        >
          <dt>
            {label}
            <small>{what}</small>
          </dt>
          <dd>
            {used.toLocaleString()} / {limit.toLocaleString()}
          </dd>
        </div>
      ))}
    </dl>
  </div>
);

export const BlocksPanel: React.FC<Props> = ({ state, perform }) => {
  const { selected, mode, aside } = state;
  const task = taskOf(mode);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const hostRef = useCallback((root: HTMLElement | null) => {
    if (root) setHost(root.parentElement);
  }, []);
  const shortcuts = useHeldQuestionMark(host);
  const previews = usePreviewSlot();
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [, setOpened] = useState(0);
  const slow = useLasting(state.busy, SLOW_SAVE_MS);
  const budget = state.budget && budgetOf(state.usage, state.budget);
  /** The mode each task was last in, to come back to. */
  const last = useRef<Partial<Record<BlocksTask, BlocksMode>>>({});
  last.current[task] = mode;
  const props = { state, perform };
  const tool = TOOLS.find(t => t.task === task)!;
  useEffect(() => previews.show(null), [mode, aside]);

  const modeLabel = MODE_LABELS[task];

  const section = `blocks:${task}`;
  const moreOpen = openSections.has(section);
  const more = (changed: boolean, children: React.ReactNode) => (
    <MoreSection
      open={moreOpen}
      changed={changed}
      onToggle={() => {
        if (!openSections.delete(section)) openSections.add(section);
        setOpened(n => n + 1);
      }}
    >
      {children}
    </MoreSection>
  );

  return (
    <section
      className={overlay.root}
      aria-label={t('Blocks')}
      ref={hostRef}
    >
      <CursorLabel
        text={cursorText(state)}
        host={host}
      />
      {shortcuts && <Shortcuts rows={SHORTCUTS} />}
      <div className={overlay.column}>
        <div
          className={overlay.strip}
          role="toolbar"
          aria-label={t('Blocks tools')}
          aria-orientation="vertical"
        >
          {TOOLS.map(t => (
            <StripButton
              key={t.task}
              hint={t.title}
              label={t.label}
              aria-pressed={!aside && t.task === task}
              disabled={!state.supported}
              onClick={() =>
                void perform({ type: 'mode', mode: last.current[t.task] ?? TASKS[t.task][0] })
              }
            >
              {t.icon}
            </StripButton>
          ))}
          <span
            className={overlay.stripRule}
            aria-hidden="true"
          />
          <StripButton
            hint={t('Close (Esc)')}
            label={t('Close Blocks')}
            onClick={deactivateTool}
          >
            <TbX />
          </StripButton>
        </div>
      </div>

      <div className={overlay.side}>
        {state.supported && aside && <AsideCard {...props} />}
        {state.supported && !aside && (
          <div
            className={overlay.card}
            role="group"
            aria-label={tool.label}
            aria-busy={state.busy}
          >
            <header className={overlay.cardHeader}>
              <h2 className={overlay.cardTitle}>{tool.label}</h2>
              <span
                className={overlay.saving}
                role="status"
              >
                {slow && t('Working…')}
              </span>
            </header>
            <previews.Provider value={previews.show}>
              {modeLabel && (
                <ModeTiles
                  {...props}
                  label={modeLabel}
                  modes={TASKS[task]}
                />
              )}
              {task === 'combine' && <CombineTiles {...props} />}
              {task === 'combine' && selected && (
                <CombineRoles
                  {...props}
                  selected={selected}
                />
              )}
              <p
                className={overlay.status}
                aria-live="polite"
              >
                {nextStep(state)}
              </p>
              {task !== 'draw' && state.blocks === 0 && (
                <div className={overlay.actions}>
                  <button
                    type="button"
                    className={overlay.action}
                    onClick={() =>
                      void perform({ type: 'mode', mode: last.current.draw ?? TASKS.draw[0] })
                    }
                  >
                    <TbBox aria-hidden="true" /> {t('Draw a block')}
                  </button>
                </div>
              )}
              {task === 'paint' && selected && (
                <>
                  <PaintTarget {...props} />
                  <Textures
                    {...props}
                    selected={selected}
                  />
                </>
              )}
              <CardBody
                more={
                  selected &&
                  task !== 'combine' &&
                  (task === 'paint'
                    ? more(
                        selected.smooth !== null,
                        <Shading
                          {...props}
                          selected={selected}
                        />,
                      )
                    : more(
                        !selected.collides,
                        <CheckboxField
                          label={t('Players collide with it')}
                          checked={selected.collides}
                          onChange={e => void perform({ type: 'collision', on: e.target.checked })}
                        />,
                      ))
                }
              >
                <ModeOptions {...props} />
                {(task === 'draw' || task === 'shape') && <Snapping {...props} />}
                {task !== 'paint' && selected && (
                  <BlockActions
                    {...props}
                    selected={selected}
                  />
                )}
                {task === 'paint' && selected && (
                  <Look
                    {...props}
                    selected={selected}
                  />
                )}
              </CardBody>
            </previews.Provider>
          </div>
        )}
        <PreviewSlot preview={previews.preview} />
        <div
          className={overlay.toasts}
          aria-live="polite"
        >
          {!state.supported && (
            <p className={overlay.toast}>
              {t(
                'This viewport can’t draw live shapes. Switch to the Babylon viewport to edit blocks.',
              )}
            </p>
          )}
          {state.error && (
            <Toast
              key={state.error}
              text={state.error}
              error
            />
          )}
          {state.notice && (
            <Toast
              key={state.notice}
              text={state.notice}
            />
          )}
        </div>
      </div>

      <div className={overlay.bottom}>
        {budget && budgetOpen && <BudgetList counts={budget.counts} />}
        <div className={overlay.bottomRow}>
          {budget && (
            <BudgetGauge
              hint={t('Scene budget: {label} are nearest their limit', {
                label: inSentence(budget.worst.label),
              })}
              level={budget.worst.level}
              share={budget.worst.share}
              used={budget.worst.used}
              limit={budget.worst.limit}
              what={inSentence(budget.worst.label)}
              open={budgetOpen}
              onToggle={() => setBudgetOpen(!budgetOpen)}
            />
          )}
          <ShortcutsChip />
        </div>
      </div>
    </section>
  );
};

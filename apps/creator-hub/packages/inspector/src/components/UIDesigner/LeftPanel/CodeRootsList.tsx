import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDrag } from 'react-dnd';
import { EditorNodeTypeGuiroot, GeneralWarning } from '@dcl/one-ui';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';
import { Alert } from '../../ui';

import { useAppDispatch, useAppSelector } from '../../../redux/hooks';
import { getMobileHudSelected, selectMobileHud, selectNode } from '../../../redux/ui-designer';
import { UI_DESIGNER_DND_TYPE, type UIDesignerDragItem } from '../shared/dnd';
import { MobileHudIcon } from '../shared/widget-icons';
import { EyeIcon, EyeOffIcon, TrashIcon } from '../icons';
import {
  type CodeRoot,
  type UiFile,
  removeRoot,
  renameRoot,
  selectRootFile,
  toggleTopLevel,
  useCodeState,
} from '../code/store';
import { loadMobileHudConfig, removeMobileHud } from '../MobileHud/mobile-hud-store';

import './CodeRootsList.css';

const MobileHudRow: React.FC = () => {
  const dispatch = useAppDispatch();
  const active = useAppSelector(getMobileHudSelected);

  const onSelect = useCallback(() => {
    dispatch(selectMobileHud());
    void loadMobileHudConfig();
  }, [dispatch]);

  return (
    <div
      className={cx('ui-designer-mobile-hud-row', { 'is-active': active })}
      role="button"
      tabIndex={0}
      aria-current={active}
      onClick={onSelect}
      onKeyDown={e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        onSelect();
      }}
      title={t('Customize the mobile touch-screen controls')}
    >
      <MobileHudIcon />
      <span className="ui-designer-mobile-hud-row-name">{t('MobileHUD')}</span>
    </div>
  );
};

const RootRow: React.FC<{
  root: CodeRoot;
  active: boolean;
  editing: boolean;
  draft: string;
  onSelect: () => void;
  onBeginEdit: () => void;
  onDraft: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  onRemove: (e: React.MouseEvent) => void;
}> = ({
  root,
  active,
  editing,
  draft,
  onSelect,
  onBeginEdit,
  onDraft,
  onCommit,
  onCancel,
  onRemove,
}) => {
  const [{ isDragging }, drag] = useDrag<UIDesignerDragItem, unknown, { isDragging: boolean }>(
    () => ({
      type: UI_DESIGNER_DND_TYPE,
      item: { source: 'component', name: root.name },
      collect: monitor => ({ isDragging: monitor.isDragging() }),
    }),
    [root.name],
  );

  return (
    <div
      ref={editing ? undefined : (drag as unknown as React.Ref<HTMLDivElement>)}
      className={cx('ui-designer-code-root-row', {
        'is-active': active,
        'is-hidden': !root.topLevel,
      })}
      style={{ opacity: isDragging ? 0.4 : 1 }}
      role="button"
      tabIndex={0}
      aria-current={active}
      onClick={onSelect}
      onKeyDown={e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        onSelect();
      }}
      title={t('Drag onto the canvas to nest {name} as a component', { name: root.name })}
    >
      <EditorNodeTypeGuiroot
        size={14}
        aria-hidden
      />
      {editing ? (
        <input
          className="ui-designer-code-root-name-input"
          value={draft}
          autoFocus
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          aria-label={t('Rename {name}', { name: root.name })}
          onClick={e => e.stopPropagation()}
          onChange={e => onDraft(e.target.value)}
          onKeyDown={e => {
            e.stopPropagation();
            if (e.key === 'Enter') onCommit();
            else if (e.key === 'Escape') onCancel();
          }}
          onBlur={onCommit}
        />
      ) : (
        <span
          className="ui-designer-code-root-name"
          onDoubleClick={e => {
            e.stopPropagation();
            onBeginEdit();
          }}
        >
          {root.name}
        </span>
      )}
      <div className="ui-designer-code-root-actions">
        <button
          type="button"
          className="ui-designer-code-root-toplevel ui-designer-toggle ui-designer-compact"
          title={
            root.topLevel
              ? t('Top-level: rendered on its own. Click to make it a nested-only component.')
              : t('Component: only rendered where it is nested. Click to make it top-level.')
          }
          aria-label={t('Toggle top-level for {name}', { name: root.name })}
          aria-pressed={root.topLevel}
          onClick={e => {
            e.stopPropagation();
            void toggleTopLevel(root.filename);
          }}
        >
          {root.topLevel ? <EyeIcon /> : <EyeOffIcon />}
        </button>
        <button
          type="button"
          className="ui-designer-code-root-remove ui-designer-icon-btn ui-designer-compact"
          title={t('Delete {name}', { name: root.name })}
          aria-label={t('Delete {name}', { name: root.name })}
          onClick={onRemove}
        >
          <TrashIcon />
        </button>
      </div>
    </div>
  );
};

/** A react-ecs file outside the managed roots: opened and edited in place, never wired, renamed or deleted from here. One the editor can't open is listed grayed out with the reason. */
const UiFileRow: React.FC<{ file: UiFile; active: boolean; onSelect: () => void }> = ({
  file,
  active,
  onSelect,
}) => (
  <div
    className={cx('ui-designer-code-root-row', 'ui-designer-ui-file-row', {
      'is-active': active,
      'is-unsupported': !file.editable,
    })}
    role="button"
    tabIndex={0}
    aria-current={active}
    aria-disabled={!file.editable}
    onClick={file.editable ? onSelect : undefined}
    onKeyDown={e => {
      if (!file.editable || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      onSelect();
    }}
    title={file.editable ? file.filename : `${file.filename}: ${file.reason}`}
  >
    <EditorNodeTypeGuiroot
      size={14}
      aria-hidden
    />
    <span className="ui-designer-code-root-name">{file.label}</span>
    {file.editable ? null : (
      <span className="ui-designer-ui-file-warning">
        <GeneralWarning
          size={14}
          aria-hidden
        />
        <span className="ui-designer-visually-hidden">{file.reason}</span>
      </span>
    )}
  </div>
);

/** Code-mode GUIs list: the managed roots under src/ui/, then every other react-ecs file under src/. Selecting an entry loads its file as the active source the canvas edits. */
export const CodeRootsList: React.FC<{ filter?: string }> = ({ filter = '' }) => {
  const { roots, uiFiles, uiFilesTruncated, filename, parsed, error } = useCodeState();
  const dispatch = useAppDispatch();
  const mobileHudSelected = useAppSelector(getMobileHudSelected);

  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const beginEdit = useCallback((root: CodeRoot) => {
    setEditing(root.filename);
    setDraft(root.name);
  }, []);

  const commitEdit = useCallback(
    (root: CodeRoot) => {
      const next = draft.trim();
      setEditing(null);
      if (next && next !== root.name) void renameRoot(root.filename, next);
    },
    [draft],
  );

  const prevFile = useRef<string | null>(null);
  useEffect(() => {
    if (filename && filename !== prevFile.current && parsed?.root) {
      prevFile.current = filename;
      dispatch(selectNode({ node: parsed.root.entity }));
    }
  }, [filename, parsed, dispatch]);

  const hadRoots = useRef(false);
  useEffect(() => {
    const hasRoots = roots.length > 0;
    if (hadRoots.current && !hasRoots) {
      if (mobileHudSelected) dispatch(selectNode({ node: null }));
      void removeMobileHud();
    }
    hadRoots.current = hasRoots;
  }, [roots.length, mobileHudSelected, dispatch]);

  const handleSelect = useCallback(
    (root: { filename: string }) => {
      if (root.filename !== filename) void selectRootFile(root.filename);
      else dispatch(selectNode({ node: parsed?.root ? parsed.root.entity : null }));
    },
    [filename, parsed, dispatch],
  );

  const handleRemove = useCallback((e: React.MouseEvent, root: CodeRoot) => {
    e.stopPropagation();
    void removeRoot(root.filename);
  }, []);

  const term = filter.trim().toLowerCase();
  const shown = term ? roots.filter(root => root.name.toLowerCase().includes(term)) : roots;
  const shownFiles = term ? uiFiles.filter(f => f.label.toLowerCase().includes(term)) : uiFiles;

  return (
    <div className="ui-designer-roots-list">
      {error ? (
        <div className="ui-designer-roots-error">
          <Alert severity="error">{error}</Alert>
        </div>
      ) : null}
      <div className="ui-designer-roots-tree">
        {roots.length > 0 ? <MobileHudRow /> : null}
        {shown.map(root => (
          <RootRow
            key={root.filename}
            root={root}
            active={!mobileHudSelected && root.filename === filename}
            editing={editing === root.filename}
            draft={draft}
            onSelect={() => handleSelect(root)}
            onBeginEdit={() => beginEdit(root)}
            onDraft={setDraft}
            onCommit={() => commitEdit(root)}
            onCancel={() => setEditing(null)}
            onRemove={e => handleRemove(e, root)}
          />
        ))}
        {shownFiles.map(file => (
          <UiFileRow
            key={file.filename}
            file={file}
            active={!mobileHudSelected && file.filename === filename}
            onSelect={() => handleSelect(file)}
          />
        ))}
        {uiFilesTruncated ? (
          <p className="ui-designer-ui-files-note">
            {t(
              'This scene has more .tsx files than the 2D editor checks, so some UI files may be missing from this list.',
            )}
          </p>
        ) : null}
      </div>
    </div>
  );
};

export default React.memo(CodeRootsList);

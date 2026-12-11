import React, { useCallback, useMemo, useState } from 'react';
import { IoClose } from 'react-icons/io5';

import { DIRECTORY, getParentPath } from '../../lib/data-layer/host/fs-utils';
import { getPublishRulesWith } from '../../lib/logic/project-files';
import { getSceneClient } from '../../lib/rpc/scene';
import { getAssetCatalog } from '../../redux/data-layer';
import {
  selectIsUnpublished,
  selectProjectFiles,
  selectThumbnails,
  updatePublishRules,
} from '../../redux/app';
import { useAppDispatch, useAppSelector } from '../../redux/hooks';
import { getUnpublishedAssetNotice, setUnpublishedAssetNotice } from '../../redux/ui';
import { Button } from '../Button';
import { Modal } from '../Modal';
import { generateAssetTree } from '../ProjectAssetExplorer/tree';
import { useAssetOperations } from '../ProjectAssetExplorer/useAssetOperations';
import { buildAssetTree } from '../ProjectAssetExplorer/utils';

import './UnpublishedAssetModal.css';

const NO_VIRTUAL_FOLDERS: string[] = [];

/** Where "Move to assets" puts `path`: the same folders, inside `assets/`. */
export function getAssetsDestination(path: string): string {
  return [DIRECTORY.ASSETS, getParentPath(path)].filter(Boolean).join('/');
}

/**
 * Shown when a file that `.dclignore` leaves out of the published scene is put in the scene (on
 * the canvas or in a component field). It works in the editor and would be missing once
 * published. It offers to move a file outside `assets/` there (which updates the scene's
 * references) when that publishes it, and otherwise to bring it back by editing `.dclignore`,
 * when a rule can.
 */
function UnpublishedAssetModal() {
  const dispatch = useAppDispatch();
  const path = useAppSelector(getUnpublishedAssetNotice);
  const projectFiles = useAppSelector(selectProjectFiles);
  const isUnpublished = useAppSelector(selectIsUnpublished);
  const thumbnails = useAppSelector(selectThumbnails);
  const [busy, setBusy] = useState(false);
  const tree = useMemo(
    () => generateAssetTree(buildAssetTree(projectFiles?.paths ?? []).children, new Set()).tree,
    [projectFiles],
  );
  const { transferMany } = useAssetOperations({
    tree,
    thumbnails,
    virtualFolders: NO_VIRTUAL_FOLDERS,
  });

  const close = useCallback(() => dispatch(setUnpublishedAssetNotice({ path: null })), [dispatch]);

  const insideAssets = !!path && path.startsWith(`${DIRECTORY.ASSETS}/`);
  const destination = path ? getAssetsDestination(path) : '';
  // Moving helps only when the file is published in its new place: a pattern such as `*.fbx`
  // leaves it out wherever it is.
  const canMove =
    !!path && !insideAssets && !isUnpublished(`${destination}/${path.split('/').pop()}`);
  // The `.dclignore` that brings the file back where it is, when a rule can and there is a host
  // to save it.
  const rulesToInclude = useMemo(() => {
    if (!path || canMove || !getSceneClient() || projectFiles === undefined) return null;
    return getPublishRulesWith(projectFiles.dclIgnore, path, true);
  }, [path, canMove, projectFiles]);

  const handleMove = useCallback(async () => {
    if (!path) return;
    setBusy(true);
    try {
      await transferMany([path], { targetFolder: destination, move: true });
    } finally {
      setBusy(false);
      close();
    }
  }, [path, destination, transferMany, close]);

  const handleInclude = useCallback(async () => {
    if (rulesToInclude === null) return;
    setBusy(true);
    try {
      const client = getSceneClient();
      if (!client) return;
      await client.savePublishRules(rulesToInclude);
      dispatch(updatePublishRules(rulesToInclude));
      dispatch(getAssetCatalog());
    } catch (error) {
      console.error('Could not include the file in the published scene', error);
    } finally {
      setBusy(false);
      close();
    }
  }, [rulesToInclude, dispatch, close]);

  if (!path) return null;

  return (
    <Modal
      isOpen
      onRequestClose={busy ? undefined : close}
      className="UnpublishedAssetModal"
    >
      <header className="UnpublishedAssetModalHeader">
        <h2>This asset won't be published</h2>
        <button
          className="CloseButton"
          aria-label="Close"
          onClick={close}
          disabled={busy}
        >
          <IoClose size={24} />
        </button>
      </header>
      <div className="UnpublishedAssetModalBody">
        <p>
          <code>{path}</code> won't be part of your scene when you publish it. It shows here in the
          editor, but players won't see it.
        </p>
        <p>
          Your scene's <code>.dclignore</code> file leaves it out.{' '}
          {canMove ? (
            <>
              Move it to <code>{destination}/</code> to publish it with the scene; everything in the
              scene that uses it will point to the new place.
            </>
          ) : rulesToInclude !== null ? (
            'Include it to publish it with the scene.'
          ) : (
            'To publish it, remove the line of that file that covers it.'
          )}
        </p>
      </div>
      <div className="UnpublishedAssetModalFooter">
        <Button
          variant="secondary"
          size="sm"
          onClick={close}
          disabled={busy}
        >
          {canMove || rulesToInclude !== null ? 'Keep it out' : 'Close'}
        </Button>
        {canMove && (
          <Button
            variant="primary"
            size="sm"
            onClick={handleMove}
            disabled={busy}
          >
            {busy ? 'Moving…' : 'Move to assets folder'}
          </Button>
        )}
        {rulesToInclude !== null && (
          <Button
            variant="primary"
            size="sm"
            onClick={handleInclude}
            disabled={busy}
          >
            {busy ? 'Including…' : 'Include when publishing'}
          </Button>
        )}
      </div>
    </Modal>
  );
}

export default React.memo(UnpublishedAssetModal);

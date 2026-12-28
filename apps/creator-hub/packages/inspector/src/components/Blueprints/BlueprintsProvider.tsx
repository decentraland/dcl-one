import React, { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { Entity } from '@dcl/ecs';

import { withSdk } from '../../hoc/withSdk';
import { useHasComponent } from '../../hooks/sdk/useHasComponent';
import { useSceneSdk } from '../../hooks/sdk/useSceneSdk';
import { useSnackbar } from '../../hooks/useSnackbar';
import type {
  BlueprintSession,
  BlueprintsState,
  DocumentEvent,
  Documents,
} from '../../lib/sdk/blueprints';
import {
  areBlueprintsEnabled,
  createBlueprintSession,
  createDocuments,
  EMPTY_STATE,
} from '../../lib/sdk/blueprints';
import { canOpenDocuments } from '../../lib/data-layer/host';
import { ROOT } from '../../lib/sdk/tree';
import { deactivateTool } from '../../lib/tools/active';
import { onHistoryApplied, registerPendingWork } from '../../lib/tools/history';
import { selectAssetCatalog } from '../../redux/app';
import {
  getDataLayerInterface,
  isConnectionError,
  refreshUndoRedoState,
  selectDataLayerError,
  setDocumentDataLayer,
} from '../../redux/data-layer';
import { useAppDispatch, useAppSelector } from '../../redux/hooks';
import { selectEngines } from '../../redux/sdk';
import { selectAssetsTab, stopScenePreview } from '../../redux/ui';
import { AssetsTab } from '../../redux/ui/types';
import { SdkContext, SdkScope } from '../SdkProvider';
import type { CardState } from './context';
import { BlueprintsContext } from './context';
import { CreateBlueprintModal } from './CreateBlueprintModal';
import { describeEvent } from './labels';
import { createMotion } from './motion';
import { useActions } from './useActions';
import { useTabs } from './useTabs';

const NO_CARD: CardState = { selected: null, fresh: null, renaming: null };

type SessionProps = {
  onSession: (session: BlueprintSession | null) => void;
  onState: (state: BlueprintsState) => void;
  onDocuments: (documents: Documents | null) => void;
  onDocumentEvent: (event: DocumentEvent) => void;
  onLoadError: (error: unknown) => void;
};

/** Opens the blueprints of the scene once it is loaded, and reads them again when files change. */
const SceneSession = withSdk<SessionProps>(props => {
  const { sdk, onSession, onState, onDocuments, onDocumentEvent, onLoadError } = props;
  const dispatch = useAppDispatch();
  // The scene arrives whole some time after the editor is ready, and always with this component.
  const isSceneLoaded = useHasComponent(ROOT, sdk.components.Scene);
  const assetCatalog = useAppSelector(selectAssetCatalog);
  const rendererEngine = useAppSelector(selectEngines).renderer;
  // Requests over a lost connection never end, so the next one gets a session of its own.
  const isConnected = !isConnectionError(useAppSelector(selectDataLayerError));
  const [session, setSession] = useState<BlueprintSession | null>(null);

  useEffect(() => {
    const dataLayer = getDataLayerInterface();
    if (!isSceneLoaded || !isConnected || !dataLayer) return;
    const opened = createBlueprintSession(sdk, dataLayer);
    const canOpen = canOpenDocuments(dataLayer) && rendererEngine && sdk.renderer.showStage;
    const documents = canOpen
      ? createDocuments({
          scene: sdk,
          session: opened,
          dataLayer,
          rendererEngine,
          motion: createMotion(sdk),
          onEvent: onDocumentEvent,
          onActivate: document => {
            deactivateTool();
            // The scene stands still while a blueprint is on screen, also once back in it.
            if (document) dispatch(stopScenePreview());
            setDocumentDataLayer(document?.dataLayer ?? null);
            dispatch(refreshUndoRedoState());
          },
        })
      : null;
    const cleanups = [
      opened.subscribe(() => onState(opened.getState())),
      onHistoryApplied(() => {
        // The open blueprints follow their own history, and then bring this one up to date.
        if (!documents?.getActive()) void opened.loadAfterHistory().catch(onLoadError);
      }),
      registerPendingWork(async () => {
        await documents?.settle();
        await opened.settle();
      }),
    ];
    setSession(opened);
    onSession(opened);
    onDocuments(documents);
    return () => {
      cleanups.forEach(cleanup => cleanup());
      void (documents?.dispose() ?? Promise.resolve()).finally(opened.dispose);
      setSession(null);
      onDocuments(null);
      onSession(null);
      onState(EMPTY_STATE);
    };
  }, [
    sdk,
    rendererEngine,
    isSceneLoaded,
    isConnected,
    dispatch,
    onSession,
    onState,
    onDocuments,
    onDocumentEvent,
    onLoadError,
  ]);

  // The catalog is asked for again whenever a file of the scene changes.
  useEffect(() => {
    session?.load().catch(onLoadError);
  }, [session, assetCatalog, onLoadError]);

  return null;
});

function Provider({ children }: React.PropsWithChildren) {
  const { pushNotification } = useSnackbar();
  const scene = useSceneSdk();
  const { sdk: outer } = useContext(SdkContext);
  const [session, setSession] = useState<BlueprintSession | null>(null);
  const [state, setState] = useState(EMPTY_STATE);
  const [documents, setDocuments] = useState<Documents | null>(null);
  const [creating, setCreating] = useState<readonly Entity[] | null>(null);
  const [card, setCardState] = useState(NO_CARD);
  const dispatch = useAppDispatch();

  const setCard = useCallback(
    (change: Partial<CardState>) => setCardState(state => ({ ...state, ...change })),
    [],
  );

  const run = useCallback(
    async (edit: () => Promise<unknown>) => {
      try {
        await edit();
      } catch (error) {
        console.error('Failed to edit a blueprint:', error);
        const message = error instanceof Error ? error.message : 'The blueprint was not changed';
        void pushNotification('error', message);
      }
    },
    [pushNotification],
  );

  const showLoadError = useCallback(
    (error: unknown) => {
      console.error('Failed to load the blueprints:', error);
      void pushNotification(
        'error',
        'The blueprints of this scene could not be brought up to date',
      );
    },
    [pushNotification],
  );

  const showEvent = useCallback(
    (event: DocumentEvent) => {
      const { severity, message, description } = describeEvent(event);
      void pushNotification(severity, message, description);
    },
    [pushNotification],
  );

  const { tabs, dialog } = useTabs({ documents, isLoaded: state.isLoaded, run });
  const document = tabs?.document ?? null;
  const active = document?.session ?? session;
  const shown = document && scene ? document.sdk : outer;
  const { actions, dialog: deleteDialog } = useActions({
    sdk: shown,
    session: active,
    documents,
    state,
    setCard,
    run,
  });

  const showCreated = useCallback(
    (id: string, name: string) => {
      setCreating(null);
      setCard({ selected: id, fresh: id });
      dispatch(selectAssetsTab({ tab: AssetsTab.Blueprints }));
      void pushNotification(
        'success',
        `${name} is now a blueprint`,
        'Drag its card into the scene to place more',
      );
    },
    [dispatch, pushNotification, setCard],
  );

  const value = useMemo(
    () => ({
      session: active,
      state,
      tabs,
      actions,
      card,
      setCard,
      startCreating: setCreating,
      run,
    }),
    [active, state, tabs, actions, card, setCard, run],
  );

  return (
    <BlueprintsContext.Provider value={value}>
      <SceneSession
        onSession={setSession}
        onState={setState}
        onDocuments={setDocuments}
        onDocumentEvent={showEvent}
        onLoadError={showLoadError}
      />
      <SdkScope sdk={shown}>
        {children}
        {dialog}
        {deleteDialog}
        {creating && (
          <CreateBlueprintModal
            entities={creating}
            onCreate={showCreated}
            onClose={() => setCreating(null)}
          />
        )}
      </SdkScope>
    </BlueprintsContext.Provider>
  );
}

/**
 * Keeps the copies in the scene up to date with their blueprints, and gives the panels the edits
 * of both. Does nothing unless the creator turned blueprints on.
 */
export function BlueprintsProvider({ children }: React.PropsWithChildren) {
  return areBlueprintsEnabled() ? <Provider>{children}</Provider> : <>{children}</>;
}

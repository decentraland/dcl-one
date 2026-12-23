import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Entity } from '@dcl/ecs';

import { withSdk } from '../../hoc/withSdk';
import { useHasComponent } from '../../hooks/sdk/useHasComponent';
import { useSnackbar } from '../../hooks/useSnackbar';
import type { BlueprintSession, BlueprintsState } from '../../lib/sdk/blueprints';
import {
  areBlueprintsEnabled,
  createBlueprintSession,
  EMPTY_STATE,
} from '../../lib/sdk/blueprints';
import { ROOT } from '../../lib/sdk/tree';
import { onHistoryApplied, registerPendingWork } from '../../lib/tools/history';
import { selectAssetCatalog } from '../../redux/app';
import { getDataLayerInterface } from '../../redux/data-layer';
import { useAppSelector } from '../../redux/hooks';
import { BlueprintsContext } from './context';
import { CreateBlueprintModal } from './CreateBlueprintModal';
import { canKeepBlueprints } from './sdk';

const logLoadError = (error: unknown) => console.error('Failed to load the blueprints:', error);

type SessionProps = {
  onSession: (session: BlueprintSession | null) => void;
  onState: (state: BlueprintsState) => void;
  onSdkTooOld: (isTooOld: boolean) => void;
};

/** Opens the blueprints of the scene once it is loaded, and reads them again when files change. */
const SceneSession = withSdk<SessionProps>(({ sdk, onSession, onState, onSdkTooOld }) => {
  // The scene arrives whole some time after the editor is ready, and always with this component.
  const isSceneLoaded = useHasComponent(ROOT, sdk.components.Scene);
  const assetCatalog = useAppSelector(selectAssetCatalog);
  const [session, setSession] = useState<BlueprintSession | null>(null);

  useEffect(() => {
    const dataLayer = getDataLayerInterface();
    if (!isSceneLoaded || !dataLayer) return;
    let isActive = true;
    const cleanups: (() => void)[] = [];
    void canKeepBlueprints(dataLayer).then(canKeep => {
      if (!isActive) return;
      onSdkTooOld(!canKeep);
      if (!canKeep) return;
      const opened = createBlueprintSession(sdk, dataLayer);
      cleanups.push(
        opened.dispose,
        opened.subscribe(() => onState(opened.getState())),
        onHistoryApplied(() => void opened.loadAfterHistory().catch(logLoadError)),
        registerPendingWork(opened.settle),
      );
      setSession(opened);
      onSession(opened);
    });
    return () => {
      isActive = false;
      cleanups.forEach(cleanup => cleanup());
      setSession(null);
      onSession(null);
      onState(EMPTY_STATE);
    };
  }, [sdk, isSceneLoaded, onSession, onState, onSdkTooOld]);

  // The catalog is asked for again whenever a file of the scene changes.
  useEffect(() => {
    session?.load().catch(logLoadError);
  }, [session, assetCatalog]);

  return null;
});

function Provider({ children }: React.PropsWithChildren) {
  const { pushNotification } = useSnackbar();
  const [session, setSession] = useState<BlueprintSession | null>(null);
  const [state, setState] = useState(EMPTY_STATE);
  const [isSdkTooOld, setIsSdkTooOld] = useState(false);
  const [creating, setCreating] = useState<readonly Entity[] | null>(null);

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

  const value = useMemo(
    () => ({ session, state, isSdkTooOld, startCreating: setCreating, run }),
    [session, state, isSdkTooOld, run],
  );

  return (
    <BlueprintsContext.Provider value={value}>
      {children}
      <SceneSession
        onSession={setSession}
        onState={setState}
        onSdkTooOld={setIsSdkTooOld}
      />
      {creating && (
        <CreateBlueprintModal
          entities={creating}
          onClose={() => setCreating(null)}
        />
      )}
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

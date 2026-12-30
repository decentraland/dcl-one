import type { SceneBuildEvent } from '../../logic/scene-build-events';
import type { BevyRenderer } from './BevyRenderer';
import type { BuildReloadBridge } from './build-reload-bridge';
import { createBuildReloadBridge } from './build-reload-bridge';
import type { PendingEdits } from './pending-edits';
import type { SceneRunPosterOptions } from './scene-run-poster';
import { createSceneRunPoster } from './scene-run-poster';

export interface SceneReloadOptions
  extends Pick<SceneRunPosterOptions, 'takeStage' | 'postRunning' | 'setSceneFrozen'> {
  /** The engine iframe, which Run moves the keyboard focus into. */
  iframe: { focus(): void };
  /** The relayed bundler events. Returns the unsubscribe. */
  subscribe: (listener: (event: SceneBuildEvent) => void) => () => void;
  /** Was this trigger file written by the inspector itself? */
  isOwnWrite: (file: string) => boolean;
  /** The edits that the built scene doesn't have yet. */
  edits: PendingEdits;
  /** Is the scene at its start, rather than paused after it ran? */
  isStopped: () => boolean;
}

/** Joins the run state of the renderer to the reloads that a new bundle calls for. */
export function connectSceneReload(
  bevy: Pick<BevyRenderer, 'sceneRun' | 'hasPendingRun' | 'setSceneRunPoster' | 'setEngineFocuser'>,
  options: SceneReloadOptions,
): BuildReloadBridge {
  const { iframe, subscribe, isOwnWrite, edits, isStopped, ...poster } = options;
  const { sceneRun } = bevy;
  // Hot-reload on code changes (#1419) — decided from the bundler's own per-file
  // build events the host relays, so the editor's autosave rebuilds never reload
  // (#1391). See build-reload-bridge.ts.
  const buildReload = createBuildReloadBridge({
    subscribe,
    isOwnWrite,
    edits,
    isRunning: () => sceneRun.isRunning(),
    reload: reason => {
      console.info(`[bevy] hot-reloading the scene (${reason})`);
      // Preserve the RUN state across a hot-reload: reset() always lands frozen
      // (the Stop default), but a code edit while the user is running the scene
      // should keep running with the new code (like the preview window). Capture
      // whether it was playing, or about to once a reset is done, BEFORE the reload
      // flips it.
      const wasRunning = sceneRun.isRunning() || bevy.hasPendingRun();
      void sceneRun.reload({ paused: !wasRunning && !isStopped(), thenRun: wasRunning });
    },
  });
  bevy.setEngineFocuser(() => iframe.focus());
  bevy.setSceneRunPoster(
    createSceneRunPoster({
      ...poster,
      awaitBuild: buildReload.awaitBuild,
      takeDeferredReload: buildReload.takeDeferredReload,
      reloadAndRun: () => void sceneRun.reload({ thenRun: true }),
    }),
  );
  return buildReload;
}

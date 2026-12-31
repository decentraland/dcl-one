export interface SceneRunPosterOptions {
  /** True when an edit may be in no bundle yet: the scene reloads by itself on the one with it. */
  awaitBuild: () => boolean;
  /** True once when an edit that needs a reload landed while the scene was frozen. */
  takeDeferredReload: () => boolean;
  /** True once when parts of a level can be in the scene, which its code would see. */
  takeStage: () => boolean;
  /** Reloads the scene to its initial state, and runs it once it is loaded. */
  reloadAndRun: () => void;
  /** Tells the engine to run or freeze the scene. */
  postRunning: (running: boolean) => void;
  /** Pauses Animator clips and shows Placeholders while frozen (#1382). */
  setSceneFrozen: (frozen: boolean) => void;
}

/** What the Bevy renderer does when the editor runs or freezes the scene. */
export function createSceneRunPoster(options: SceneRunPosterOptions): (running: boolean) => void {
  return running => {
    // The loaded scene lacks the edit: it stays frozen, and runs once it is reloaded.
    if (running && options.awaitBuild()) return;
    // An edit landed in the bundle while the scene was frozen (see
    // build-reload-bridge): Play must run THAT bundle, not resume the instance
    // built before the edit. What was shown of a level leaves the scene the same way.
    const isEdited = running && options.takeDeferredReload();
    if (isEdited || (running && options.takeStage())) {
      const reason = isEdited ? 'edited while frozen' : 'a level was shown in it';
      console.info(`[bevy] reloading the scene before Play (${reason})`);
      options.reloadAndRun();
      return;
    }
    options.postRunning(running);
    // #1382: freezing stops the SDK7 tick but not the engine's GLTF animation
    // playback — so also pause/resume Animator clips with the run state, and
    // show editor Placeholders only while frozen.
    options.setSceneFrozen(!running);
  };
}

export interface SceneRunPosterOptions {
  iframe: { focus(): void };
  takeDeferredReload: () => boolean;
  reset: () => void;
  requestRunning: (running: boolean) => void;
  postRunning: (running: boolean) => void;
  setSceneFrozen: (frozen: boolean) => void;
}

export function createSceneRunPoster(options: SceneRunPosterOptions): (running: boolean) => void {
  return running => {
    if (running) options.iframe.focus();
    if (running && options.takeDeferredReload()) {
      console.info('[bevy] reloading the scene before Play (Script edited while paused)');
      options.reset();
      options.requestRunning(true);
      return;
    }
    options.postRunning(running);
    options.setSceneFrozen(!running);
  };
}

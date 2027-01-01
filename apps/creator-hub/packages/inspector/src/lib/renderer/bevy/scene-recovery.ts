/**
 * Gets the viewport back when the engine replaces the pinned scene instance on its own. The
 * pin then names an instance that is gone and the engine refuses every edit, while the scene
 * keeps drawing as if nothing had happened. `noteLost` asks the agent to pin the live
 * instance; `onRecovered` replays the editor's state on it.
 *
 * A Stop or a hot reload replaces the instance too, and the agent pins the new one itself:
 * a loss noticed meanwhile asks for nothing.
 */
export interface SceneRecoveryOptions {
  /** Ask the agent to pin the live instance; it answers through `noteRepinned`. */
  repin: () => void;
  /** The live instance is pinned: replay what the replaced one held. */
  onRecovered: () => void;
  /** The scene could not be pinned. Called once until it is again. */
  onFailed: () => void;
  /** Test seam: how long the agent has to answer. */
  answerTimeoutMs?: number;
}

export interface SceneRecovery {
  /** An engine command was refused because the pinned instance is gone. */
  noteLost(command: string): void;
  noteRepinned(ok: boolean): void;
  noteReloadStarted(id: number): void;
  /** The reload `id` ended; without one, every reload. */
  noteReloadEnded(id: number | undefined, reloaded: boolean): void;
  /** The engine rebooted: whatever was under way is gone with it. */
  reset(): void;
}

/** Longer than the agent keeps trying (`repinScene`) and then waits for the freeze. */
const ANSWER_TIMEOUT_MS = 40_000;

export function createSceneRecovery(options: SceneRecoveryOptions): SceneRecovery {
  const { repin, onRecovered, onFailed, answerTimeoutMs = ANSWER_TIMEOUT_MS } = options;
  let reloading: number | null = null;
  let warned = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stopWaiting = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const fail = () => {
    stopWaiting();
    console.warn('[bevy] could not pin the scene again; edits do not show in the viewport');
    if (warned) return;
    warned = true;
    onFailed();
  };

  return {
    noteLost: command => {
      if (timer !== null || reloading !== null) return;
      console.warn(
        `[bevy] the engine replaced the scene (noticed by ${command}); pinning it again`,
      );
      timer = setTimeout(fail, answerTimeoutMs);
      repin();
    },
    noteRepinned: ok => {
      // An answer after a reload took over, or after the wait ended, is about an older pin.
      if (timer === null) return;
      if (!ok) return fail();
      stopWaiting();
      warned = false;
      console.info('[bevy] pinned the scene again; replaying the edits');
      onRecovered();
    },
    noteReloadStarted: id => {
      stopWaiting();
      reloading = id;
    },
    noteReloadEnded: (id, reloaded) => {
      if (id !== undefined && reloading !== null && id < reloading) return;
      reloading = null;
      if (reloaded) warned = false;
    },
    reset: () => {
      stopWaiting();
      reloading = null;
      warned = false;
    },
  };
}

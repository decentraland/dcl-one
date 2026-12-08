/**
 * The inspected scene's own UI in the editor viewport: hidden while stopped, shown from
 * Play on, kept as it was on Pause. Enacted with `/show_ui all <true|false>`: the `all`
 * form sets the default for every non-system scene UI, so a root created later (late
 * render, or a `reload`) comes up in the wanted state. The per-scene form is lost when
 * sent before the scene's UI root exists. The system scene is always exempt.
 *
 * Pure and SDK-free so the inspector's unit tests can import it
 * (`src/lib/renderer/bevy/agent-scene-ui-visibility.spec.ts`).
 */

export type ConsoleCommandRunner = (command: string, args: string[]) => Promise<string>;

export interface SceneUiVisibility {
  set(visible: boolean): Promise<void>;
  reassert(): Promise<void>;
  isVisible(): boolean;
}

export interface SceneUiVisibilityOptions {
  getRunner: () => ConsoleCommandRunner | null;
  onError?: (error: unknown) => void;
}

export type SceneRunEvent = 'play' | 'pause' | 'stop';

export function sceneUiVisibleAfter(current: boolean, event: SceneRunEvent): boolean {
  if (event === 'play') return true;
  if (event === 'stop') return false;
  return current;
}

export function showUiArgs(visible: boolean): string[] {
  return ['all', visible ? 'true' : 'false'];
}

/**
 * Sends are serialized and each sends the visibility wanted when it runs, so a stale
 * hide queued behind a slow boot never lands after a newer show.
 */
export function createSceneUiVisibility(options: SceneUiVisibilityOptions): SceneUiVisibility {
  let visible = false;
  let queue: Promise<void> = Promise.resolve();

  const send = (): Promise<void> => {
    queue = queue.then(async () => {
      const run = options.getRunner();
      if (!run) return;
      try {
        await run('show_ui', showUiArgs(visible));
      } catch (error) {
        options.onError?.(error);
      }
    });
    return queue;
  };

  return {
    set: next => {
      visible = next;
      return send();
    },
    reassert: send,
    isVisible: () => visible,
  };
}

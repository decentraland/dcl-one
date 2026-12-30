import type { SceneLogEntry } from '@dcl/inspector-bevy-protocol';

import * as debugLogStore from '../../logic/debug-log-store';

/** What the host needs to show the same output: it owns whether the console is available,
 * and relays the lines to the console's separate window. */
export interface SceneConsoleOutput {
  logs: string[];
  /** The lines start a new run: they replace those of the last one. */
  newRun: boolean;
  /** The user pressed Play for this run: bring the console into view. */
  open: boolean;
}

export interface SceneConsole {
  /** Lines the agent read from the scene (`scene-logs`). */
  receive(instance: number, entries: SceneLogEntry[]): void;
  /** The scene is stopped (at its initial state), or no longer is. */
  setStopped(stopped: boolean): void;
}

export interface SceneConsoleOptions {
  send: (output: SceneConsoleOutput) => void;
  /** Counts the times the user pressed Play on a stopped scene. A hot reload also starts
   * a new run, but not on the user's request, so it must not change their tab. */
  getUserRuns: () => number;
}

const ESC = '\u001b';
const COLORS: Record<SceneLogEntry['level'], string | null> = {
  log: null,
  warn: `${ESC}[33m`,
  error: `${ESC}[31m`,
};

/** A console line of the scene, tagged as `sdk-commands` tags the server's with `[Server]`. */
export function formatSceneLog({ level, text }: SceneLogEntry): string {
  const line = `[Scene] ${text}`;
  const color = COLORS[level];
  return color ? `${color}${line}${ESC}[0m` : line;
}

/**
 * Shows in the editor's console what the inspected scene logs.
 *
 * The engine runs a scene's `main()` while it loads, before the user presses Play, and
 * again right after a Stop. Those lines are held until the instance that wrote them is
 * played, so a run starts with its own startup logs and a stopped scene keeps showing the
 * run that just ended.
 */
export function createSceneConsole({ send, getUserRuns }: SceneConsoleOptions): SceneConsole {
  let stopped = true;
  /** The scene instance whose lines are shown, and the newest one the agent reported. */
  let shown: number | null = null;
  let current: number | null = null;
  let held: string[] = [];
  let userRuns = getUserRuns();

  const startRun = (): void => {
    shown = current;
    const logs = held;
    held = [];
    const runs = getUserRuns();
    const open = runs !== userRuns;
    userRuns = runs;
    debugLogStore.clear('scene');
    debugLogStore.push(logs, 'scene');
    send({ logs, newRun: true, open });
  };

  return {
    receive: (instance, entries) => {
      if (instance !== current) {
        current = instance;
        held = [];
      }
      const lines = entries.map(formatSceneLog);
      if (instance === shown) {
        if (lines.length === 0) return;
        debugLogStore.push(lines, 'scene');
        send({ logs: lines, newRun: false, open: false });
        return;
      }
      held = held.concat(lines).slice(-debugLogStore.MAX_ENTRIES);
      // The engine restarted the scene while it was playing or paused.
      if (!stopped) startRun();
    },
    setStopped: next => {
      if (next === stopped) return;
      stopped = next;
      if (!stopped) startRun();
    },
  };
}

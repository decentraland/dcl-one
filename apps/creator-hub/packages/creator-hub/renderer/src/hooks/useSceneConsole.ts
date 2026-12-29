import { useCallback, useState } from 'react';

import { consoleWindow as consolePreload } from '#preload';

import type { SceneConsoleOutput } from '/@/modules/rpc/scene/server';

/**
 * The output of the scene played inside the editor. The inspector adds the lines to its own
 * console; this relays them to the detached console window and counts the user's runs, which
 * is what opens the console (useDebugLogForwarding).
 */
export function useSceneConsole() {
  const [editorRuns, setEditorRuns] = useState(0);

  const onSceneConsole = useCallback(({ logs, newRun, open }: SceneConsoleOutput) => {
    consolePreload.pushConsoleSceneLogs({ logs, newRun });
    if (open) setEditorRuns(runs => runs + 1);
  }, []);

  // A (re)loaded inspector has a stopped scene and an empty console.
  const resetSceneConsole = useCallback(() => {
    consolePreload.pushConsoleSceneLogs({ logs: [], newRun: true });
    setEditorRuns(0);
  }, []);

  return { editorRuns, onSceneConsole, resetSceneConsole };
}

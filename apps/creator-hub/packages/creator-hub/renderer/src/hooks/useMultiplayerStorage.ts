import { useEffect, useState } from 'react';

import { scene } from '#preload';

/**
 * True when scene.json enables `authoritativeMultiplayer`: such a scene keeps data in
 * Multiplayer Server storage, which a new-place deployment may erase.
 */
export function useMultiplayerStorage(projectPath: string | undefined): boolean {
  const [storage, setStorage] = useState(false);
  useEffect(() => {
    setStorage(false);
    if (!projectPath) return;
    let current = true;
    void (async () => {
      try {
        const json = (await scene.getScene(projectPath)) as
          | { authoritativeMultiplayer?: unknown }
          | undefined;
        if (current) setStorage(json?.authoritativeMultiplayer === true);
      } catch {
        // Without scene.json the warning leaves the line out.
      }
    })();
    return () => {
      current = false;
    };
  }, [projectPath]);
  return storage;
}

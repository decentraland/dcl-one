import { useEffect } from 'react';

import { ai } from '#preload';

export function useSceneMcpDiscovery(projectPath: string | undefined) {
  useEffect(() => {
    if (!projectPath) return;
    void ai.sceneOpened(projectPath).catch(() => {});
    return () => {
      void ai.sceneClosed(projectPath).catch(() => {});
    };
  }, [projectPath]);
}

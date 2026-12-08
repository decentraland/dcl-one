import { useEffect, type MutableRefObject } from 'react';

import { editor } from '#preload';

import type { RPCInfo } from '/@/modules/rpc';

export function useProjectAssetWatch(
  iframeRef: MutableRefObject<RPCInfo | undefined>,
  projectPath: string | undefined,
) {
  useEffect(() => {
    if (!projectPath) return;
    void editor.startProjectWatcher(projectPath).catch(() => {});
    const unsubscribe = editor.onProjectAssetsChanged(({ path, files }) => {
      if (path !== projectPath) return;
      void iframeRef.current?.scene.notifyAssetsChanged(files).catch(() => {});
    });
    return () => {
      unsubscribe();
      void editor.stopProjectWatcher(projectPath).catch(() => {});
    };
  }, [iframeRef, projectPath]);
}

import { useEffect, useRef, type MutableRefObject } from 'react';

import { editor } from '#preload';

import type { RPCInfo } from '/@/modules/rpc';

const LOG_BATCH_INTERVAL = 100;

export function useDebugLogForwarding(
  iframeRef: MutableRefObject<RPCInfo | undefined>,
  isPreviewRunning: boolean,
  showDebugPanel: boolean,
  projectPath: string | undefined,
  // The console has been popped out into a separate window (#1272). We keep forwarding logs
  // into the inspector store regardless (so docking back is instant), and only flip the
  // inspector's inline tab between the logs and a "opened in a separate window" placeholder.
  consoleDetached = false,
  // Bumped each time a (re)loaded inspector reports its scene RPC server ready. The ref
  // itself is stable across an iframe reload, so without this the forwarding would keep
  // feeding the disposed RPC and the fresh inspector never learns the console is enabled.
  inspectorReadyNonce = 0,
  // How many times the user played the scene inside the loaded editor. Its lines are already
  // in the inspector's store, so all it takes is a console: from the first Play on, also while
  // the scene is stopped, so what it logged stays readable.
  editorRuns = 0,
) {
  const consoleEnabled = showDebugPanel && (isPreviewRunning || editorRuns > 0);
  const logBatchRef = useRef<string[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval>>();

  useEffect(() => {
    if (!isPreviewRunning || !showDebugPanel || !projectPath || !iframeRef.current) return;

    const scene = iframeRef.current.scene;
    // Attaching replays the preview's output so far; drop what an earlier one left behind.
    void scene.clearDebugLogs().catch(() => {});

    const flushLogs = () => {
      if (logBatchRef.current.length > 0) {
        const batch = logBatchRef.current;
        logBatchRef.current = [];
        // RPC call may fail if the inspector iframe was destroyed
        void scene.pushDebugLogs(batch).catch(() => {});
      }
    };

    timerRef.current = setInterval(flushLogs, LOG_BATCH_INTERVAL);

    let aborted = false;
    let cleanupFn: (() => void) | undefined;

    editor
      .attachSceneDebugger(projectPath, (data: string | string[]) => {
        const lines = Array.isArray(data) ? data : data.split('\n');
        for (const line of lines) {
          if (line.trim() !== '') {
            logBatchRef.current.push(line);
          }
        }
      })
      .then(({ cleanup }) => {
        if (aborted) {
          cleanup();
        } else {
          cleanupFn = cleanup;
        }
      })
      // Preview may have exited before we could attach
      .catch(() => {});

    return () => {
      aborted = true;
      cleanupFn?.();
      if (timerRef.current) clearInterval(timerRef.current);
      flushLogs();
    };
  }, [isPreviewRunning, showDebugPanel, projectPath, iframeRef, inspectorReadyNonce]);

  useEffect(() => {
    if (!consoleEnabled || !projectPath || !iframeRef.current) return;
    const { scene } = iframeRef.current;
    // RPC call may fail if the inspector iframe is not ready or was destroyed
    void scene.setDebugConsoleEnabled(true).catch(() => {});
    return () => {
      void scene.setDebugConsoleEnabled(false).catch(() => {});
    };
  }, [consoleEnabled, projectPath, iframeRef, inspectorReadyNonce]);

  // Each new preview or Play brings the console into view, also when it was already enabled.
  // After the effect above: the tab can only show a console that is enabled.
  const lastStartRef = useRef({ isPreviewRunning: false, editorRuns: 0 });
  useEffect(() => {
    const last = lastStartRef.current;
    const started = (isPreviewRunning && !last.isPreviewRunning) || editorRuns > last.editorRuns;
    lastStartRef.current = { isPreviewRunning, editorRuns };
    if (!started || !consoleEnabled || consoleDetached || !iframeRef.current) return;
    void iframeRef.current.scene.selectAssetsTab('DebugConsole').catch(() => {});
  }, [isPreviewRunning, editorRuns, consoleEnabled, consoleDetached, iframeRef]);

  // Reflect the detached state into the inspector's inline tab (logs vs placeholder) without
  // tearing down the forwarding above, so toggling pop-out/dock doesn't flicker the tab.
  useEffect(() => {
    if (!consoleEnabled || !projectPath || !iframeRef.current) return;
    void iframeRef.current.scene.setConsoleDetached(consoleDetached).catch(() => {});
  }, [consoleDetached, consoleEnabled, projectPath, iframeRef, inspectorReadyNonce]);
}

import { useEffect, useState } from 'react';

import { consoleWindow as consolePreload } from '#preload';

// Detached console window bridge (#1272). Tracks whether the window is open, relays the
// preview-running state to it, and closes it on unmount. Pop-out controls live in the inspector.
export function useConsoleSession(
  // The console feature is available at all (preview debugger on). When it turns off, the
  // detached window is closed too.
  enabled: boolean,
  isPreviewRunning: boolean,
) {
  const [detachedOpen, setDetachedOpen] = useState(false);

  useEffect(() => {
    void consolePreload.isConsoleWindowOpen().then(setDetachedOpen);
    const { cleanup } = consolePreload.onConsoleWindowState(({ open }) => setDetachedOpen(open));
    return cleanup;
  }, []);

  useEffect(() => {
    if (!detachedOpen) return;
    consolePreload.pushConsoleMirrorState({ previewRunning: isPreviewRunning });
  }, [detachedOpen, isPreviewRunning]);

  // Closes the detached window when the console feature is off or the editor unmounts.
  useEffect(() => {
    if (enabled) return;
    void consolePreload.closeConsoleWindow();
  }, [enabled]);

  useEffect(() => {
    return () => {
      void consolePreload.closeConsoleWindow();
    };
  }, []);

  return { detachedOpen };
}

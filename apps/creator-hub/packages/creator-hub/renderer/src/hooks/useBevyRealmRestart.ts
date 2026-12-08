import { useEffect, useRef } from 'react';

import type { BevyRealmSupervisionEvent } from '/shared/types/ipc';

import { editor } from '#preload';

type StoppedEvent = Extract<BevyRealmSupervisionEvent, { kind: 'stopped' }>;

export type BevyRealmRestartHandlers = {
  onStopped: (event: StoppedEvent) => void;
  onRestarting: () => void;
  onRestarted: (realm: { url: string; wsUrl: string }) => void;
};

export function useBevyRealmRestart(
  projectPath: string | undefined,
  handlers: BevyRealmRestartHandlers,
): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    if (!projectPath) return;
    return editor.onBevyRealmSupervision(event => {
      if (event.path !== projectPath) return;
      const current = handlersRef.current;
      if (event.kind === 'stopped') current.onStopped(event);
      else if (event.kind === 'restarting') current.onRestarting();
      else current.onRestarted({ url: event.url, wsUrl: event.wsUrl });
    });
  }, [projectPath]);
}

import { useEffect } from 'react';

import { useSdk } from '../../hooks/sdk/useSdk';
import type { RendererEvents } from '../../lib/renderer/types';
import { findCopy } from '../../lib/sdk/levels';
import type { LevelTabs } from './context';

/** Opens the level of a copy that is double-clicked in the viewport. */
export function useOpenCopies(tabs: LevelTabs | null) {
  const sdk = useSdk();
  useEffect(() => {
    if (!sdk || !tabs) return;
    const { events } = sdk.renderer;
    const handleOpen = ({ entity }: RendererEvents['openCopy']) => {
      const copy = findCopy(sdk.engine, entity);
      if (copy) tabs.open(copy.link.level, copy.top);
    };
    events.on('openCopy', handleOpen);
    return () => events.off('openCopy', handleOpen);
  }, [sdk, tabs]);
}

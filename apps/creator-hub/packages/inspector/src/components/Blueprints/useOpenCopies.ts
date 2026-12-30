import { useEffect } from 'react';

import { useSdk } from '../../hooks/sdk/useSdk';
import type { RendererEvents } from '../../lib/renderer/types';
import { findCopy } from '../../lib/sdk/blueprints';
import type { BlueprintTabs } from './context';

/** Opens the blueprint of a copy that is double-clicked in the viewport. */
export function useOpenCopies(tabs: BlueprintTabs | null) {
  const sdk = useSdk();
  useEffect(() => {
    if (!sdk || !tabs) return;
    const { events } = sdk.renderer;
    const handleOpen = ({ entity }: RendererEvents['openCopy']) => {
      const copy = findCopy(sdk.engine, entity);
      if (copy) tabs.open(copy.link.blueprint, copy.top);
    };
    events.on('openCopy', handleOpen);
    return () => events.off('openCopy', handleOpen);
  }, [sdk, tabs]);
}

import { useEffect, useState } from 'react';
import type { Entity } from '@dcl/ecs';

import { useSdk } from '../../../hooks/sdk/useSdk';
import type { RendererAnimation } from '../../../lib/renderer/types';

const NONE: RendererAnimation[] = [];

/** The clips of the entity's model `src`, or none until they are known. */
export function useAnimations(entity: Entity, src: string | undefined): RendererAnimation[] {
  const sdk = useSdk();
  const [animations, setAnimations] = useState(NONE);

  useEffect(() => {
    setAnimations(NONE);
    if (!sdk || !src) return;
    let isCurrent = true;
    sdk.renderer.getEntityAnimations(entity).then(
      loaded => isCurrent && setAnimations(loaded),
      error => console.warn('Failed to load animations:', error),
    );
    return () => {
      isCurrent = false;
    };
  }, [sdk, entity, src]);

  return animations;
}

/**
 * Wrap a base `Composite.Provider` so each composite's `{assetPath}` placeholders resolve in place
 * before the engine sees it. Substitution is idempotent, so re-resolving a cached resource is a no-op.
 */

import type { Composite } from '@dcl/ecs';
import { substituteAssetPathInComposite } from './add-child';

export function wrapWithAssetPathSubstitution(base: Composite.Provider): Composite.Provider {
  return {
    schemas: base.schemas,
    getCompositeOrNull(src: string) {
      const resource = base.getCompositeOrNull(src);
      if (resource) substituteAssetPathInComposite(resource.composite, src);
      return resource;
    },
    loadComposite: base.loadComposite
      ? async (src: string) => {
          const resource = await base.loadComposite!(src);
          substituteAssetPathInComposite(resource.composite, src);
          return resource;
        }
      : undefined,
  };
}

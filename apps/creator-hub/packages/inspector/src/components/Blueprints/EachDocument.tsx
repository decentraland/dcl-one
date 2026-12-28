import React from 'react';

import { useSceneSdk } from '../../hooks/sdk/useSceneSdk';
import { SdkScope } from '../SdkProvider';
import { useBlueprintTabs } from './context';

import styles from './EachDocument.module.css';

/**
 * Renders the children once for the scene and once for each open blueprint, and shows the ones of
 * what is on screen. The others stay as they were, such as how far a tree is scrolled, and don't
 * have to be built again: that takes long for a big scene.
 */
export function EachDocument({ children }: React.PropsWithChildren) {
  const tabs = useBlueprintTabs();
  const scene = useSceneSdk();
  if (!tabs) return <>{children}</>;

  const items = [
    { id: null, sdk: scene },
    ...tabs.documents.map(({ id, sdk }) => ({ id: id as string | null, sdk })),
  ];
  return (
    <>
      {items.map(({ id, sdk }) => (
        <div
          key={id ?? 'scene'}
          className={styles.document}
          hidden={id !== tabs.active}
        >
          <SdkScope sdk={sdk}>{children}</SdkScope>
        </div>
      ))}
    </>
  );
}

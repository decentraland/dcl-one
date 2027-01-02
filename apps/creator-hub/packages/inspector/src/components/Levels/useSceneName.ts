import { useEffect, useState } from 'react';

import { useSceneSdk } from '../../hooks/sdk/useSceneSdk';
import type { SdkContextEvents } from '../../lib/sdk/context';
import { t } from '../../lib/i18n';

/** What the scene is called in its settings. */
export function useSceneName(): string {
  const sdk = useSceneSdk();
  const [name, setName] = useState<string | undefined>();

  useEffect(() => {
    if (!sdk) return;
    const { engine, events } = sdk;
    const { Scene } = sdk.components;
    const read = () => setName(Scene.getOrNull(engine.RootEntity)?.name);
    read();
    const handleChange = ({ component }: SdkContextEvents['change']) => {
      if (component?.componentId === Scene.componentId) read();
    };
    events.on('change', handleChange);
    return () => events.off('change', handleChange);
  }, [sdk]);

  return name || t('Scene');
}

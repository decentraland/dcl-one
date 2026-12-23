import { useEffect, useState } from 'react';
import type { InspectorUIStateType } from '../../lib/sdk/components/InspectorUIState';
import type { SdkContextEvents } from '../../lib/sdk/context';
import { useSceneSdk } from './useSceneSdk';

const INITIAL_UI_STATE: InspectorUIStateType = {
  sceneInfoPanelVisible: true, // Open by default the first time
};

/**
 * Hook to read and update the InspectorUIState ECS component.
 * This component is stored on the RootEntity of the scene and persists UI state across sessions.
 */
export const useInspectorUIState = () => {
  const [uiState, setUiState] = useState<InspectorUIStateType | null>(null);

  const sdk = useSceneSdk();

  useEffect(() => {
    if (!sdk) return;
    const { engine, components, events } = sdk;
    const read = () => components.InspectorUIState.getOrNull(engine.RootEntity);
    setUiState(read() || INITIAL_UI_STATE);
    const handleChange = ({ entity, component }: SdkContextEvents['change']) => {
      if (
        entity === engine.RootEntity &&
        component?.componentId === components.InspectorUIState.componentId
      ) {
        setUiState(read() || {});
      }
    };
    events.on('change', handleChange);
    return () => events.off('change', handleChange);
  }, [sdk]);

  const updateUIState = (partialState: Partial<InspectorUIStateType>) => {
    if (!sdk) return;
    const { engine, components } = sdk;
    const currentState = components.InspectorUIState.getOrNull(engine.RootEntity) || {};

    components.InspectorUIState.createOrReplace(engine.RootEntity, {
      ...currentState,
      ...partialState,
    });
    sdk.operations.dispatch();
  };

  return [uiState, updateUIState] as const;
};

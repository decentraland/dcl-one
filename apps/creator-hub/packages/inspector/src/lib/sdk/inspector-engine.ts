import { createEmitter } from '../utils/emitter';

import { createEngineContext } from '../data-layer/host/utils/engine';
import { createFloorEntityContainer } from './entity-id-floor';
import type { SdkContextEvents, SdkContextValue } from './context';

export function createInspectorEngine(): Omit<
  SdkContextValue,
  'operations' | 'enumEntity' | 'renderer' | 'currentRendererId'
> {
  const events = createEmitter<SdkContextEvents>();
  const { engine, components } = createEngineContext({
    // Allocate authored entities above the renderer's live-entity floor, clear of runtime code ids (#1468).
    entityContainer: createFloorEntityContainer(),
    onChangeFunction: (entity, operation, component, value) =>
      events.emit('change', { entity, operation, component, value }),
  });

  function dispose() {
    events.emit('dispose');
  }
  return {
    engine,
    components,
    events,
    dispose,
  };
}

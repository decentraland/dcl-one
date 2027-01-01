import type { Entity } from '@dcl/ecs';

import { createEngineContext } from '../data-layer/host/utils/engine';
import { parseMaxLiveEntityId } from './entity-id-floor';
import { canStage, createStageContainer, isStaged, PARKED, releaseStaged } from './stage';

describe('the numbers of what is open next to the scene', () => {
  it('should never be given out twice, also after they were given back', () => {
    const used: Entity[] = [];
    const container = createStageContainer(entity => used.push(entity));
    const first = container.generateEntity();
    releaseStaged([first]);
    const second = createStageContainer(entity => used.push(entity)).generateEntity();
    expect((second as number) & 0xffff).toBe((first as number) & 0xffff);
    expect(second).not.toBe(first);
    expect(used).toEqual([first, second]);
    expect(isStaged(first) && isStaged(second)).toBe(true);
  });

  it('should not push the numbers of the scene up', () => {
    const staged = createStageContainer(() => {}).generateEntity();
    expect(parseMaxLiveEntityId(`0\n700\n${staged}\n${PARKED}`)).toBe(700);
  });

  it('should be refused in a scene that has them already', () => {
    const { engine, components } = createEngineContext();
    components.Transform.create(700 as Entity);
    expect(canStage(engine)).toBe(true);
    components.Transform.create(0x8001 as Entity);
    expect(canStage(engine)).toBe(false);
  });
});
